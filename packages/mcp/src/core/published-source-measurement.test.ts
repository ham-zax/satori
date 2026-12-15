import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    withSourceMeasurementOperation,
    type SourceMeasurementObservation,
    type SymbolRecord,
} from '@satori-code/core';

type IoLedgerRecord = { kind: 'source_io'; basis: string; bytesObtained: number; startByte: number; endByte: number };
type OutcomeLedgerRecord = { kind: 'source_observation_outcome'; status: string };
type ProcessingLedgerRecord = { kind: 'source_processing'; owner: string; basis: string; outcome: string; observationId: string };
type ObservationLedgerRecord = { kind: 'source_observation'; observationId: string };
type LedgerRecord = IoLedgerRecord | OutcomeLedgerRecord | ProcessingLedgerRecord | ObservationLedgerRecord;
import { ToolHandlers } from './handlers.js';
import {
    AuthorizedSourceReadError,
    createAuthorizedPublishedSourceReader,
    readAuthorizedPublishedSource,
} from './published-source-reader.js';
import {
    createSessionWorkspacePolicy,
    type SessionWorkspacePolicy,
} from './session-workspace-policy.js';

// Behavioral pins for the source-measurement ledger wiring: bulk published
// reads record their actual descriptor ranges exactly once, freshness hashing
// over already-read bytes records processing only (never phantom I/O), and
// disabled measurement stays a cheap no-op. Failures and aborts finish the
// observation honestly instead of reporting a completed scan.

function buildWorkspacePolicy(root: string): SessionWorkspacePolicy {
    return createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: os.homedir(),
        stateRoot: path.join(os.tmpdir(), 'published-source-measurement-test-state'),
    });
}

function withTempRepo<T>(fn: (repoPath: string) => Promise<T>): Promise<T> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-source-measurement-'));
    const repoPath = path.join(tempDir, 'repo');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    return fn(repoPath).finally(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
}

function readLedgerRecords(ledgerFile: string): LedgerRecord[] {
    if (!fs.existsSync(ledgerFile)) return [];
    const text = fs.readFileSync(ledgerFile, 'utf8').trim();
    return text.length === 0 ? [] : text.split('\n').map((line) => JSON.parse(line) as LedgerRecord);
}

const freshnessProto = ToolHandlers.prototype as unknown as Record<string, (...args: never[]) => unknown>;
const getFreshness = freshnessProto['getRegistryFileFreshness']!.bind(
    Object.create(ToolHandlers.prototype),
) as (input: {
    symbols: SymbolRecord[];
    absoluteFile: string;
    sourceBytes: Buffer;
    sourceObservation?: SourceMeasurementObservation;
}) => { status: string; currentHash?: string };

function symbolsFor(content: string): SymbolRecord[] {
    return [{
        fileHash: createHash('sha256').update(content, 'utf8').digest('hex'),
    } as SymbolRecord];
}

const CONTENT = 'export function run() { return true; }\n';
const PUBLISHED = new Set(['src/runtime.ts']);

test('bulk reader records actual reads once; freshness reuse records processing only', async (t) => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, CONTENT, 'utf8');
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');
        const reader = createAuthorizedPublishedSourceReader({
            workspacePolicy: buildWorkspacePolicy(repoPath),
            codebaseRoot: repoPath,
            publishedRelativePaths: PUBLISHED,
        });
        if (!reader.supportsSync) {
            t.skip('sync bulk reader path requires Linux descriptor-bound reads');
            return;
        }

        await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: repoPath }, async () => {
            // Two genuine reads of the same file: each is measured once.
            for (let read = 0; read < 2; read += 1) {
                await reader.withRead({ requestedPath: filePath }, (source) => {
                    assert.ok(source.sourceMeasurementObservation, 'bulk read exposes its observation');
                    const freshness = getFreshness({
                        symbols: symbolsFor(CONTENT),
                        absoluteFile: filePath,
                        sourceBytes: source.bytes,
                        sourceObservation: source.sourceMeasurementObservation,
                    });
                    assert.equal(freshness.status, 'fresh');
                });
            }
        });

        const records = readLedgerRecords(ledgerFile);
        const observations = records.filter((r): r is ObservationLedgerRecord => r.kind === 'source_observation');
        assert.equal(observations.length, 2);
        const io = records.filter((r): r is IoLedgerRecord => r.kind === 'source_io');
        // Exactly the two real reads: no phantom freshness I/O on top.
        assert.equal(io.reduce((sum, r) => sum + r.bytesObtained, 0), 2 * Buffer.byteLength(CONTENT));
        assert.ok(io.every((r) => r.basis === 'descriptor_read'));
        const outcomes = records.filter((r): r is OutcomeLedgerRecord => r.kind === 'source_observation_outcome');
        assert.deepEqual(outcomes.map((r) => r.status), ['completed', 'completed']);
        const processing = records.filter((r): r is ProcessingLedgerRecord => r.kind === 'source_processing');
        assert.equal(processing.length, 2);
        assert.ok(processing.every((r) => r.owner === 'hashing' && r.basis === 'shared_buffer' && r.outcome === 'success'));
        // Processing reuses the read's observation instead of inventing a new one.
        const observationIds = new Set(observations.map((r) => r.observationId));
        assert.ok(processing.every((r) => observationIds.has(r.observationId)));
    });
});

test('freshness over a caller-held witness buffer records no I/O and no observation', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, CONTENT, 'utf8');
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');

        await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: repoPath }, async () => {
            const freshness = getFreshness({
                symbols: symbolsFor(CONTENT),
                absoluteFile: filePath,
                sourceBytes: Buffer.from(CONTENT, 'utf8'),
            });
            assert.equal(freshness.status, 'fresh');
        });

        assert.deepEqual(readLedgerRecords(ledgerFile), []);
    });
});

test('bulk reader truncation finishes partial with only the bytes actually obtained', async (t) => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'export const trunc = "long content here";\n', 'utf8');
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');
        const reader = createAuthorizedPublishedSourceReader({
            workspacePolicy: buildWorkspacePolicy(repoPath),
            codebaseRoot: repoPath,
            publishedRelativePaths: PUBLISHED,
        });
        if (!reader.supportsSync) {
            t.skip('sync bulk reader path requires Linux descriptor-bound reads');
            return;
        }

        await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: repoPath }, async () => {
            assert.throws(
                () => reader.withReadSync(filePath, (source) => source.bytes.toString('utf8'), {
                    onBeforeRead: () => fs.truncateSync(filePath, 5),
                }),
                (error: unknown) => error instanceof AuthorizedSourceReadError && error.code === 'FILE_REPLACED',
            );
        });

        const records = readLedgerRecords(ledgerFile);
        const io = records.filter((r): r is IoLedgerRecord => r.kind === 'source_io');
        assert.equal(io.reduce((sum, r) => sum + r.bytesObtained, 0), 5);
        const outcome = records.find((r): r is OutcomeLedgerRecord => r.kind === 'source_observation_outcome');
        assert.equal(outcome?.status, 'partial');
    });
});

test('bulk reader abort finishes failed without inventing a completed scan', async (t) => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, CONTENT, 'utf8');
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');
        const reader = createAuthorizedPublishedSourceReader({
            workspacePolicy: buildWorkspacePolicy(repoPath),
            codebaseRoot: repoPath,
            publishedRelativePaths: PUBLISHED,
        });
        if (!reader.supportsSync) {
            t.skip('sync bulk reader path requires Linux descriptor-bound reads');
            return;
        }
        const controller = new AbortController();

        await withSourceMeasurementOperation({ operation: 'call_graph', ledgerFile, rootDir: repoPath }, async () => {
            assert.throws(
                () => reader.withReadSync(filePath, (source) => source.bytes.toString('utf8'), {
                    signal: controller.signal,
                    onBeforeRead: () => controller.abort(new Error('client_disconnected')),
                }),
                /client_disconnected/,
            );
        });

        const records = readLedgerRecords(ledgerFile);
        const outcome = records.find((r): r is OutcomeLedgerRecord => r.kind === 'source_observation_outcome');
        assert.equal(outcome?.status, 'failed');
        assert.equal(records.filter((r) => r.kind === 'source_io').length, 0);
    });
});

test('disabled measurement is a cheap no-op for reads and freshness', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, CONTENT, 'utf8');
        const reader = createAuthorizedPublishedSourceReader({
            workspacePolicy: buildWorkspacePolicy(repoPath),
            codebaseRoot: repoPath,
            publishedRelativePaths: PUBLISHED,
        });

        // No operation scope: reads and freshness behave exactly as before.
        const text = await reader.withRead({ requestedPath: filePath }, (source) => {
            assert.equal(source.sourceMeasurementObservation, undefined);
            const freshness = getFreshness({
                symbols: symbolsFor(CONTENT),
                absoluteFile: filePath,
                sourceBytes: source.bytes,
                sourceObservation: source.sourceMeasurementObservation,
            });
            assert.equal(freshness.status, 'fresh');
            return source.bytes.toString('utf8');
        });
        assert.equal(text, CONTENT);

        // Inside a ledger scope, a direct read without measurement records nothing.
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');
        await withSourceMeasurementOperation({ operation: 'read_file', ledgerFile, rootDir: repoPath }, async () => {
            const result = await readAuthorizedPublishedSource({
                workspacePolicy: buildWorkspacePolicy(repoPath),
                codebaseRoot: repoPath,
                requestedPath: filePath,
                publishedRelativePaths: PUBLISHED,
            });
            assert.equal(result.sourceMeasurementObservation, undefined);
        });
        assert.deepEqual(readLedgerRecords(ledgerFile), []);
    });
});
