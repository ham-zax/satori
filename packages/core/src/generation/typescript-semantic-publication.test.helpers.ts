import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as ts from '../semantic/typescript-api';
import { Context } from '../core/context';
import { Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } from '../embedding';
import { TypeScriptSemanticProjectAnalyzer } from '../relationships/typescript-semantic-analyzer';
import type {
    ResolutionProjectAnalyzer,
    ResolutionProjectEvidence,
    ResolutionProjectInput,
} from '../relationships/resolution';
import {
    readRelationshipSidecar,
    readSymbolRegistrySidecar,
    type RelationshipRecord,
    type SymbolRecord,
} from '../symbols';
import { NativeVectorDatabase } from '../vectordb/native-vectordb';

class FixtureEmbedding extends Embedding {
    protected maxTokens = 8192;
    getDimension() { return 4; }
    getProvider() { return 'fixture'; }
    getIdentity() {
        return {
            provider: 'fixture',
            model: 'fixture',
            dimension: 4,
            artifactDigest: null,
            normalizationPolicy: EMBEDDING_NORMALIZATION_POLICY_VERSION,
        };
    }
    async detectDimension() { return 4; }
    async embedQuery() { return { vector: [1, 0, 0, 0], dimension: 4 }; }
    async embedDocuments(texts: string[]) { return Promise.all(texts.map(() => this.embedQuery())); }
}

export async function createFixture(
    files: Readonly<Record<string, string>>,
    resolutionAnalyzer?: ResolutionProjectAnalyzer,
) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-ts-semantic-publication-'));
    const root = path.join(tempRoot, 'repo');
    fs.mkdirSync(root, { recursive: true });
    for (const [relativePath, source] of Object.entries(files)) {
        const absolutePath = path.join(root, relativePath);
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        fs.writeFileSync(absolutePath, source);
    }
    const database = new NativeVectorDatabase({ databasePath: path.join(tempRoot, 'vectors') });
    const context = new Context({
        embedding: new FixtureEmbedding(),
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
        ...(resolutionAnalyzer ? { resolutionAnalyzer } : {}),
    });
    return {
        root,
        context,
        database,
        async close() {
            await context.dispose();
            await database.close();
            fs.rmSync(tempRoot, { recursive: true, force: true });
        },
    };
}

export async function readNavigation(context: Context, root: string) {
    const current = context.getCurrentPublication(root);
    assert.ok(current);
    const navigation = context.getPublicationNavigationAddress(current);
    assert.ok(navigation);
    const registry = await readSymbolRegistrySidecar({
        normalizedRootPath: root,
        ...navigation,
    });
    assert.equal(registry.status, 'ok');
    if (registry.status !== 'ok') throw new Error('Missing symbol registry');
    const relationships = await readRelationshipSidecar({
        normalizedRootPath: root,
        ...navigation,
    });
    assert.equal(relationships.status, 'ok');
    if (relationships.status !== 'ok') throw new Error('Missing relationship sidecar');
    return { current, navigation, registry: registry.registry, relationships };
}

export function callTargets(
    records: readonly RelationshipRecord[],
    symbolsByInstanceId: ReadonlyMap<string, SymbolRecord>,
): Array<{ source: SymbolRecord; target: SymbolRecord; record: RelationshipRecord }> {
    const calls: Array<{ source: SymbolRecord; target: SymbolRecord; record: RelationshipRecord }> = [];
    for (const record of records) {
        if (record.type !== 'CALLS' || !record.sourceInstanceId || !record.targetInstanceId) continue;
        const source = symbolsByInstanceId.get(record.sourceInstanceId);
        const target = symbolsByInstanceId.get(record.targetInstanceId);
        if (source && target) calls.push({ source, target, record });
    }
    return calls;
}

export function tsconfig(extraCompilerOptions: Record<string, unknown> = {}): string {
    return JSON.stringify({
        compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            ...extraCompilerOptions,
        },
        include: ['src/**/*.ts'],
    }, null, 2);
}

export function emitConfiguredProject(configPath: string): void {
    const api = new ts.API({ runExternalCode: false });
    try {
        const read = api.readConfigFile(configPath);
        assert.equal(read.error, undefined);
        const parsed = api.parseConfigFile(configPath);
        const program = api.createProgram(parsed.fileNames, parsed.options, { projectReferences: parsed.projectReferences });
        try {
            const emitted = program.getDeclarationEmit(parsed.fileNames);
            assert.equal(emitted.emitSkipped, false);
            for (const [fileName, file] of emitted.outputFiles) {
                fs.mkdirSync(path.dirname(fileName), { recursive: true });
                fs.writeFileSync(fileName, file.text);
            }
        } finally { program.dispose(); }
    } finally { api.close(); }
}

export class CapturingTypeScriptSemanticProjectAnalyzer extends TypeScriptSemanticProjectAnalyzer {
    lastEvidence?: ResolutionProjectEvidence;

    override async analyze(input: ResolutionProjectInput): Promise<ResolutionProjectEvidence> {
        const evidence = await super.analyze(input);
        this.lastEvidence = evidence;
        return evidence;
    }
}
