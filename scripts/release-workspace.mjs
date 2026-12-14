import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { RELEASE_ORDER, RELEASE_PACKAGES, releaseClosure, validatePackedDependencyGraph } from './release-graph.mjs';

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${label} at ${filePath}: ${error.message}`);
  }
}

export function packPackage(packageRoot, smokePackDir) {
  const before = new Set(fs.readdirSync(smokePackDir));
  execFileSync('pnpm', ['pack', '--pack-destination', smokePackDir], {
    cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const files = fs.readdirSync(smokePackDir).filter((file) => file.endsWith('.tgz') && !before.has(file));
  if (files.length !== 1) throw new Error(`Expected one packed tarball for ${packageRoot}`);
  return path.join(smokePackDir, files[0]);
}

/**
 * The single packing owner shared by local qualification and CI: packs every
 * graph package once into destDir and writes satori-tarballs.json binding
 * each tarball's name/version/file/SHA-256 to the expected commit.
 */
export function packReleaseCandidates({ cwd = process.cwd(), destDir, expectedCommit, packImpl = packPackage } = {}) {
  if (!destDir) throw new Error('packReleaseCandidates requires destDir');
  fs.mkdirSync(destDir, { recursive: true });
  const files = {};
  const sha256ByKey = {};
  for (const key of RELEASE_ORDER) {
    const pkg = RELEASE_PACKAGES[key];
    const tarballPath = packImpl(path.join(cwd, pkg.directory), destDir);
    const manifest = readJson(path.join(cwd, pkg.directory, 'package.json'), pkg.name);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tarballPath)).digest('hex');
    files[key] = { name: pkg.name, version: manifest.version, file: path.basename(tarballPath), sha256 };
    sha256ByKey[key] = sha256;
  }
  const manifest = { commit: expectedCommit, files };
  fs.writeFileSync(path.join(destDir, 'satori-tarballs.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir: destDir, files, sha256ByKey, manifest };
}

export function smokeTarballs(cwd, target, workDirectory, args = process.argv.slice(2)) {
  if (args[0] === '--') args = args.slice(1);
  const supplied = args[0] === '--tarball-dir' ? args[1] : args[0];
  if (args.length && (!supplied || supplied.startsWith('-'))) throw new Error('Expected --tarball-dir <directory>');
  const directory = supplied ? path.resolve(process.env.INIT_CWD ?? process.cwd(), supplied) : workDirectory;
  const graph = releaseClosure(target);
  const keys = graph.order;
  if (!supplied) {
    assertReleaseWorkspaceLinks(cwd);
    for (const key of keys) packPackage(path.join(cwd, RELEASE_PACKAGES[key].directory), directory);
  }
  /** @type {Record<string, string>} */
  const files = {};
  const manifests = {};
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith('.tgz'))) {
    const absolute = path.join(directory, file);
    const manifest = JSON.parse(execFileSync('tar', ['-xOzf', absolute, 'package/package.json'], { encoding: 'utf8' }));
    const key = keys.find((candidate) => RELEASE_PACKAGES[candidate].name === manifest.name);
    if (!key) continue;
    if (files[key]) throw new Error(`Duplicate smoke tarball for ${manifest.name}`);
    files[key] = absolute;
    manifests[key] = manifest;
  }
  const host = currentHost();
  const assets = [];
  const localVersions = {};
  for (const key of keys) {
    const meta = RELEASE_PACKAGES[key];
    const source = readJson(path.join(cwd, meta.directory, 'package.json'), meta.name);
    localVersions[key] = source.version;
    if (meta.kind === 'asset' && compatible(source, host)) assets.push(files[key]);
  }
  validatePackedDependencyGraph({ localVersions, packedManifests: manifests }, graph);
  return { files, assets };
}

function dependencyPath(packageRoot, dependencyName) {
  return path.join(packageRoot, 'node_modules', ...dependencyName.split('/'));
}

function currentHost() {
  const libc = process.platform === 'linux'
    ? (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl')
    : undefined;
  return { os: process.platform, cpu: process.arch, libc };
}

function compatible(manifest, host) {
  return ['os', 'cpu', 'libc'].every((field) => {
    const rules = manifest[field];
    if (!rules) return true;
    const values = Array.isArray(rules) ? rules : [rules];
    return !values.includes(`!${host[field]}`)
      && (values.every((value) => value.startsWith('!')) || values.includes(host[field]) || values.includes('any'));
  });
}

export function assertReleaseWorkspaceLinks(cwd = process.cwd(), host = currentHost()) {
  const packages = Object.values(RELEASE_PACKAGES).map((meta) => {
    const root = path.join(cwd, meta.directory);
    return {
      meta,
      root,
      manifest: readJson(path.join(root, 'package.json'), `${meta.name} manifest`),
    };
  });
  const packageByName = new Map(packages.map((entry) => [entry.meta.name, entry]));
  const checkedEdges = [];

  const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  for (const source of packages) {
    const seenDependencies = new Set();
    for (const section of dependencySections) {
      for (const [dependencyName, specifier] of Object.entries(source.manifest[section] ?? {})) {
        if (typeof specifier !== 'string' || !specifier.startsWith('workspace:')) continue;
        const target = packageByName.get(dependencyName);
        if (!target || seenDependencies.has(dependencyName)) continue;
        if (section === 'optionalDependencies' && !compatible(target.manifest, host)) continue;
        seenDependencies.add(dependencyName);

        const expectedRoot = fs.realpathSync(target.root);
        const linkedPath = dependencyPath(source.root, dependencyName);
        let actualRoot;
        try {
          actualRoot = fs.realpathSync(linkedPath);
        } catch {
          throw new Error(
            `Release workspace dependency ${source.meta.name} -> ${dependencyName} is not linked. `
            + 'Run "pnpm install --frozen-lockfile --ignore-scripts" from the repository root before packing.',
          );
        }

        const linkedManifest = readJson(
          path.join(actualRoot, 'package.json'),
          `linked ${dependencyName} manifest`,
        );
        if (actualRoot !== expectedRoot || linkedManifest.version !== target.manifest.version) {
          throw new Error(
            `Release workspace dependency ${source.meta.name} -> ${dependencyName} is stale: `
            + `expected ${expectedRoot}@${target.manifest.version}, `
            + `resolved ${actualRoot}@${JSON.stringify(linkedManifest.version)}. `
            + 'Run "pnpm install --frozen-lockfile --ignore-scripts" from the repository root before packing.',
          );
        }

        checkedEdges.push(Object.freeze({
          from: source.meta.name,
          to: dependencyName,
          version: target.manifest.version,
        }));
      }
    }
  }

  return Object.freeze({ checkedEdges: Object.freeze(checkedEdges) });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const result = assertReleaseWorkspaceLinks(path.resolve(process.cwd()));
    console.log(
      `[release:workspace] Verified ${result.checkedEdges.length} internal workspace dependency link(s).`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
