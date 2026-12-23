import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';

import { buildPublicationPackageOwnership } from '../packages/ownership';
import { buildPublicationSourceCheckpoint } from '../sync/snapshot-codec';
import type { Publication } from './contracts';
import { PublicationStore, resolvePublicationGenerationRoot } from './publication-store';
import { RootMutationRuntime, getCurrentRootMutationLease, getRootMutationCoordinator } from './root-mutation-runtime';
import { publicationIdentity } from './storage-maintenance';

const COMMIT = 'a'.repeat(40);

function makePublication(canonicalRoot: string, id: string, policyHash = 'siblings-policy'): Publication {
    return {
        version: 2,
        id,
        canonicalRoot,
        createdAt: '2026-01-01T00:00:00.000Z',
        git: { commit: COMMIT, dirty: true },
        status: 'partial',
        policy: {
            profile: 'default',
            customExtensions: [],
            customIgnorePatterns: [],
            fileBasedIgnorePatterns: [],
            supportedExtensions: ['.ts'],
            effectiveIgnorePatterns: [],
            policyHash,
            controlSignature: 'siblings-control',
        },
        format: {
            indexFormatVersion: 'test-format',
            embeddingIdentity: 'test-embedding',
            relationshipVersion: 'test-relationships',
        },
        vector: { collectionName: `${id}-collection`, indexedFiles: 0, totalChunks: 0 },
        packageOwnership: true,
        navigation: null,
    };
}

function rootKey(canonicalRoot: string): string {
    return createHash('sha256').update(canonicalRoot).digest('hex');
}

async function siblingsFixture(t: TestContext) {
    const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'satori-sibling-sources-')));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const root = path.join(tempRoot, 'root');
    fs.mkdirSync(root);
    const stateRoot = path.join(tempRoot, 'state');
    const runtime = new RootMutationRuntime({
        stateDir: path.join(tempRoot, 'mutations'),
        ownerId: 'sibling-sources-test',
    });
    const store = new PublicationStore({
        stateRoot,
        mutationCoordinator: getRootMutationCoordinator(runtime),
    });
    const sibling = (name: string) => {
        const directory = path.join(tempRoot, name);
        fs.mkdirSync(directory);
        return directory;
    };
    const publish = async (targetRoot: string, id: string, policyHash?: string) => {
        const publication = makePublication(targetRoot, id, policyHash);
        await runtime.run(targetRoot, 'create', async () => {
            const lease = getCurrentRootMutationLease(runtime, targetRoot);
            store.stageSourceCheckpoint(targetRoot, id, buildPublicationSourceCheckpoint(targetRoot, {
                fileHashes: new Map(),
                fileStats: new Map(),
                unprocessedPaths: [],
            }), lease);
            store.stagePackageOwnership(
                targetRoot,
                id,
                buildPublicationPackageOwnership(targetRoot, [], new Map()),
                lease,
            );
            store.activate(publication, lease);
        });
        return publication;
    };
    return {
        stateRoot,
        root,
        store,
        sibling,
        publish,
        identity: publicationIdentity(makePublication(root, 'reference'))!,
    };
}

type SiblingFixture = Awaited<ReturnType<typeof siblingsFixture>>;

const cases: ReadonlyArray<{
    name: string;
    run(fixture: SiblingFixture, t: TestContext): Promise<void>;
}> = [
    {
        name: 'returns a dirty current and retained Publications matching the identity with checkpoints',
        async run(f) {
            const target = f.sibling('matching');
            await f.publish(target, 'older');
            await f.publish(target, 'newer');
            const sources = f.store.listSiblingSources(f.root, [target], f.identity);
            assert.deepEqual(
                sources.map(({ ref }) => [ref.id, ref.publication.git?.dirty, ref.publication.status]),
                [['newer', true, 'partial'], ['older', true, 'partial']],
            );
            assert.deepEqual(
                sources.map(({ checkpoint }) => checkpoint),
                [
                    f.store.getSourceCheckpoint(target, 'newer'),
                    f.store.getSourceCheckpoint(target, 'older'),
                ],
            );
        },
    },
    {
        name: 'skips a sibling Publication with a different identity',
        async run(f) {
            const matching = f.sibling('matching');
            const different = f.sibling('different');
            await f.publish(matching, 'matching-publication');
            await f.publish(different, 'different-publication', 'different-policy');
            const sources = f.store.listSiblingSources(f.root, [different, matching], f.identity);
            assert.deepEqual(sources.map(({ ref }) => ref.id), ['matching-publication']);
        },
    },
    {
        name: 'warns for an unreadable checkpoint and still returns another sibling',
        async run(f, t) {
            const bad = f.sibling('bad');
            const good = f.sibling('good');
            await f.publish(bad, 'bad-publication');
            await f.publish(good, 'good-publication');
            fs.writeFileSync(
                path.join(resolvePublicationGenerationRoot(bad, 'bad-publication', f.stateRoot), 'source.json'),
                '{ damaged',
            );
            const warnings: string[] = [];
            t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
            const sources = f.store.listSiblingSources(f.root, [bad, good], f.identity);
            assert.deepEqual(sources.map(({ ref }) => ref.id), ['good-publication']);
            assert.equal(warnings.length, 1);
            assert.match(warnings[0], /bad-publication.*unreadable source checkpoint/);
        },
    },
    {
        name: 'creates no state or timestamps for an unindexed sibling and preserves last-used',
        async run(f) {
            const indexed = f.sibling('indexed');
            const unindexed = f.sibling('unindexed');
            await f.publish(indexed, 'indexed-publication');
            const publicationsRoot = path.join(f.stateRoot, 'publications');
            const beforeRoots = fs.readdirSync(publicationsRoot).sort();
            const unindexedPublicationRoot = path.join(publicationsRoot, rootKey(unindexed));
            const indexedLastUsed = path.join(publicationsRoot, rootKey(indexed), 'last-used.json');
            const originalTime = new Date('2001-02-03T04:05:06.000Z');
            fs.utimesSync(indexedLastUsed, originalTime, originalTime);
            const beforeLastUsed = {
                mtimeMs: fs.statSync(indexedLastUsed).mtimeMs,
                content: fs.readFileSync(indexedLastUsed, 'utf8'),
            };

            assert.deepEqual(f.store.listSiblingSources(f.root, [unindexed], f.identity), []);
            const sources = f.store.listSiblingSources(f.root, [indexed, unindexed], f.identity);

            assert.deepEqual(sources.map(({ ref }) => ref.id), ['indexed-publication']);
            assert.equal(fs.existsSync(unindexedPublicationRoot), false);
            assert.deepEqual(fs.readdirSync(publicationsRoot).sort(), beforeRoots);
            assert.equal(fs.statSync(indexedLastUsed).mtimeMs, beforeLastUsed.mtimeMs);
            assert.equal(fs.readFileSync(indexedLastUsed, 'utf8'), beforeLastUsed.content);
        },
    },
];

for (const scenario of cases) {
    test(`listSiblingSources ${scenario.name}`, async (t) => {
        await scenario.run(await siblingsFixture(t), t);
    });
}
