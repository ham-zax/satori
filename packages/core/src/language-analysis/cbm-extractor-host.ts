import { brotliDecompressSync } from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { extractWithBaselineChild } from './cbm-extractor-child';

// Owns loading of the per-language CBM definition extractor modules built by
// scripts/build-cbm-extractors.mjs. One Emscripten instance per language is
// created lazily and reused; calls are synchronous inside the instance, so a
// single JS thread never interleaves two extractions on one module.

export interface CbmExtractorManifestModule {
    readonly cbmLanguage: string;
    readonly satoriLanguageId: string;
    readonly file: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly pack: 'core' | 'extended';
}

interface CbmExtractorManifest {
    readonly schemaVersion: number;
    readonly glue: { readonly file: string };
    readonly modules: readonly CbmExtractorManifestModule[];
}

interface ExtractorInstance {
    readonly HEAPU8: Uint8Array;
    _malloc(length: number): number;
    _free(pointer: number): void;
    _satori_extract(source: number, length: number, relativePath: number): number;
    _satori_result_ptr(): number;
    _satori_result_len(): number;
}

type CreateExtractor = (settings: { wasmBinary: Uint8Array }) => Promise<ExtractorInstance>;

/** One CBM definition record (see third_party/cbm-extractor/satori_extractor.c). */
export interface CbmDefinitionRecord {
    readonly label: string;
    readonly name: string;
    readonly qualifiedName: string;
    readonly parentClass: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly startByte: number;
    readonly endByte: number;
    readonly exported?: boolean;
}

export class CbmExtractorUnavailableError extends Error {}

const localRequire = createRequire(__filename);

/**
 * The single owner of the default CBM asset root. Resolution is relative to
 * Core (this module's require), never to a caller or the process cwd, and it
 * fails closed: a Core install without its split extractor package is broken
 * and must not silently fall back to any other location or a download.
 */
export function resolveDefaultCbmAssetRoot(): string {
    let packageJsonPath: string;
    try {
        packageJsonPath = localRequire.resolve('@satori-code/cbm-extractors/package.json');
    } catch (error) {
        throw new Error(
            '@satori-code/cbm-extractors is not installed alongside @satori-code/core; reinstall Satori.',
            { cause: error },
        );
    }
    const assetRoot = path.join(path.dirname(packageJsonPath), 'assets');
    if (!fs.existsSync(path.join(assetRoot, 'manifest.json'))) {
        throw new Error(
            `CBM extractor manifest is missing from the split extractor package at '${assetRoot}'; reinstall Satori.`,
        );
    }
    return assetRoot;
}

class CbmExtractorHost {
    private manifest: CbmExtractorManifest | null | undefined;
    private readonly moduleByLanguage = new Map<string, CbmExtractorManifestModule>();
    private readonly instances = new Map<string, Promise<ExtractorInstance>>();

    // New packages ship both packs. Explicit overrides still take precedence.
    private readonly extendedRoot: string;

    constructor(private readonly assetRoot: string) {
        this.extendedRoot = resolveExtendedRoot(assetRoot);
    }

    private loadManifest(): CbmExtractorManifest | null {
        if (this.manifest !== undefined) return this.manifest;
        const manifestPath = path.join(this.assetRoot, 'manifest.json');
        if (!fs.existsSync(manifestPath)) {
            this.manifest = null;
            return null;
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CbmExtractorManifest;
        if (manifest.schemaVersion !== 1) {
            throw new Error(`Unsupported CBM extractor manifest schema ${manifest.schemaVersion}`);
        }
        for (const entry of manifest.modules) {
            if (this.moduleByLanguage.has(entry.satoriLanguageId)) {
                throw new Error(`CBM extractor manifest maps ${entry.satoriLanguageId} to more than one module`);
            }
            this.moduleByLanguage.set(entry.satoriLanguageId, entry);
        }
        this.manifest = manifest;
        return manifest;
    }

    private moduleBaseRoot(entry: CbmExtractorManifestModule): string {
        return entry.pack === 'core' ? this.assetRoot : this.extendedRoot;
    }

    private modulePath(entry: CbmExtractorManifestModule): string {
        return path.join(this.moduleBaseRoot(entry), entry.file);
    }

    private readModule(entry: CbmExtractorManifestModule, wasmPath: string): Buffer {
        const baseRoot = this.moduleBaseRoot(entry);
        const requireDigest = entry.pack === 'extended'
            || (typeof entry.sha256 === 'string' && Number.isSafeInteger(entry.sizeBytes));
        if (entry.pack === 'extended') {
            if (
                typeof entry.sha256 !== 'string'
                || !/^[a-f0-9]{64}$/.test(entry.sha256)
                || !Number.isSafeInteger(entry.sizeBytes)
                || entry.sizeBytes < 0
            ) {
                throw new Error(`CBM extended module manifest entry for '${entry.satoriLanguageId}' is missing pinned integrity metadata.`);
            }
        }
        const stat = fs.lstatSync(wasmPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new Error(`CBM extractor module '${wasmPath}' must be a regular non-symlink file.`);
        }
        const realBase = fs.realpathSync(baseRoot);
        const realWasm = fs.realpathSync(wasmPath);
        const rel = path.relative(realBase, realWasm);
        if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new Error(`CBM extractor module '${wasmPath}' resolves outside its package directory.`);
        }
        if (!requireDigest) return fs.readFileSync(realWasm);
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
        const fd = fs.openSync(realWasm, flags);
        try {
            const fdStat = fs.fstatSync(fd);
            if (!fdStat.isFile() || fdStat.size !== entry.sizeBytes) {
                throw new Error(
                    `CBM extractor module '${entry.file}' failed size integrity check (expected ${entry.sizeBytes} bytes, got ${fdStat.size}).`,
                );
            }
            const bytes = fs.readFileSync(fd);
            const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
            if (actualSha !== entry.sha256) {
                throw new Error(
                    `CBM extractor module '${entry.file}' failed SHA-256 checksum verification.`,
                );
            }
            return bytes;
        } finally {
            fs.closeSync(fd);
        }
    }

    /** True when the manifest lists a module; a missing file surfaces at load as CbmExtractorUnavailableError. */
    supports(language: string): boolean {
        if (!this.loadManifest()) return false;
        return this.moduleByLanguage.has(language);
    }

    private instance(language: string): Promise<ExtractorInstance> {
        const cached = this.instances.get(language);
        if (cached) return cached;
        const manifest = this.loadManifest();
        const entry = this.moduleByLanguage.get(language);
        if (!manifest || !entry) {
            return Promise.reject(new CbmExtractorUnavailableError(`No CBM extractor module for ${language}`));
        }
        const wasmPath = this.modulePath(entry);
        if (!fs.lstatSync(wasmPath, { throwIfNoEntry: false })) {
            return Promise.reject(new CbmExtractorUnavailableError(`CBM extractor module missing: ${wasmPath}`));
        }
        let wasmBinary: Buffer;
        try {
            const bytes = this.readModule(entry, wasmPath);
            wasmBinary = entry.file.endsWith('.br') ? brotliDecompressSync(bytes) : bytes;
        } catch (error) {
            return Promise.reject(error);
        }
        const gluePath = path.join(this.assetRoot, manifest.glue.file);
        if (!fs.existsSync(gluePath)) {
            return Promise.reject(new CbmExtractorUnavailableError(`CBM extractor glue missing: ${gluePath}`));
        }
        const create = localRequire(gluePath) as CreateExtractor;
        const loading = create({ wasmBinary });
        this.instances.set(language, loading);
        loading.catch(() => this.instances.delete(language));
        return loading;
    }

    async extract(language: string, relativePath: string, source: string): Promise<CbmDefinitionRecord[]> {
        // Swift's generated lexer makes V8's optimizing compiler exceed 2 GiB
        // even for tiny files. Keep its baseline-only policy outside this process.
        if (language === 'swift') {
            return extractWithBaselineChild(this.assetRoot, language, relativePath, source);
        }
        return this.extractInProcess(language, relativePath, source);
    }

    async extractInProcess(language: string, relativePath: string, source: string): Promise<CbmDefinitionRecord[]> {
        const module = await this.instance(language);
        const sourceBytes = Buffer.from(source, 'utf8');
        const pathBytes = Buffer.from(`${relativePath}\0`, 'utf8');
        const sourcePointer = module._malloc(sourceBytes.length + 1);
        const pathPointer = module._malloc(pathBytes.length);
        try {
            module.HEAPU8.set(sourceBytes, sourcePointer);
            module.HEAPU8[sourcePointer + sourceBytes.length] = 0;
            module.HEAPU8.set(pathBytes, pathPointer);
            const count = module._satori_extract(sourcePointer, sourceBytes.length, pathPointer);
            if (count < 0) throw new Error(`CBM extractor failed for ${relativePath}`);
            const output = Buffer.from(module.HEAPU8.subarray(
                module._satori_result_ptr(),
                module._satori_result_ptr() + module._satori_result_len(),
            )).toString('utf8');
            const records = parseRecords(output);
            if (records.length !== count) {
                throw new Error(`CBM extractor returned ${records.length} records for ${count} definitions`);
            }
            return records;
        } finally {
            module._free(pathPointer);
            module._free(sourcePointer);
        }
    }
}

function parseRecords(output: string): CbmDefinitionRecord[] {
    const records: CbmDefinitionRecord[] = [];
    for (const line of output.split('\n')) {
        if (!line) continue;
        const fields = line.split('\t');
        if (fields.length !== 8 && fields.length !== 9) {
            throw new Error(`Malformed CBM extractor record: ${JSON.stringify(line)}`);
        }
        const [label, name, qualifiedName, parentClass, startLineText, endLineText, startByteText, endByteText, visibilityText] = fields;
        const [startLine, endLine, startByte, endByte] = [startLineText, endLineText, startByteText, endByteText].map((value) => {
            const parsed = Number(value);
            if (!Number.isSafeInteger(parsed) || parsed < 0) {
                throw new Error(`Malformed CBM extractor number: ${JSON.stringify(line)}`);
            }
            return parsed;
        });
        let exported: boolean | undefined;
        if (visibilityText !== undefined && visibilityText !== '') {
            if (visibilityText === '1') exported = true;
            else if (visibilityText === '0') exported = false;
            else throw new Error(`Malformed CBM extractor visibility: ${JSON.stringify(line)}`);
        }
        records.push({
            label,
            name,
            qualifiedName,
            parentClass,
            startLine,
            endLine,
            startByte,
            endByte,
            ...(exported !== undefined ? { exported } : {}),
        });
    }
    return records;
}

function resolveExtendedRoot(assetRoot: string): string {
    return process.env.SATORI_CBM_EXTENDED_DIR?.trim() || path.join(assetRoot, 'extended');
}

/**
 * Part of the analysis identity: an index built while the extended pack was
 * absent holds those languages as search-only, so acquiring the pack later
 * must invalidate it.
 */
export function cbmExtendedPackIdentity(assetRoot: string = resolveDefaultCbmAssetRoot()): string {
    return fs.existsSync(resolveExtendedRoot(assetRoot)) ? 'cbm-extended-present' : 'cbm-extended-absent';
}

const hosts = new Map<string, CbmExtractorHost>();

export function cbmExtractorHost(assetRoot: string = resolveDefaultCbmAssetRoot()): CbmExtractorHost {
    let host = hosts.get(assetRoot);
    if (!host) {
        host = new CbmExtractorHost(assetRoot);
        hosts.set(assetRoot, host);
    }
    return host;
}
