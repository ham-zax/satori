import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    withSourceMeasurementOperation,
} from '@satori-code/core';
import {
    AuthorizedSourceReadError,
    READ_FILE_MAX_BYTES_DEFAULT,
    createAuthorizedPublishedSourceReader,
    readAuthorizedPublishedSource,
    readAuthorizedUnindexedSource,
} from './published-source-reader.js';
import { PublishedFileAuthorizationError } from './published-file-authorization.js';
import {
    SATORI_WORKSPACE_POLICY_FILENAME,
    SATORI_WORKSPACE_POLICY_VERSION,
} from '@satori-code/core/runtime-contract';
import {
    createSessionWorkspacePolicy,
    WorkspaceAuthorizationError,
    type SessionWorkspacePolicy,
} from './session-workspace-policy.js';

function buildWorkspacePolicy(root: string): SessionWorkspacePolicy {
    return createSessionWorkspacePolicy({
        roots: [root],
        homeDirectory: os.homedir(),
        stateRoot: path.join(os.tmpdir(), 'published-source-reader-test-state'),
    });
}

function withTempRepo<T>(fn: (repoPath: string) => Promise<T>): Promise<T> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-source-reader-'));
    const repoPath = path.join(tempDir, 'repo');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    return fn(repoPath).finally(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
}

const PUBLISHED = new Set(['src/runtime.ts']);

function readSource(input: {
    repoPath: string;
    maxBytes?: number;
    onAuthorized?: () => Promise<void> | void;
}) {
    return readAuthorizedPublishedSource({
        workspacePolicy: buildWorkspacePolicy(input.repoPath),
        codebaseRoot: input.repoPath,
        requestedPath: path.join(input.repoPath, 'src', 'runtime.ts'),
        publishedRelativePaths: PUBLISHED,
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
        ...(input.onAuthorized ? { onAuthorized: input.onAuthorized } : {}),
    });
}

test('readAuthorizedPublishedSource returns bytes plus stable identity evidence', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'export function run() { return true; }\n', 'utf8');

        const result = await readSource({ repoPath });

        assert.equal(result.bytes.toString('utf8'), 'export function run() { return true; }\n');
        assert.equal(result.codebaseRoot, repoPath);
        assert.equal(result.absolutePath, filePath);
        assert.equal(result.relativePath, 'src/runtime.ts');
        assert.equal(result.observedStat.size, 39);
        assert.equal(typeof result.identity.stableIdentity, 'string');
        assert.equal(result.identity.canonicalRelativePath, 'src/runtime.ts');
        assert.equal(result.sourceMeasurementObservation, undefined);
    });
});

test('readAuthorizedUnindexedSource reads a regular file without a publication manifest', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'plain.ts');
        fs.writeFileSync(filePath, 'export const plain = 1;\n', 'utf8');
        const result = await readAuthorizedUnindexedSource({
            workspacePolicy: buildWorkspacePolicy(repoPath),
            codebaseRoot: repoPath,
            requestedPath: filePath,
        });
        assert.equal(result.bytes.toString('utf8'), 'export const plain = 1;\n');
        assert.equal(result.relativePath, 'src/plain.ts');
    });
});

test('readAuthorizedUnindexedSource rejects final symlinks, outside-root paths, and oversized files', async () => {
    await withTempRepo(async (repoPath) => {
        const target = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(target, 'export const runtime = 1;\n', 'utf8');
        const link = path.join(repoPath, 'src', 'link.ts');
        fs.symlinkSync(target, link);
        const policy = buildWorkspacePolicy(repoPath);
        await assert.rejects(
            () => readAuthorizedUnindexedSource({ workspacePolicy: policy, codebaseRoot: repoPath, requestedPath: link }),
            (error: unknown) => error instanceof PublishedFileAuthorizationError && error.code === 'FINAL_SYMLINK_REJECTED',
        );
        const outside = path.join(path.dirname(repoPath), 'outside.ts');
        fs.writeFileSync(outside, 'export const outside = 1;\n', 'utf8');
        try {
            await assert.rejects(() => readAuthorizedUnindexedSource({
                workspacePolicy: policy,
                codebaseRoot: repoPath,
                requestedPath: outside,
            }));
        } finally {
            fs.rmSync(outside, { force: true });
        }
        await assert.rejects(
            () => readAuthorizedUnindexedSource({
                workspacePolicy: policy,
                codebaseRoot: repoPath,
                requestedPath: target,
                maxBytes: 4,
            }),
            (error: unknown) => error instanceof AuthorizedSourceReadError && error.code === 'FILE_TOO_LARGE',
        );
    });
});

test('readAuthorizedPublishedSource rejects an oversized file before any read', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'small\n', 'utf8');
        // Enlarge as a sparse file far beyond the configured ceiling: the
        // denial must precede any allocation or content read.
        fs.truncateSync(filePath, 64 * 1024 * 1024);
        let hookRan = false;

        await assert.rejects(
            () => readSource({
                repoPath,
                maxBytes: 1024,
                onAuthorized: () => {
                    hookRan = true;
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, 'FILE_TOO_LARGE');
                assert.equal(error.maxBytes, 1024);
                assert.equal(error.observedSize, 64 * 1024 * 1024);
                assert.match(error.message, /READ_FILE_MAX_BYTES/);
                return true;
            },
        );
        // The post-authorization hook never runs: the ceiling is enforced
        // before the read and before any caller-visible side effect.
        assert.equal(hookRan, false);
    });
});

test('readAuthorizedPublishedSource defaults to the 8 MiB ceiling', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'small\n', 'utf8');
        fs.truncateSync(filePath, READ_FILE_MAX_BYTES_DEFAULT + 1);

        await assert.rejects(
            () => readSource({ repoPath }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, 'FILE_TOO_LARGE');
                assert.equal(error.maxBytes, READ_FILE_MAX_BYTES_DEFAULT);
                return true;
            },
        );
    });
});

test('readAuthorizedPublishedSource detects replacement after authorization via rename', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        const original = 'export const ORIGINAL = "CONTENT";\n';
        fs.writeFileSync(filePath, original, 'utf8');
        const swapPath = path.join(repoPath, 'src', 'swap.tmp');

        await assert.rejects(
            () => readSource({
                repoPath,
                onAuthorized: async () => {
                    // Rename a new file over the authorized path: the open
                    // descriptor still names the original inode, so the
                    // pathname rebinding after the read must fail closed.
                    fs.writeFileSync(swapPath, 'export const REPLACED = "SECRET";\n', 'utf8');
                    fs.renameSync(swapPath, filePath);
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, 'FILE_REPLACED');
                assert.match(error.message, /replaced|changed/i);
                return true;
            },
        );
    });
});

test('readAuthorizedPublishedSource detects same-size replacement after authorization', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        const original = 'export const ORIGINAL = "AAAA";\n';
        const sameSize = 'export const REPLACED = "BBBB";\n';
        assert.equal(Buffer.byteLength(original), Buffer.byteLength(sameSize));
        fs.writeFileSync(filePath, original, 'utf8');

        await assert.rejects(
            () => readSource({
                repoPath,
                onAuthorized: async () => {
                    // Rewrite the same inode with same-size content: only the
                    // descriptor metadata (mtime/ctime) can reveal the change,
                    // which the post-read stability verification checks.
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    fs.writeFileSync(filePath, sameSize, 'utf8');
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, 'FILE_REPLACED');
                return true;
            },
        );
    });
});

test('readAuthorizedPublishedSource detects deletion and recreation after authorization', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'export const ORIGINAL = "CONTENT";\n', 'utf8');

        await assert.rejects(
            () => readSource({
                repoPath,
                onAuthorized: async () => {
                    // Delete the authorized target and recreate it: the open
                    // descriptor pins the old inode, so the recreated path
                    // must fail the identity rebinding.
                    fs.rmSync(filePath);
                    fs.writeFileSync(filePath, 'export const RECREATED = "CONTENT";\n', 'utf8');
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, 'FILE_REPLACED');
                return true;
            },
        );
    });
});

test('readAuthorizedPublishedSource composes the unchanged publication gates', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'export function run() { return true; }\n', 'utf8');

        // Unpublished file: the manifest gate denies before any content read.
        await assert.rejects(
            () => readAuthorizedPublishedSource({
                workspacePolicy: buildWorkspacePolicy(repoPath),
                codebaseRoot: repoPath,
                requestedPath: filePath,
                publishedRelativePaths: new Set(['src/other.ts']),
            }),
            (error: unknown) => {
                assert.ok(error instanceof PublishedFileAuthorizationError);
                assert.equal(error.code, 'FILE_NOT_PUBLISHED');
                return true;
            },
        );

        // Out-of-workspace path: the session policy denies before publication.
        const outside = path.join(os.tmpdir(), `satori-outside-${process.pid}-${Date.now()}.ts`);
        fs.writeFileSync(outside, 'secret\n', 'utf8');
        try {
            await assert.rejects(
                () => readAuthorizedPublishedSource({
                    workspacePolicy: buildWorkspacePolicy(repoPath),
                    codebaseRoot: repoPath,
                    requestedPath: outside,
                    publishedRelativePaths: PUBLISHED,
                }),
                (error: unknown) => {
                    assert.ok(error instanceof WorkspaceAuthorizationError);
                    assert.equal(error.code, 'ROOT_NOT_AUTHORIZED');
                    return true;
                },
            );
        } finally {
            fs.rmSync(outside, { force: true });
        }
    });
});

test('readAuthorizedPublishedSource records the source measurement ledger when requested', async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, 'src', 'runtime.ts');
        fs.writeFileSync(filePath, 'export function run() { return true; }\n', 'utf8');
        const ledgerFile = path.join(repoPath, 'ledger.jsonl');

        await withSourceMeasurementOperation({
            operation: 'read_file',
            ledgerFile,
            rootDir: repoPath,
        }, async () => {
            const result = await readAuthorizedPublishedSource({
                workspacePolicy: buildWorkspacePolicy(repoPath),
                codebaseRoot: repoPath,
                requestedPath: filePath,
                publishedRelativePaths: PUBLISHED,
                sourceMeasurement: {
                    owner: 'validation',
                    filePath,
                    scanKind: 'complete',
                },
            });
            assert.ok(result.sourceMeasurementObservation !== undefined);
        });

        const records = fs.readFileSync(ledgerFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const observation = records.find((record) => record.kind === 'source_observation');
        assert.ok(observation, 'expected a source_observation record');
        assert.equal(observation.logicalBytesRequested, 39);
        const ioRecord = records.find((record) => record.kind === 'source_io');
        assert.ok(ioRecord, 'expected a source_io record');
        assert.equal(ioRecord.basis, 'stream_chunk');
        assert.equal(ioRecord.bytesObtained, 39);
        const outcome = records.find((record) => record.kind === 'source_observation_outcome');
        assert.ok(outcome, 'expected a source_observation_outcome record');
        assert.equal(outcome.status, 'completed');
    });
});

test("readAuthorizedPublishedSource detects truncation inside onAuthorized during read", async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, "src", "runtime.ts");
        fs.writeFileSync(filePath, "export function run() { return true; }\n", "utf8");

        await assert.rejects(
            () => readSource({
                repoPath,
                onAuthorized: async () => {
                    // Truncate the file inside onAuthorized during the read process
                    fs.truncateSync(filePath, 5);
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, "FILE_REPLACED");
                assert.match(error.message, /does not match the observed size|changed/i);
                return true;
            },
        );
    });
});

test("readAuthorizedPublishedSource maps RootBoundFileError to FILE_REPLACED and records non-completed measurement outcome when truncated inside onAuthorized", async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, "src", "runtime.ts");
        fs.writeFileSync(filePath, "export function run() { return true; }\n", "utf8");
        const ledgerFile = path.join(repoPath, "ledger.jsonl");

        await withSourceMeasurementOperation({
            operation: "read_file",
            ledgerFile,
            rootDir: repoPath,
        }, async () => {
            await assert.rejects(
                () => readAuthorizedPublishedSource({
                    workspacePolicy: buildWorkspacePolicy(repoPath),
                    codebaseRoot: repoPath,
                    requestedPath: filePath,
                    publishedRelativePaths: PUBLISHED,
                    onAuthorized: async () => {
                        fs.truncateSync(filePath, 0);
                    },
                    sourceMeasurement: {
                        owner: "validation",
                        filePath,
                        scanKind: "complete",
                    },
                }),
                (error: unknown) => {
                    assert.ok(error instanceof AuthorizedSourceReadError);
                    assert.equal(error.code, "FILE_REPLACED");
                    return true;
                },
            );
        });

        const records = fs.readFileSync(ledgerFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const outcome = records.find((record) => record.kind === "source_observation_outcome");
        assert.ok(outcome, "expected a source_observation_outcome record");
        assert.notEqual(outcome.status, "completed");
    });
});

test("readAuthorizedPublishedSource detects growth inside onAuthorized during read", async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, "src", "runtime.ts");
        fs.writeFileSync(filePath, "export function run() { return true; }\n", "utf8");

        await assert.rejects(
            () => readSource({
                repoPath,
                onAuthorized: async () => {
                    fs.appendFileSync(filePath, "unexpected growth beyond observed size\n");
                },
            }),
            (error: unknown) => {
                assert.ok(error instanceof AuthorizedSourceReadError);
                assert.equal(error.code, "FILE_REPLACED");
                assert.match(error.message, /grew beyond the observed size|changed/i);
                return true;
            },
        );
    });
});

test("readAuthorizedPublishedSource stops on abort inside onAuthorized without reading content", async () => {
    await withTempRepo(async (repoPath) => {
        const filePath = path.join(repoPath, "src", "runtime.ts");
        fs.writeFileSync(filePath, "export function run() { return true; }\n", "utf8");
        const controller = new AbortController();

        await assert.rejects(
            () => readAuthorizedPublishedSource({
                workspacePolicy: buildWorkspacePolicy(repoPath),
                codebaseRoot: repoPath,
                requestedPath: filePath,
                publishedRelativePaths: PUBLISHED,
                signal: controller.signal,
                onAuthorized: () => {
                    controller.abort(new Error("read_aborted"));
                },
            }),
            /read_aborted/,
        );
    });
});

test('createAuthorizedPublishedSourceReader matches async reader, revalidates batches, and blocks concurrent parent symlink swaps', async () => {
    await withTempRepo(async (repoPath) => {
        const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-reader-outside-'));
        try {
            const subDir = path.join(repoPath, 'src', 'mod');
            fs.mkdirSync(subDir, { recursive: true });
            const file1 = path.join(subDir, 'a.ts');
            const file2 = path.join(subDir, 'b.ts');
            fs.writeFileSync(file1, 'export const a = 1;\n', 'utf8');
            fs.writeFileSync(file2, 'export const b = 2;\n', 'utf8');
            fs.writeFileSync(path.join(outsideDir, 'b.ts'), 'SECRET_OUTSIDE\n', 'utf8');

            const published = new Set(['src/mod/a.ts', 'src/mod/b.ts']);
            let rootAllowed = true;
            let rootChecks = 0;
            const basePolicy = buildWorkspacePolicy(repoPath);
            const dynamicPolicy: SessionWorkspacePolicy = {
                roots: basePolicy.roots,
                authorizeRoot(candidate) {
                    rootChecks += 1;
                    if (!rootAllowed) {
                        throw new WorkspaceAuthorizationError('ROOT_NOT_AUTHORIZED', 'revoked');
                    }
                    return basePolicy.authorizeRoot(candidate);
                },
                authorizePath(candidate) {
                    return basePolicy.authorizePath(candidate);
                },
                authorizeDestructiveRoot(candidate) {
                    return basePolicy.authorizeDestructiveRoot(candidate);
                },
            };

            const reader = createAuthorizedPublishedSourceReader({
                workspacePolicy: dynamicPolicy,
                codebaseRoot: repoPath,
                publishedRelativePaths: published,
            });
            // Lazy construction: must not check root until first read.
            assert.equal(rootChecks, 0);

            const text1 = await reader.withRead({ requestedPath: file1 }, (src) => src.bytes.toString('utf8'));
            assert.equal(text1, 'export const a = 1;\n');
            assert.equal(rootChecks, 1);

            // Second read in the same batch reuses the verified root & exact parent cache.
            const text2 = await reader.withRead({ requestedPath: file2 }, (src) => src.bytes.toString('utf8'));
            assert.equal(text2, 'export const b = 2;\n');
            if (reader.supportsSync) {
                assert.equal(rootChecks, 1);
            }

            // Concurrent parent directory swap to outside symlink must fail closed even though parent was cached!
            if (reader.supportsSync) {
                fs.rmSync(subDir, { recursive: true, force: true });
                fs.symlinkSync(outsideDir, subDir, 'dir');
                assert.throws(
                    () => reader.withReadSync(file2, (src) => src.bytes.toString('utf8')),
                    (error: unknown) => error instanceof PublishedFileAuthorizationError && error.code === 'OUTSIDE_CODEBASE_ROOT',
                );
                // Restore real dir for revocation check
                fs.unlinkSync(subDir);
                fs.mkdirSync(subDir, { recursive: true });
                fs.writeFileSync(file1, 'export const a = 1;\n', 'utf8');
            }

            // Policy revocation takes effect immediately after revalidateBatch()
            rootAllowed = false;
            reader.revalidateBatch();
            await assert.rejects(
                () => reader.withRead({ requestedPath: file1 }, (src) => src.bytes.toString('utf8')),
                (error: unknown) => error instanceof WorkspaceAuthorizationError && error.code === 'ROOT_NOT_AUTHORIZED',
            );
        } finally {
            fs.rmSync(outsideDir, { recursive: true, force: true });
        }
    });
});

test('createAuthorizedPublishedSourceReader honors mid-batch workspace-policy revocation on the very next file', async (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-reader-policy-revoke-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, 'home');
    const stateRoot = path.join(home, '.satori');
    const repoPath = path.join(home, 'repo', 'app');
    fs.mkdirSync(path.join(repoPath, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    const file1 = path.join(repoPath, 'src', 'a.ts');
    const file2 = path.join(repoPath, 'src', 'b.ts');
    fs.writeFileSync(file1, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(file2, 'export const b = 2;\n', 'utf8');
    const policyPath = path.join(stateRoot, SATORI_WORKSPACE_POLICY_FILENAME);
    fs.writeFileSync(policyPath, JSON.stringify({
        version: SATORI_WORKSPACE_POLICY_VERSION, mode: 'automatic', approvedRoots: [],
    }));

    const workspacePolicy = createSessionWorkspacePolicy({
        roots: [repoPath],
        homeDirectory: home,
        stateRoot,
        allowImplicitBroadContainerRoot: true,
    });
    const reader = createAuthorizedPublishedSourceReader({
        workspacePolicy,
        codebaseRoot: repoPath,
        publishedRelativePaths: new Set(['src/a.ts', 'src/b.ts']),
    });
    if (!reader.supportsSync) {
        t.skip('descriptor-bound sync reads unavailable on this platform');
        return;
    }

    // Revoke the root mid-batch, between file #1 authorization and file #2.
    // Before the epoch check, file #2 still succeeded inside the 32-file
    // revalidation interval; now it must fail before any byte is read.
    const text1 = reader.withReadSync(file1, (src) => src.bytes.toString('utf8'), {
        onBeforeRead: () => {
            fs.writeFileSync(policyPath, JSON.stringify({
                version: SATORI_WORKSPACE_POLICY_VERSION, mode: 'approved_only', approvedRoots: [],
            }));
        },
    });
    assert.equal(text1, 'export const a = 1;\n');

    let consumed = false;
    assert.throws(
        () => reader.withReadSync(file2, () => { consumed = true; return 'read'; }),
        (error: unknown) => error instanceof WorkspaceAuthorizationError && error.code === 'ROOT_NOT_AUTHORIZED',
    );
    assert.equal(consumed, false, 'no bytes may be read after revocation');
});

