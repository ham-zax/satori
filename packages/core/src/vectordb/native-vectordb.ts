import fs from 'node:fs';
import path from 'node:path';
import { measureDirectoryBytes } from '../generation/storage-maintenance';
import { POTION_DIMENSION } from '../runtime-contract';
import { compareContractStrings } from '../utils/compare-contract-strings';
import { compileVectorFilterPredicate, validateVectorFilter } from './filters';
import { documentAt, fileIdentity, fixedVector, NativeCandidate, openArtifact, terms } from './native-artifact';
import { NativeReader } from './native-reader';
import type {
    CollectionCreateOptions, CollectionForkReceipt, DenseCandidateRequest, IndexedVectorDocument,
    LexicalCandidateRequest, VectorCandidate, VectorDatabase, VectorDocumentQuery, VectorFilter,
    VectorRecord, VectorStoreBackendInfo,
} from './types';

export interface NativeConfig {
    databasePath: string;
    maxWriteBatchSize?: number;
}

function predicate(filter?: VectorFilter) {
    return filter ? compileVectorFilterPredicate(validateVectorFilter(filter)) : () => true;
}

function validateLimit(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected a non-negative safe integer limit');
}

export class NativeVectorDatabase implements VectorDatabase {
    private readonly candidates = new Map<string, NativeCandidate>();
    private readonly readers = new Map<string, NativeReader>();
    private readonly writing = new Set<string>();
    private readonly closing = new Set<Promise<void>>();
    private readonly root: string;
    private closed = false;

    private assertOpen() {
        if (this.closed) throw new Error("Native vector database is closed");
    }

    constructor(private readonly config: NativeConfig) {
        if (!config.databasePath.trim()) throw new Error('Native database path is required');
        this.root = path.resolve(config.databasePath);
    }

    getBackendInfo(): VectorStoreBackendInfo {
        return { provider: 'native', transport: 'embedded', address: this.root,
            lexicalMatchModes: ['all_terms', 'any_terms'], defaultLexicalMatchMode: 'all_terms' };
    }

    getPublicationCapabilities() { return { atomicCandidatePublication: 'collection_fork' } as const; }
    getWriteAggregationPolicy() { return { preferredMaxRows: this.config.maxWriteBatchSize ?? 2048 }; }
    async checkCollectionLimit() { return true; }

    private directory(name: string) {
        this.assertOpen();
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('Invalid native collection name ' + name);
        const directory = path.join(this.root, name + '.sqi');
        if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe collection link');
        return directory;
    }

    private file(name: string) { return path.join(this.directory(name), 'index'); }

    private retire(name: string) {
        const reader = this.readers.get(name);
        if (!reader) return;
        this.readers.delete(name);
        const closing = reader.close();
        this.closing.add(closing);
        void closing.finally(() => this.closing.delete(closing));
        return closing;
    }

    private async read<T>(name: string, run: (reader: NativeReader) => Promise<T>) {
        const file = this.file(name);
        let reader = this.readers.get(name);
        if (reader && fileIdentity(fs.statSync(file, { bigint: true })) !== reader.artifact.identity) {
            if (reader.active) throw new Error('Native collection changed during read');
            void this.retire(name);
            reader = undefined;
        }
        if (!reader) {
            reader = new NativeReader(file, name, () => { void this.retire(name); });
            this.readers.set(name, reader);
        }
        return reader.use(run);
    }

    async createCollection(name: string, dimension: number) {
        return this.createHybridCollection(name, dimension);
    }

    async createHybridCollection(name: string, dimension: number, _description?: string, options?: CollectionCreateOptions) {
        if (!Number.isInteger(dimension) || dimension < 1 || dimension > POTION_DIMENSION) {
            throw new Error('Unsupported native vector dimension ' + dimension);
        }
        const directory = this.directory(name);
        fs.mkdirSync(this.root, { recursive: true });
        fs.mkdirSync(directory, { mode: 0o700 });
        try {
            this.candidates.set(name, new NativeCandidate(directory, dimension));
            if (!options?.deferIndexBuild) await this.finalizeCollectionForSearch(name);
        } catch (error) {
            await this.dropCollection(name);
            throw error;
        }
    }

    async forkCollection(
        sourceCollectionName: string,
        targetCollectionName: string,
        options?: { readonly rewriteCodebasePath?: string },
    ): Promise<CollectionForkReceipt> {
        const directory = this.directory(targetCollectionName);
        const source = openArtifact(this.file(sourceCollectionName), sourceCollectionName);
        try {
            fs.mkdirSync(directory, { mode: 0o700 });
            try {
                this.candidates.set(
                    targetCollectionName,
                    new NativeCandidate(directory, source.dimension, source, options?.rewriteCodebasePath),
                );
            } catch (error) {
                fs.rmdirSync(directory);
                throw error;
            }
            return { sourceCollectionName, targetCollectionName, strategy: 'row_copy', copiedDocuments: source.rows.length };
        } catch (error) {
            source.close();
            throw error;
        }
    }

    async finalizeCollectionForSearch(name: string, signal?: AbortSignal) {
        const candidate = this.candidates.get(name);
        if (!candidate) return;
        if (this.writing.has(name)) throw new Error('Collection received overlapping writes');
        this.writing.add(name);
        try {
            await candidate.seal(name, signal);
            this.candidates.delete(name);
            candidate.close();
        } finally { this.writing.delete(name); }
    }

    async hasCollection(name: string) {
        return this.candidates.has(name) || fs.existsSync(this.file(name));
    }

    measureCollectionBytes(name: string) { return measureDirectoryBytes(this.directory(name)); }

    async listCollections() {
        this.assertOpen();
        if (!fs.existsSync(this.root)) return [];
        return fs.readdirSync(this.root, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && /^[A-Za-z0-9_]+\.sqi$/.test(entry.name))
            .map(entry => entry.name.slice(0, -4)).sort(compareContractStrings);
    }

    async listCollectionDetails() {
        return (await this.listCollections()).map(name => ({ name, createdAt: fs.statSync(this.directory(name)).birthtime.toISOString() }));
    }

    async dropCollection(name: string) {
        if (this.writing.has(name) || this.readers.get(name)?.active) throw new Error('Native collection is in use');
        await this.retire(name);
        this.candidates.get(name)?.close();
        this.candidates.delete(name);
        fs.rmSync(this.directory(name), { force: true, recursive: true });
    }

    private async mutate(name: string, run: (candidate: NativeCandidate) => Promise<void>) {
        if (this.writing.has(name)) throw new Error('Collection received overlapping writes');
        this.writing.add(name);
        const staged = this.candidates.get(name);
        let candidate = staged;
        try {
            if (!candidate) {
                const source = openArtifact(this.file(name), name);
                try { candidate = new NativeCandidate(this.directory(name), source.dimension, source); }
                catch (error) { source.close(); throw error; }
            }
            await run(candidate);
            if (!staged) await candidate.seal(name);
        } finally {
            if (!staged) candidate?.close();
            this.writing.delete(name);
        }
    }

    async writeDocuments(name: string, documents: IndexedVectorDocument[]) {
        if (documents.length) await this.mutate(name, candidate => candidate.append(documents));
    }

    async deleteDocuments(name: string, ids: string[]) {
        if (ids.length) await this.mutate(name, async candidate => {
            for (const id of ids) candidate.entries.delete(id);
        });
    }

    private async rows<T>(name: string, run: (rows: ReturnType<NativeCandidate['ordered']>) => T) {
        const candidate = this.candidates.get(name);
        return candidate ? run(candidate.ordered()) : this.read(name, async reader => run(reader.artifact.rows));
    }

    async countDocuments(name: string, filter?: VectorFilter) {
        if (!filter && this.candidates.has(name)) return this.candidates.get(name)!.entries.size;
        const admit = predicate(filter);
        return this.rows(name, rows => filter ? rows.filter(admit).length : rows.length);
    }

    async queryDocuments(name: string, request: VectorDocumentQuery) {
        if (!request.fields.length) throw new Error('Document query requires at least one output field');
        if (request.limit !== undefined) validateLimit(request.limit);
        const admit = predicate(request.filter);
        const keysOnly = request.fields.every(key => ['id', 'relativePath', 'fileExtension'].includes(key));
        return this.rows(name, rows => {
            const output: VectorRecord[] = [];
            for (const row of rows) {
                if (output.length === request.limit) break;
                if (!admit(row)) continue;
                const document = keysOnly ? row : documentAt(row);
                output.push(Object.fromEntries(request.fields.map(field => [field, Reflect.get(document, field)])));
            }
            return output;
        });
    }

    private async retrieve(name: string, request: DenseCandidateRequest | LexicalCandidateRequest): Promise<VectorCandidate[]> {
        const { limit, signal } = request;
        signal?.throwIfAborted();
        validateLimit(limit);
        const admit = predicate(request.filter);
        if (!limit) return [];
        return this.read(name, async reader => {
            const { dimension, rows } = reader.artifact;
            const dense = 'vector' in request;
            const op = dense ? 'dense' : request.matchMode === 'any_terms' ? 'lex' : 'all';
            const query = dense ? fixedVector(request.vector, dimension).join(' ') : terms(request.query);
            const result: VectorCandidate[] = [];
            if (!query) return result;
            let after: [number, number] | [] = [];
            // Ordinal breaks ties in ID order. Resume past rejected rows, even beyond a full worker page.
            for (let k = Math.min(limit, 4096); ; k = Math.min(k * 2, 4096)) {
                const hits = await reader.search(op, k, query, after, signal);
                for (const [i, score] of hits) {
                    if (!rows[i] || !Number.isFinite(score)) throw new Error('Invalid native search result');
                    if (dense && request.minimumScore !== undefined && score < request.minimumScore) return result;
                    if (admit(rows[i])) result.push({ document: documentAt(rows[i]), score });
                    if (result.length === limit) return result;
                }
                if (hits.length < k) return result;
                after = hits[hits.length - 1];
            }
        });
    }

    retrieveDense(name: string, request: DenseCandidateRequest) { return this.retrieve(name, request); }
    retrieveLexical(name: string, request: LexicalCandidateRequest) { return this.retrieve(name, request); }

    async resolveCandidatePathsForTerms(
        name: string,
        termGroups: readonly (readonly string[])[],
        signal?: AbortSignal,
        sourceHashes?: ReadonlyMap<string, string>,
    ) {
        signal?.throwIfAborted();
        if (this.candidates.has(name)) return null;
        return this.read(name, async (reader) => {
            signal?.throwIfAborted();
            return reader.artifact.resolveCandidatePathsForTerms(termGroups, sourceHashes);
        });
    }

    async close() {
        this.closed = true;
        for (const name of this.readers.keys()) void this.retire(name);
        for (const candidate of this.candidates.values()) candidate.close();
        this.candidates.clear();
        await Promise.all(this.closing);
    }
}
