import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  RELEASE_ORDER,
  RELEASE_PACKAGES,
  readLocalReleaseGraph,
  validatePackedDependencyGraph,
  buildReleaseGraphReport,
} from './release-graph.mjs';
import {
  packLocalPackage,
  fetchPublishedPackage,
  extractPackageTarball,
  loadPackedPackageSnapshot,
} from './release-package-snapshots.mjs';
import { assertReleaseWorkspaceLinks } from './release-workspace.mjs';
import {
  createReleaseRegistryClient,
  registryMaxStableVersion,
} from './release-registry.mjs';

const CHANGED_ENTRY_LIMIT = 20;

function localVersionsFromGraph(graph) {
  return Object.freeze(
    Object.fromEntries(RELEASE_ORDER.map((key) => [key, graph.packages[key].versionString]))
  );
}

function statusAction(status) {
  if (status === 'unpublished') {
    return 'publish';
  }
  if (status === 'published-identical') {
    return 'skip';
  }
  return 'block';
}

export function printReleaseGraphReport(report, output) {
  output('Satori release graph');
  output('');
  const nameWidth = Math.max(...RELEASE_ORDER.map((key) => RELEASE_PACKAGES[key].name.length));
  const localWidth = Math.max(...RELEASE_ORDER.map((key) => report.packages[key].localVersion.length));
  output(
    `${'Package'.padEnd(nameWidth)}  ${'Local'.padEnd(localWidth)}  Registry state     Action`
  );
  for (const key of RELEASE_ORDER) {
    const pkg = report.packages[key];
    output(
      `${pkg.name.padEnd(nameWidth)}  ${pkg.localVersion.padEnd(localWidth)}  ${pkg.status.padEnd(18)}  ${statusAction(pkg.status)}`
    );
  }
  output('');
  output('Packed release graph');
  for (const edge of report.graphEdges) {
    const relation = edge.kind === 'managed-runtime' ? 'managed runtime' : 'dependency';
    output(`${RELEASE_PACKAGES[edge.from].name} ${relation} -> ${RELEASE_PACKAGES[edge.to].name}@${edge.version}`);
  }
  output('');

  for (const key of report.invalidPackages) {
    const pkg = report.packages[key];
    if (pkg.status === 'non-monotonic-version') {
      output(
        `${pkg.name} ${pkg.localVersion} is unpublished but is not newer than registry maximum ${pkg.registryMaxStable}. Bump from the registry maximum before publishing.`,
      );
      output('');
      continue;
    }
    if (pkg.status === 'superseded-version') {
      output(
        `${pkg.name} ${pkg.localVersion} is published-identical but older than registry maximum ${pkg.registryMaxStable}. Release from the current package version.`,
      );
      output('');
      continue;
    }
    output(
      `${pkg.name} ${pkg.localVersion} is already published, but its locally packed artifact differs. Bump ${RELEASE_PACKAGES[key].name} before publishing this graph.`
    );
    output('');
    output('Changed packed entries:');
    for (const entry of pkg.changedEntries.slice(0, CHANGED_ENTRY_LIMIT)) {
      output(`- ${entry.path} (${entry.change})`);
    }
    const remaining = pkg.changedEntries.length - CHANGED_ENTRY_LIMIT;
    if (remaining > 0) {
      output(`(and ${remaining} more)`);
    }
    output('');
  }

  if (report.valid) {
    output('Release graph valid.');
  } else {
    output('Release graph invalid.');
  }
}

export async function checkReleaseGraph(options = {}) {
  const cwd = options.cwd || process.cwd();
  const output = options.output || ((line) => console.log(line));
  const tempRoot = options.tempRoot || os.tmpdir();
  const packLocalImpl = options.packLocalImpl
    || ((input) => packLocalPackage({ ...input, execFileSyncImpl: options.execFileSyncImpl || execFileSync }));
  const fetchPublishedImpl = options.fetchPublishedImpl
    || ((input) => fetchPublishedPackage({ ...input, execFileSyncImpl: options.execFileSyncImpl || execFileSync }));
  const registryClient = options.registryClient || createReleaseRegistryClient({
    cwd,
    execFileSyncImpl: options.execFileSyncImpl || execFileSync,
  });
  const listPublishedStableVersionsImpl = options.listPublishedStableVersionsImpl
    || ((packageName) => registryClient.listStableVersions(packageName));

  const graph = readLocalReleaseGraph(cwd);
  if (!options.packLocalImpl && !options.existingTarballs) {
    assertReleaseWorkspaceLinks(cwd);
  }
  const localVersions = localVersionsFromGraph(graph);

  const tempDirectory = fs.mkdtempSync(path.join(tempRoot, 'satori-release-check-'));
  let kept = false;
  try {
    const packed = {};
    const tarballSha256 = {};
    const existing = options.existingTarballs ?? null;
    if (existing) {
      // Reuse the candidate's already-packed tarballs (same bytes that
      // passed the packed smokes): validate manifest names/versions/pins
      // by filename and SHA-256, then copy into publisher-owned storage.
      if (existing.manifest?.commit && options.expectedCommit
        && existing.manifest.commit !== options.expectedCommit) {
        throw new Error(
          `Release tarball manifest commit ${existing.manifest.commit} does not match verified commit ${options.expectedCommit}`,
        );
      }
      for (const key of RELEASE_ORDER) {
        const packageName = RELEASE_PACKAGES[key].name;
        const version = localVersions[key];
        const expectedFile = `${packageName.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
        const entry = existing.manifest?.files?.[key];
        if (existing.manifest && !entry) {
          throw new Error(`Release tarball manifest has no entry for ${packageName}@${version}`);
        }
        if (entry && (entry.name !== packageName || entry.version !== version || entry.file !== expectedFile)) {
          throw new Error(`Release tarball manifest entry for ${key} does not match ${packageName}@${version} (${expectedFile})`);
        }
        const sourcePath = path.join(existing.dir, expectedFile);
        if (!fs.existsSync(sourcePath)) {
          throw new Error(`Release tarball ${expectedFile} is missing from ${existing.dir}`);
        }
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
        const expectedSha256 = entry?.sha256 ?? existing.sha256ByKey?.[key];
        if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
          throw new Error(
            `Release tarball ${expectedFile} has no valid SHA-256 digest in the candidate manifest; refusing to trust supplied bytes`,
          );
        }
        if (sha256 !== expectedSha256.toLowerCase()) {
          throw new Error(`Tarball SHA-256 mismatch for ${packageName}@${version}: expected ${expectedSha256}, received ${sha256}`);
        }
        const copiedPath = path.join(tempDirectory, expectedFile);
        fs.copyFileSync(sourcePath, copiedPath);
        const copiedSha256 = crypto.createHash('sha256').update(fs.readFileSync(copiedPath)).digest('hex');
        if (copiedSha256 !== sha256) {
          throw new Error(`Tarball SHA-256 changed while copying ${packageName}@${version} into publisher storage`);
        }
        const extractDir = path.join(tempDirectory, `${key}-existing`);
        fs.mkdirSync(extractDir, { recursive: true });
        const packageRoot = extractPackageTarball({
          tarballPath: copiedPath,
          destinationDirectory: extractDir,
          execFileSyncImpl: options.execFileSyncImpl || execFileSync,
        });
        const { manifest, snapshot } = loadPackedPackageSnapshot({ rootDirectory: packageRoot });
        packed[key] = { manifest, snapshot, tarballPath: copiedPath };
        tarballSha256[key] = sha256;
      }
    } else {
      for (const key of RELEASE_ORDER) {
        const workDirectory = path.join(tempDirectory, key);
        packed[key] = packLocalImpl({
          packageName: RELEASE_PACKAGES[key].name,
          cwd,
          workDirectory,
        });
        tarballSha256[key] = typeof packed[key].tarballPath === 'string' && fs.existsSync(packed[key].tarballPath)
          ? crypto.createHash('sha256').update(fs.readFileSync(packed[key].tarballPath)).digest('hex')
          : null;
      }
    }
    const packedManifests = Object.fromEntries(RELEASE_ORDER.map((key) => [key, packed[key].manifest]));
    const graphValidation = validatePackedDependencyGraph({ localVersions, packedManifests });

    const packages = {};
    for (const key of RELEASE_ORDER) {
      const acquired = fetchPublishedImpl({
        cwd,
        local: packed[key],
        packageName: RELEASE_PACKAGES[key].name,
        version: localVersions[key],
        workDirectory: path.join(tempDirectory, `${key}-published`),
      });
      const published = acquired && acquired.status === 'published'
        ? {
          version: acquired.version,
          integrity: acquired.integrity ?? null,
          packedSnapshot: acquired.snapshot,
          packedManifest: acquired.manifest,
        }
        : null;
      const publishedStableVersions = listPublishedStableVersionsImpl(RELEASE_PACKAGES[key].name);
      packages[key] = {
        key,
        name: RELEASE_PACKAGES[key].name,
        localVersion: localVersions[key],
        localPackedSnapshot: packed[key].snapshot,
        published,
        registryMaxStable: registryMaxStableVersion(publishedStableVersions),
      };
    }

    const report = buildReleaseGraphReport({ packages });
    const fullReport = Object.freeze({
      ...report,
      // Bind later promotion observations to the exact registry integrity
      // qualification verified here (local tarball compression may differ).
      packages: Object.freeze(Object.fromEntries(RELEASE_ORDER.map((key) => [key, Object.freeze({
        ...report.packages[key],
        registryIntegrity: packages[key].published?.integrity ?? null,
      })]))),
      graphEdges: graphValidation.edges,
      ...(options.keepTempDirectory === true
        ? {
            tarballs: Object.freeze(Object.fromEntries(RELEASE_ORDER.map((key) => [key, packed[key].tarballPath]))),
            tarballSha256: Object.freeze({ ...tarballSha256 }),
            tempDirectory,
          }
        : {}),
    });
    printReleaseGraphReport(fullReport, output);
    // Release preparation reads an invalid report to learn which packages changed.
    if (!fullReport.valid && options.requireValid !== false) {
      throw new Error('Release graph invalid.');
    }
    kept = options.keepTempDirectory === true;
    return fullReport;
  } finally {
    if (!kept || !options.keepTempDirectory) {
      fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.length > 2) {
    console.error('Usage: node scripts/check-release-graph.mjs');
    process.exit(2);
  }
  try {
    await checkReleaseGraph();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
