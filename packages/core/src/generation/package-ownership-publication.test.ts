import { NAVIGATION_SNAPSHOT_FILE_NAME } from '../navigation/snapshot';
import { NAVIGATION_PACK } from '../symbols/navigation-pack';
import { contribution } from '../symbols/navigation-pack-fixture';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Context } from '../core/context';
import { IndexingPipeline } from '../core/indexing-pipeline';
import { JsonNavigationStore } from '../navigation/store';
import { IndexGenerationWorkflow } from './index-generation-workflow';
import { Embedding, EMBEDDING_NORMALIZATION_POLICY_VERSION } from '../embedding';
import { resolvePublicationGenerationRoot } from './publication-store';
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
    async embedDocuments(texts: string[]) {
        return Promise.all(texts.map(() => this.embedQuery()));
    }
}

function writeFile(root: string, relativePath: string, contents: string): void {
    const absolutePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, contents);
}

function createContext(databasePath: string, navigationStore?: JsonNavigationStore) {
    const database = new NativeVectorDatabase({ databasePath });
    const context = new Context({
        embedding: new FixtureEmbedding(),
        vectorDatabase: database,
        ...(navigationStore ? { navigationStore } : {}),
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({
                language: input.language,
                occurrencesByFile: new Map(),
            }),
        },
    });
    return { database, context };
}

test('publication remembers the observed Git checkout across full and incremental builds', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-revision-'));
    const root = path.join(tempRoot, 'repo');
    const fixture = createContext(path.join(tempRoot, 'vectors'));
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    try {
        writeFile(root, 'main.py', 'def main():\n    return 1\n');
        git('init', '-q');
        git('add', 'main.py');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
        const commit = git('rev-parse', 'HEAD');
        await fixture.context.indexCodebase(root);
        const initial = fixture.context.getCurrentPublication(root);
        assert.deepEqual(initial?.publication.git, { commit, dirty: false });
        writeFile(root, 'extra.py', 'def extra():\n    return 2\n');
        await fixture.context.reindexByChange(root);
        assert.deepEqual(fixture.context.getCurrentPublication(root)?.publication.git, { commit, dirty: true });
        assert.deepEqual(initial?.publication.git, { commit, dirty: false });
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('a no-change sync relabels the publication only for a clean checkout', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-relabel-'));
    const root = path.join(tempRoot, 'repo');
    const fixture = createContext(path.join(tempRoot, 'vectors'));
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    const commitAll = () => {
        git('add', '.');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'change');
        return git('rev-parse', 'HEAD');
    };
    const current = () => fixture.context.getCurrentPublication(root)!;
    try {
        writeFile(root, 'main.py', 'def main():\n    return 1\n');
        git('init', '-q');
        const first = commitAll();
        writeFile(root, 'main.py', 'def main():\n    return 2\n');
        await fixture.context.indexCodebase(root);
        const published = current();
        assert.deepEqual(published.publication.git, { commit: first, dirty: true });

        await fixture.context.reindexByChange(root);
        assert.deepEqual(current(), published, 'a dirty checkout proves nothing new');

        const second = commitAll();
        writeFile(root, 'image.png', 'not indexed');
        assert.deepEqual((await fixture.context.reindexByChange(root)).changedFiles, []);
        assert.deepEqual(current(), published, 'a new commit with other uncommitted files is not relabeled');
        fs.rmSync(path.join(root, 'image.png'));

        const result = await fixture.context.reindexByChange(root);
        assert.deepEqual(result.changedFiles, []);
        assert.deepEqual(current(), {
            id: published.id,
            publication: { ...published.publication, git: { commit: second, dirty: false } },
        }, 'only the label changes');

        // New content is published normally, never relabeled onto the old index.
        writeFile(root, 'main.py', 'def main():\n    return 3\n');
        const third = commitAll();
        assert.deepEqual((await fixture.context.reindexByChange(root)).changedFiles, ['main.py']);
        assert.notEqual(current().id, published.id);
        assert.deepEqual(current().publication.git, { commit: third, dirty: false });
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('warm publication admission reuses parsed navigation across validation reads', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-navigation-admission-'));
    const root = path.join(tempRoot, 'repo');
    writeFile(root, 'main.py', 'def main():\n    return 1\n');
    const navigationStore = new JsonNavigationStore();
    const fixture = createContext(path.join(tempRoot, 'vectors'), navigationStore);
    try {
        await fixture.context.indexCodebase(root);
        const publication = fixture.context.getCurrentPublication(root);
        assert.ok(publication);
        assert.equal(await fixture.context.getPublicationNavigationStatus(publication), 'valid');
        const navigationRoot = fixture.context.getPublicationNavigationAddress(publication)?.navigationRoot;
        assert.ok(navigationRoot);

        const originalReadFile = fs.promises.readFile;
        const navigationReads: string[] = [];
        Object.defineProperty(fs.promises, 'readFile', {
            configurable: true,
            value: (...args: unknown[]) => {
                if (String(args[0]).startsWith(navigationRoot)) navigationReads.push(String(args[0]));
                return Reflect.apply(originalReadFile, fs.promises, args);
            },
        });
        try {
            assert.equal(await fixture.context.isPublicationReadAdmitted(publication), true);
            assert.equal(await fixture.context.getPublicationNavigationStatus(publication), 'valid');
            assert.equal(await fixture.context.isPublicationReadAdmitted(publication), true);
            assert.equal(navigationReads.length, 0);
        } finally {
            Object.defineProperty(fs.promises, 'readFile', { configurable: true, value: originalReadFile });
        }

        const relationshipManifestPath = path.join(navigationRoot, 'relationships', 'manifest.json');
        const originalManifest = fs.readFileSync(relationshipManifestPath, 'utf8');
        fs.writeFileSync(relationshipManifestPath, '{ malformed');
        const coldFixture = createContext(path.join(tempRoot, 'vectors'), new JsonNavigationStore());
        try {
            const coldPublication = coldFixture.context.getCurrentPublication(root);
            assert.ok(coldPublication);
            assert.equal(await coldFixture.context.getPublicationNavigationStatus(coldPublication), 'corrupt');
        } finally {
            await coldFixture.context.dispose();
            await coldFixture.database.close();
            fs.writeFileSync(relationshipManifestPath, originalManifest);
        }
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('cold light validation and read admission do not hydrate publication navigation', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-light-admission-'));
    const root = path.join(tempRoot, 'repo');
    const vectorsPath = path.join(tempRoot, 'vectors');
    writeFile(root, 'main.py', 'def main():\n    return 1\n');
    const fixture = createContext(vectorsPath);
    try {
        await fixture.context.indexCodebase(root);
        const publication = fixture.context.getCurrentPublication(root);
        assert.ok(publication);
        const navigationRoot = fixture.context.getPublicationNavigationAddress(publication)?.navigationRoot;
        assert.ok(navigationRoot);

        const cold = createContext(vectorsPath, new JsonNavigationStore({ persistentSnapshots: true }));
        try {
            const snapshotPath = path.join(path.dirname(navigationRoot), NAVIGATION_SNAPSHOT_FILE_NAME);
            const hydrationReads: string[] = [];
            const record = (file: unknown) => {
                const candidate = String(file);
                if (candidate === snapshotPath || candidate === path.join(navigationRoot, NAVIGATION_PACK) || candidate.startsWith(path.join(navigationRoot, 'symbols') + path.sep)) {
                    hydrationReads.push(candidate);
                }
            };
            const originalReadFile = fs.promises.readFile;
            const originalOpen = fs.promises.open;
            Object.defineProperty(fs.promises, 'readFile', {
                configurable: true,
                value: (...args: unknown[]) => {
                    record(args[0]);
                    return Reflect.apply(originalReadFile, fs.promises, args);
                },
            });
            Object.defineProperty(fs.promises, 'open', {
                configurable: true,
                value: (...args: unknown[]) => {
                    record(args[0]);
                    return Reflect.apply(originalOpen, fs.promises, args);
                },
            });
            try {
                const validation = await cold.context.getCurrentPublicationForValidation(root, { navigation: 'light' });
                assert.equal(validation.status, 'valid');
                assert.equal(validation.navigationStatus, 'valid');
                const coldPublication = cold.context.getCurrentPublication(root);
                assert.ok(coldPublication);
                assert.equal(await cold.context.isPublicationReadAdmitted(coldPublication), true);
                assert.deepEqual(hydrationReads, []);
            } finally {
                Object.defineProperty(fs.promises, 'readFile', { configurable: true, value: originalReadFile });
                Object.defineProperty(fs.promises, 'open', { configurable: true, value: originalOpen });
            }
        } finally {
            await cold.context.dispose();
            await cold.database.close();
        }
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('getPublicationNavigationStatus reports corrupt when a relationship shard body is corrupt while its manifest stays intact', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-navigation-corrupt-shard-'));
    const root = path.join(tempRoot, 'repo');
    writeFile(root, 'main.py', 'def helper():\n    return 1\n\ndef main():\n    return helper()\n');
    const vectorsPath = path.join(tempRoot, 'vectors');
    const fixture = createContext(vectorsPath, new JsonNavigationStore());
    try {
        await fixture.context.indexCodebase(root);
        const publication = fixture.context.getCurrentPublication(root);
        assert.ok(publication);
        const navigationRoot = fixture.context.getPublicationNavigationAddress(publication)?.navigationRoot;
        assert.ok(navigationRoot);

        const shard = await contribution(navigationRoot);
        await shard.replace(Buffer.from('{ malformed shard body'));

        const coldFixture = createContext(vectorsPath, new JsonNavigationStore());
        try {
            const coldPublication = coldFixture.context.getCurrentPublication(root);
            assert.ok(coldPublication);
            assert.equal(await coldFixture.context.getPublicationNavigationStatus(coldPublication), 'corrupt');
        } finally {
            await coldFixture.context.dispose();
            await coldFixture.database.close();
            await shard.replace(shard.bytes);
        }
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

function ownerFor(
    ownership: NonNullable<ReturnType<Context['getPublicationPackageOwnership']>>,
    filePath: string,
): string | null | undefined {
    return ownership.files.find((entry) => entry.path === filePath)?.packageRoot;
}

test('package ownership persists with the Publication and reopens without repository rediscovery', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-publication-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    writeFile(root, 'package.json', JSON.stringify({ name: 'workspace-root', private: true }));
    writeFile(root, 'packages/a/package.json', JSON.stringify({ name: '@fixture/a' }));
    writeFile(root, 'packages/a/src/a.py', 'def a():\n    return 1\n');
    writeFile(root, 'repository.py', 'def repository():\n    return 1\n');

    let first = createContext(databasePath);
    try {
        await first.context.indexCodebase(root);
        const current = first.context.getCurrentPublication(root);
        assert.ok(current);

        const ownership = first.context.getPublicationPackageOwnership(current);
        assert.ok(ownership);
        assert.equal(ownership.workspace?.kind, 'pnpm');
        assert.equal(
            ownership.packages.find((entry) => entry.root === '')?.name,
            'workspace-root',
        );
        assert.equal(
            ownership.packages.find((entry) => entry.root === 'packages/a')?.name,
            '@fixture/a',
        );
        assert.equal(ownerFor(ownership, 'packages/a/src/a.py'), 'packages/a');
        assert.equal(ownerFor(ownership, 'repository.py'), '');
        assert.equal(
            ownership.controlFiles.some(([filePath]) => filePath === 'package.json'),
            true,
        );

        const persistedPath = path.join(
            resolvePublicationGenerationRoot(root, current.id),
            'ownership.json',
        );
        assert.equal(fs.existsSync(persistedPath), true);

        const expected = structuredClone(ownership);
        await first.context.dispose();
        await first.database.close();

        first = createContext(databasePath);
        const reopenedPublication = first.context.getCurrentPublication(root);
        assert.ok(reopenedPublication);
        assert.equal(reopenedPublication.id, current.id);
        assert.deepEqual(
            first.context.getPublicationPackageOwnership(reopenedPublication),
            expected,
        );
        assert.equal(
            (await first.context.getCurrentPublicationForValidation(root)).status,
            'valid',
        );
    } finally {
        await first.context.dispose();
        await first.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('incremental sync reassigns unchanged files when a nested workspace package appears and disappears', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-sync-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/**'\n");
    writeFile(root, 'packages/a/package.json', JSON.stringify({ name: '@fixture/a' }));
    writeFile(root, 'packages/a/src/a.py', 'def a():\n    return 1\n');
    writeFile(root, 'packages/a/plugins/b/src/b.py', 'def b():\n    return 1\n');

    const fixture = createContext(databasePath);
    try {
        await fixture.context.indexCodebase(root);
        const initial = fixture.context.getCurrentPublication(root);
        assert.ok(initial);
        const initialOwnership = fixture.context.getPublicationPackageOwnership(initial);
        assert.ok(initialOwnership);
        assert.equal(ownerFor(initialOwnership, 'packages/a/plugins/b/src/b.py'), 'packages/a');

        writeFile(
            root,
            'packages/a/plugins/b/package.json',
            JSON.stringify({ name: '@fixture/b' }),
        );
        await fixture.context.reindexByChange(root);

        const nested = fixture.context.getCurrentPublication(root);
        assert.ok(nested);
        assert.notEqual(nested.id, initial.id);
        const nestedOwnership = fixture.context.getPublicationPackageOwnership(nested);
        assert.ok(nestedOwnership);
        assert.equal(
            nestedOwnership.packages.find((entry) => entry.root === 'packages/a/plugins/b')?.name,
            '@fixture/b',
        );
        assert.equal(
            ownerFor(nestedOwnership, 'packages/a/plugins/b/src/b.py'),
            'packages/a/plugins/b',
        );

        fs.unlinkSync(path.join(root, 'packages/a/plugins/b/package.json'));
        await fixture.context.reindexByChange(root);

        const restored = fixture.context.getCurrentPublication(root);
        assert.ok(restored);
        assert.notEqual(restored.id, nested.id);
        const restoredOwnership = fixture.context.getPublicationPackageOwnership(restored);
        assert.ok(restoredOwnership);
        assert.equal(
            restoredOwnership.packages.some((entry) => entry.root === 'packages/a/plugins/b'),
            false,
        );
        assert.equal(ownerFor(restoredOwnership, 'packages/a/plugins/b/src/b.py'), 'packages/a');
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('root package identity changes refresh ownership without ordinary source changes', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-root-refresh-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    writeFile(root, 'package.json', JSON.stringify({ name: 'root-before', private: true }));
    writeFile(root, 'packages/a/package.json', JSON.stringify({ name: '@fixture/a' }));
    writeFile(root, 'repository.py', 'def repository():\n    return 1\n');

    const fixture = createContext(databasePath);
    try {
        await fixture.context.indexCodebase(root);
        const before = fixture.context.getCurrentPublication(root);
        assert.ok(before);
        const beforeOwnership = fixture.context.getPublicationPackageOwnership(before);
        assert.ok(beforeOwnership);
        const beforeRootControlHash = beforeOwnership.controlFiles
            .find(([filePath]) => filePath === 'package.json')?.[1];
        assert.ok(beforeRootControlHash);
        assert.equal(
            beforeOwnership.packages.find((entry) => entry.root === '')?.name,
            'root-before',
        );

        writeFile(root, 'package.json', JSON.stringify({ name: 'root-after', private: true }));
        await fixture.context.reindexByChange(root);

        const after = fixture.context.getCurrentPublication(root);
        assert.ok(after);
        assert.notEqual(after.id, before.id);
        const afterOwnership = fixture.context.getPublicationPackageOwnership(after);
        assert.ok(afterOwnership);
        assert.equal(
            afterOwnership.packages.find((entry) => entry.root === '')?.name,
            'root-after',
        );
        assert.equal(ownerFor(afterOwnership, 'repository.py'), '');
        assert.notEqual(
            afterOwnership.controlFiles.find(([filePath]) => filePath === 'package.json')?.[1],
            beforeRootControlHash,
        );
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('workspace membership transitions synchronize in both searchability directions', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-membership-sync-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/**'\n");
    writeFile(root, 'packages/a/package.json', JSON.stringify({ name: '@fixture/a' }));
    writeFile(root, 'packages/a/src/a.py', 'def a():\n    return 1\n');

    const fixture = createContext(databasePath);
    try {
        await fixture.context.indexCodebase(root);
        const initial = fixture.context.getCurrentPublication(root);
        assert.ok(initial);
        const initialOwnership = fixture.context.getPublicationPackageOwnership(initial);
        assert.ok(initialOwnership);
        assert.equal(ownerFor(initialOwnership, 'packages/a/src/a.py'), 'packages/a');
        assert.equal(
            initialOwnership.files.some((entry) => entry.path === 'packages/a/package.json'),
            false,
        );

        writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'other/**'\n");
        await fixture.context.reindexByChange(root);

        const removed = fixture.context.getCurrentPublication(root);
        assert.ok(removed);
        assert.notEqual(removed.id, initial.id);
        const removedOwnership = fixture.context.getPublicationPackageOwnership(removed);
        assert.ok(removedOwnership);
        assert.equal(
            removedOwnership.packages.some((entry) => entry.root === 'packages/a'),
            false,
        );
        assert.equal(ownerFor(removedOwnership, 'packages/a/src/a.py'), null);
        assert.equal(
            ownerFor(removedOwnership, 'packages/a/package.json'),
            null,
        );

        writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/**'\n");
        await fixture.context.reindexByChange(root);

        const restored = fixture.context.getCurrentPublication(root);
        assert.ok(restored);
        assert.notEqual(restored.id, removed.id);
        const restoredOwnership = fixture.context.getPublicationPackageOwnership(restored);
        assert.ok(restoredOwnership);
        assert.equal(
            restoredOwnership.packages.find((entry) => entry.root === 'packages/a')?.name,
            '@fixture/a',
        );
        assert.equal(ownerFor(restoredOwnership, 'packages/a/src/a.py'), 'packages/a');
        assert.equal(
            restoredOwnership.files.some((entry) => entry.path === 'packages/a/package.json'),
            false,
        );
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('read admission requires reindex when the package ownership sidecar is missing or malformed', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-corruption-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/**'\n");
    writeFile(root, 'package.json', JSON.stringify({ name: '@fixture/root' }));
    writeFile(root, 'packages/a/package.json', JSON.stringify({ name: '@fixture/a' }));
    writeFile(root, 'packages/a/plugins/b/package.json', JSON.stringify({ name: '@fixture/b' }));
    writeFile(root, 'root.py', 'def root():\n    return 1\n');
    writeFile(root, 'packages/a/a.py', 'def a():\n    return 1\n');
    writeFile(root, 'packages/a/plugins/b/b.py', 'def b():\n    return 1\n');

    const fixture = createContext(databasePath);
    try {
        await fixture.context.indexCodebase(root);
        const current = fixture.context.getCurrentPublication(root);
        assert.ok(current);
        assert.equal(
            (await fixture.context.getCurrentPublicationForValidation(root)).status,
            'valid',
        );

        const ownershipPath = path.join(
            resolvePublicationGenerationRoot(root, current.id),
            'ownership.json',
        );
        const originalSource = fs.readFileSync(ownershipPath, 'utf8');

        fs.unlinkSync(ownershipPath);
        assert.equal(
            (await fixture.context.getCurrentPublicationForValidation(root)).status,
            'requires_reindex',
        );
        fs.writeFileSync(ownershipPath, originalSource);

        fs.writeFileSync(ownershipPath, '{ malformed');
        assert.equal(
            (await fixture.context.getCurrentPublicationForValidation(root)).status,
            'requires_reindex',
        );
        fs.writeFileSync(ownershipPath, originalSource);

        assert.equal(
            (await fixture.context.getCurrentPublicationForValidation(root)).status,
            'valid',
        );

        // Descriptors written before format v2 are rejected, never read.
        const descriptorPath = path.join(resolvePublicationGenerationRoot(root, current.id), 'publication.json');
        const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
        fs.writeFileSync(descriptorPath, JSON.stringify({
            ...descriptor,
            version: 1,
            packageOwnership: { digest: 'legacy-digest' },
        }));
        assert.equal(fixture.context.getCurrentPublication(root), null);
        assert.equal(
            (await fixture.context.getCurrentPublicationForValidation(root)).status,
            'requires_reindex',
        );
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('a Publication from the previous index format is rejected as requiring reindex', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-package-compat-'));
    const root = path.join(tempRoot, 'repo');
    const databasePath = path.join(tempRoot, 'vectors');

    writeFile(root, 'package.json', JSON.stringify({ name: '@fixture/root' }));
    writeFile(root, 'src/main.py', 'def main():\n    return 1\n');

    const fixture = createContext(databasePath);
    try {
        await fixture.context.indexCodebase(root);
        const current = fixture.context.getCurrentPublication(root);
        assert.ok(current);

        const descriptorPath = path.join(
            resolvePublicationGenerationRoot(root, current.id),
            'publication.json',
        );
        const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8')) as {
            format: { indexFormatVersion: string };
        };
        const previousFormat = JSON.parse(descriptor.format.indexFormatVersion) as Record<string, unknown>;
        delete previousFormat.packageOwnershipVersion;
        descriptor.format.indexFormatVersion = JSON.stringify(previousFormat);
        fs.writeFileSync(descriptorPath, JSON.stringify(descriptor, null, 2) + '\n');

        assert.deepEqual(
            await fixture.context.getCurrentPublicationForValidation(root),
            { status: 'requires_reindex' },
        );
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('a forced reindex replaces an incompatible current Publication and leaves the old generation on disk', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-incompatible-reindex-'));
    const root = path.join(tempRoot, 'repo');
    writeFile(root, 'src/main.py', 'def main():\n    return 1\n');
    const fixture = createContext(path.join(tempRoot, 'vectors'));
    try {
        await fixture.context.indexCodebase(root);
        const previous = fixture.context.getCurrentPublication(root);
        assert.ok(previous);
        const previousGeneration = resolvePublicationGenerationRoot(root, previous.id);
        const descriptorPath = path.join(previousGeneration, 'publication.json');
        const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
        fs.writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, version: 1 }));
        assert.equal((await fixture.context.getCurrentPublicationForValidation(root)).status, 'requires_reindex');

        await fixture.context.indexCodebase(root, undefined, true);

        const replacement = fixture.context.getCurrentPublication(root);
        assert.ok(replacement);
        assert.notEqual(replacement.id, previous.id);
        assert.equal((await fixture.context.getCurrentPublicationForValidation(root)).status, 'valid');
        assert.ok(fs.existsSync(descriptorPath), 'incompatible generation must be left on disk');
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

class FailingEmbedding extends FixtureEmbedding {
    private calls = 0;
    override async embedDocuments(texts: string[]) {
        this.calls += 1;
        if (this.calls === 2) {
            // Fail while the caller has moved on to navigation work.
            await new Promise((resolve) => setTimeout(resolve, 50));
            throw new Error('fixture embedding failure');
        }
        return super.embedDocuments(texts);
    }
}

test('an embedding failure while navigation runs fails the index without publishing', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-payload-failure-'));
    const root = path.join(tempRoot, 'repo');
    for (let index = 0; index < 40; index++) {
        writeFile(root, `src/file${index}.py`, `def f${index}():\n    return ${index}\n`);
    }
    const database = new NativeVectorDatabase({ databasePath: path.join(tempRoot, 'vectors') });
    const context = new Context({
        embedding: new FailingEmbedding(),
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
    });
    const previousBatchSize = process.env.EMBEDDING_BATCH_SIZE;
    process.env.EMBEDDING_BATCH_SIZE = '4';
    try {
        await assert.rejects(context.indexCodebase(root), /fixture embedding failure/);
        assert.equal(context.getCurrentPublication(root) ?? null, null);
    } finally {
        if (previousBatchSize === undefined) delete process.env.EMBEDDING_BATCH_SIZE;
        else process.env.EMBEDDING_BATCH_SIZE = previousBatchSize;
        await context.dispose();
        await database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

class GatedEmbedding extends FixtureEmbedding {
    inFlight = 0;
    private gate: Promise<void> | undefined;
    private releaseGate: () => void = () => undefined;

    block() { this.gate = new Promise((resolve) => { this.releaseGate = resolve; }); }
    release() { this.releaseGate(); }

    override getBatchPolicy() {
        return { preferredMaxItems: 4, hardMaxItems: 4, hardTokenLimit: 200 };
    }

    override async embedDocuments(texts: string[]) {
        this.inFlight += 1;
        try {
            await this.gate;
            return await super.embedDocuments(texts);
        } finally {
            this.inFlight -= 1;
        }
    }
}

/**
 * Blocks embeddings until the file loop has failed, and records how many were
 * in flight when processFileList settled. The gate opens on the next
 * macrotask, after every microtask of the failing call has run, so a pipeline
 * that rejects without draining is observed with work in flight.
 */
function observeFailedFileLoop(embedding: GatedEmbedding) {
    embedding.block();
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
        if (String(args[0]).includes('Failed to index file')) setImmediate(() => embedding.release());
        originalConsoleError(...args);
    };
    const originalProcessFileList = IndexingPipeline.prototype.processFileList;
    const observed: { inFlightWhenSettled?: number } = {};
    IndexingPipeline.prototype.processFileList = function (...args) {
        return originalProcessFileList.apply(this, args).finally(() => {
            observed.inFlightWhenSettled = embedding.inFlight;
        });
    };
    return {
        observed,
        restore() {
            IndexingPipeline.prototype.processFileList = originalProcessFileList;
            console.error = originalConsoleError;
            embedding.release();
        },
    };
}

function writeSmallPythonFiles(root: string, prefix: string, count: number): void {
    for (let index = 0; index < count; index++) {
        writeFile(root, `src/${prefix}${index}.py`, `def ${prefix}${index}():\n    return ${index}\n`);
    }
}

// Sorted last; its single chunk exceeds the provider hard token limit.
function writeOversizedPythonFile(root: string): void {
    writeFile(root, 'src/zz_large.py', `def big():\n    return "${'x'.repeat(1500)}"\n`);
}

function createGatedContext(tempRoot: string) {
    const embedding = new GatedEmbedding();
    const database = new NativeVectorDatabase({ databasePath: path.join(tempRoot, 'vectors') });
    const context = new Context({
        embedding,
        vectorDatabase: database,
        semanticAnalyzer: {
            supportsLanguage: () => false,
            analyze: async (input) => ({ language: input.language, occurrencesByFile: new Map() }),
        },
    });
    return { embedding, database, context };
}

test('a file failure while embedding is in flight fails the index only after the payload stops', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-loop-failure-'));
    const root = path.join(tempRoot, 'repo');
    writeSmallPythonFiles(root, 'file', 8);
    writeOversizedPythonFile(root);
    const { embedding, database, context } = createGatedContext(tempRoot);
    const failure = observeFailedFileLoop(embedding);
    try {
        await assert.rejects(context.indexCodebase(root), /exceeding the provider hard limit/);
        assert.equal(failure.observed.inFlightWhenSettled, 0);
        assert.equal(context.getCurrentPublication(root) ?? null, null);
    } finally {
        failure.restore();
        await context.dispose();
        await database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('a file failure while delta embedding is in flight fails the sync only after the payload stops', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-delta-failure-'));
    const root = path.join(tempRoot, 'repo');
    writeSmallPythonFiles(root, 'file', 8);
    const { embedding, database, context } = createGatedContext(tempRoot);
    let failure: ReturnType<typeof observeFailedFileLoop> | undefined;
    try {
        await context.indexCodebase(root);
        const published = context.getCurrentPublication(root);
        assert.ok(published);

        writeSmallPythonFiles(root, 'added', 8);
        writeOversizedPythonFile(root);
        let forks = 0;
        const forkCollection = database.forkCollection.bind(database);
        database.forkCollection = async (...args) => {
            forks += 1;
            return forkCollection(...args);
        };
        failure = observeFailedFileLoop(embedding);
        await assert.rejects(context.reindexByChange(root), /exceeding the provider hard limit/);
        assert.equal(forks, 1, 'expected the atomic delta path');
        assert.equal(failure.observed.inFlightWhenSettled, 0);
        assert.deepEqual(context.getCurrentPublication(root), published);
    } finally {
        failure?.restore();
        await context.dispose();
        await database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

type NavigationDelta = { rebuildNavigationArtifactsForSyncDelta(...args: unknown[]): Promise<unknown> };

for (const outcome of ['both succeed', 'navigation fails', 'the search index fails'] as const) {
    test(`a delta builds its search index beside navigation: ${outcome}`, async (t) => {
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-delta-overlap-'));
        const root = path.join(tempRoot, 'repo');
        writeSmallPythonFiles(root, 'file', 8);
        const { database, context } = createContext(path.join(tempRoot, 'vectors'));
        const running = new Set<string>();
        const failure = new Error(`injected: ${outcome}`);
        try {
            await context.indexCodebase(root);
            const published = context.getCurrentPublication(root);
            assert.ok(published);
            const collections = await database.listCollections();

            // Each side waits for the other to start, then the failing side
            // throws while the surviving one still has a macrotask of work left.
            const signal = () => {
                let resolve = () => {};
                const promise = new Promise<void>((done) => { resolve = done; });
                return { promise, resolve };
            };
            const started = { navigation: signal(), index: signal() };
            const together = async (name: 'navigation' | 'index') => {
                running.add(name);
                started[name].resolve();
                let timer: NodeJS.Timeout | undefined;
                const alone = new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${name} ran alone`)), 10_000);
                });
                try {
                    await Promise.race([Promise.all([started.navigation.promise, started.index.promise]), alone]);
                } finally {
                    clearTimeout(timer);
                }
            };
            const survive = async <T>(name: string, run: () => Promise<T>) => {
                await new Promise((resolve) => setTimeout(resolve, 50));
                try { return await run(); } finally { running.delete(name); }
            };
            const prototype = IndexGenerationWorkflow.prototype as unknown as NavigationDelta;
            const rebuild = prototype.rebuildNavigationArtifactsForSyncDelta;
            t.mock.method(prototype, 'rebuildNavigationArtifactsForSyncDelta', async function (this: unknown, ...args: unknown[]) {
                await together('navigation');
                if (outcome === 'navigation fails') {
                    running.delete('navigation');
                    throw failure;
                }
                return survive('navigation', () => rebuild.apply(this, args));
            });
            const finalize = database.finalizeCollectionForSearch.bind(database);
            t.mock.method(database, 'finalizeCollectionForSearch', async (name: string, signal?: AbortSignal) => {
                await together('index');
                if (outcome === 'the search index fails') {
                    running.delete('index');
                    throw failure;
                }
                return survive('index', () => finalize(name, signal));
            });

            writeFile(root, 'src/file0.py', 'def renamed():\n    return 0\n');
            if (outcome === 'both succeed') {
                await context.reindexByChange(root);
                const current = context.getCurrentPublication(root);
                assert.ok(current);
                assert.notEqual(current.id, published.id);
                assert.equal(await context.getPublicationNavigationStatus(current), 'valid');
            } else {
                await assert.rejects(context.reindexByChange(root), (error) => error === failure);
                assert.deepEqual([...running], [], 'the sync failed with work still in flight');
                assert.deepEqual(context.getCurrentPublication(root), published);
                assert.deepEqual(await database.listCollections(), collections, 'the candidate index was dropped');
            }
        } finally {
            t.mock.restoreAll();
            await context.dispose();
            await database.close();
            fs.rmSync(tempRoot, { recursive: true, force: true });
        }
    });
}

test('publication navigation validation uses shard checksums without hydrating graph and rejects tampered shards/manifests', async () => {
    const crypto = await import('node:crypto');
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-nav-checksum-pub-'));
    const root = path.join(tempRoot, 'repo');
    writeFile(root, 'main.py', 'def helper():\n    return 1\n\ndef main():\n    return helper()\n');
    const navigationStore = new JsonNavigationStore();
    const fixture = createContext(path.join(tempRoot, 'vectors'), navigationStore);
    try {
        await fixture.context.indexCodebase(root);
        const publication = fixture.context.getCurrentPublication(root);
        assert.ok(publication);
        assert.ok(publication.publication.navigation?.relationshipManifestHash);

        const navAddress = fixture.context.getPublicationNavigationAddress(publication);
        assert.ok(navAddress);
        const registry = await navigationStore.getManifest({
            normalizedRootPath: publication.publication.canonicalRoot,
            publicationId: navAddress.publicationId,
            navigationRoot: navAddress.navigationRoot,
        });
        assert.equal(registry.status, 'ok');
        if (registry.status !== 'ok') return;

        // Cold validation succeeds without hydrating the relationship graph.
        assert.equal(await fixture.context.getPublicationNavigationStatus(publication), 'valid');
        assert.equal(
            navigationStore.hasResidentRelationships({
                normalizedRootPath: publication.publication.canonicalRoot,
                publicationId: navAddress.publicationId,
                navigationRoot: navAddress.navigationRoot,
                expectedSymbolRegistryManifestHash: registry.manifestHash,
            }),
            false,
        );

        // Legacy Publication with relationshipManifestHash stripped validates via fallback.
        const legacyRef = {
            ...publication,
            publication: {
                ...publication.publication,
                navigation: { relativeRoot: 'navigation' as const },
            },
        };
        const legacyStore = new JsonNavigationStore();
        const legacyFixture = createContext(path.join(tempRoot, 'vectors'), legacyStore);
        try {
            assert.equal(await legacyFixture.context.getPublicationNavigationStatus(legacyRef), 'valid');
            assert.equal(
                legacyStore.hasResidentRelationships({
                    normalizedRootPath: publication.publication.canonicalRoot,
                    publicationId: navAddress.publicationId,
                    navigationRoot: navAddress.navigationRoot,
                    expectedSymbolRegistryManifestHash: registry.manifestHash,
                }),
                true,
            );
        } finally {
            await legacyFixture.context.dispose();
            await legacyFixture.database.close();
        }

        // Same-size shard byte flip -> 'corrupt'.
        const shard = await contribution(navAddress.navigationRoot);
        const shardFile = shard.name;
        const originalShard = shard.bytes;
        const flippedShard = Buffer.from(originalShard);
        flippedShard[0] = flippedShard[0]! ^ 0x01;
        shard.overwrite(flippedShard);
        const flippedStore = new JsonNavigationStore();
        const flippedFixture = createContext(path.join(tempRoot, 'vectors'), flippedStore);
        try {
            assert.equal(await flippedFixture.context.getPublicationNavigationStatus(publication), 'corrupt');
        } finally {
            await flippedFixture.context.dispose();
            await flippedFixture.database.close();
        }

        // Tampered manifest with recomputed shard checksum -> 'corrupt' (fails publication binding).
        const manifestPath = path.join(navAddress.navigationRoot, 'relationships', 'manifest.json');
        const originalManifest = fs.readFileSync(manifestPath, 'utf8');
        const parsedManifest = JSON.parse(originalManifest) as {
            files: Array<{ shardPath: string; shardBytes?: number; shardSha256?: string }>;
        };
        const targetEntry = parsedManifest.files.find((entry) => entry.shardPath.endsWith(shardFile))!;
        targetEntry.shardBytes = flippedShard.length;
        targetEntry.shardSha256 = crypto.createHash('sha256').update(flippedShard).digest('hex');
        fs.writeFileSync(manifestPath, JSON.stringify(parsedManifest, null, 2));
        const tamperedStore = new JsonNavigationStore();
        const tamperedFixture = createContext(path.join(tempRoot, 'vectors'), tamperedStore);
        try {
            assert.equal(await tamperedFixture.context.getPublicationNavigationStatus(publication), 'corrupt');
        } finally {
            await tamperedFixture.context.dispose();
            await tamperedFixture.database.close();
        }

        // Restore original shard + manifest before testing on-disk publication.json round-trip.
        shard.overwrite(originalShard);
        fs.writeFileSync(manifestPath, originalManifest);
        // Legacy on-disk publication.json without relationshipManifestHash round-trips and validates via fallback.
        const descriptorPath = path.join(path.dirname(navAddress.navigationRoot), 'publication.json');
        const originalDescriptor = fs.readFileSync(descriptorPath, 'utf8');
        try {
            const parsedDescriptor = JSON.parse(originalDescriptor) as {
                navigation: { relativeRoot: 'navigation'; relationshipManifestHash?: string };
            };
            delete parsedDescriptor.navigation.relationshipManifestHash;
            fs.writeFileSync(descriptorPath, `${JSON.stringify(parsedDescriptor, null, 2)}\n`);

            const legacyDiskStore = new JsonNavigationStore();
            const legacyDiskFixture = createContext(path.join(tempRoot, 'vectors'), legacyDiskStore);
            try {
                const reloaded = legacyDiskFixture.context.getCurrentPublication(root);
                assert.ok(reloaded);
                assert.equal(reloaded.publication.navigation?.relationshipManifestHash, undefined);
                assert.equal(await legacyDiskFixture.context.getPublicationNavigationStatus(reloaded), 'valid');
                assert.equal(
                    legacyDiskStore.hasResidentRelationships({
                        normalizedRootPath: publication.publication.canonicalRoot,
                        publicationId: navAddress.publicationId,
                        navigationRoot: navAddress.navigationRoot,
                        expectedSymbolRegistryManifestHash: registry.manifestHash,
                    }),
                    true,
                );
            } finally {
                await legacyDiskFixture.context.dispose();
                await legacyDiskFixture.database.close();
            }

            // Malformed navigation.relationshipManifestHash on disk is rejected by parsePublication.
            for (const badHash of ['A'.repeat(64), 'not-hex', 123]) {
                const badDescriptor = JSON.parse(originalDescriptor) as {
                    navigation: { relativeRoot: 'navigation'; relationshipManifestHash?: unknown };
                };
                badDescriptor.navigation.relationshipManifestHash = badHash;
                fs.writeFileSync(descriptorPath, `${JSON.stringify(badDescriptor, null, 2)}\n`);
                const badFixture = createContext(path.join(tempRoot, 'vectors'), new JsonNavigationStore());
                try {
                    await assert.rejects(
                        badFixture.context.getCurrentPublicationForValidation(root),
                        /Invalid Publication descriptor/,
                    );
                } finally {
                    await badFixture.context.dispose();
                    await badFixture.database.close();
                }
            }
        } finally {
            fs.writeFileSync(descriptorPath, originalDescriptor);
        }
    } finally {
        await fixture.context.dispose();
        await fixture.database.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
