import fs from 'node:fs';
import os from 'node:os';
import process from 'node:process';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { compareStableVersions, releaseClosure, RELEASE_EDGES, RELEASE_ORDER, RELEASE_PACKAGES, readLocalReleaseGraph } from './release-graph.mjs';
import { createNpmChildEnvironment, REGISTRY_PROBE_STDIO } from './npm-child-process.mjs';
import { qualifyReleaseCandidate } from './qualify-release-candidate.mjs';
import { checkReleaseGraph } from './check-release-graph.mjs';
import {
  publishedPinMismatch,
  PRODUCTION_NPM_REGISTRY,
  PRODUCTION_NPM_TAG,
  assertNpmCliSupportsDistTagPromotion,
  classifyRegistryError,
  createProductionReleaseRegistryHttpClient,
  createReleaseRegistryClient,
  verifyPublishedIdenticalLatest,
  verifyReleaseRegistry,
} from './release-registry.mjs';
import {
  ReleaseRegistryHttpError,
  classifyReleaseRegistryHttpError,
  pinMismatchFromSnapshot,
} from './release-registry-http.mjs';

const REGISTRY_POLL_INTERVAL_MS = 5000;
const REGISTRY_PROPAGATION_TIMEOUT_MS = 15 * 60 * 1000;
// The legacy attempt-count loop allowed wall time of roughly
// attempts x (probe + interval), well beyond the nominal 15 minutes, and a
// supplied Actions run needed 15m27s for Core visibility alone. The HTTP
// path enforces a monotonic deadline instead of an attempt count, so its
// budget preserves at least that practical allowance (25m < the 45m
// workflow timeout, which remains the outer guard) rather than silently
// shrinking the working window to the nominal 15 minutes.
const REGISTRY_HTTP_PROPAGATION_DEADLINE_MS = 25 * 60 * 1000;
const REGISTRY_POLL_ATTEMPTS = Math.floor(REGISTRY_PROPAGATION_TIMEOUT_MS / REGISTRY_POLL_INTERVAL_MS) + 1;
const REGISTRY_PROGRESS_INTERVAL_ATTEMPTS = Math.floor(30_000 / REGISTRY_POLL_INTERVAL_MS);
export const CANONICAL_RELEASE_REPOSITORY = 'https://github.com/ham-zax/satori.git';
export const CANONICAL_RELEASE_REF = 'refs/remotes/satori-release/master';
export const CANONICAL_MASTER_FETCH_ARGS = Object.freeze([
  'fetch',
  '--no-tags',
  CANONICAL_RELEASE_REPOSITORY,
  `+refs/heads/master:${CANONICAL_RELEASE_REF}`,
]);

const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isPathWithin(rootPath, candidatePath) {
  try {
    const relative = path.relative(fs.realpathSync(rootPath), fs.realpathSync(candidatePath));
    return relative.length > 0
      && relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/**
 * `--tarball-dir` exists only for the Release workflow's publish job. A
 * user-writable manifest alone is never sufficient evidence to skip
 * qualification: the fan-out context (exact workflow, event, ref, publish
 * job, verified SHA) plus a pack-job digest supplied independently through
 * job outputs must all match before the manifest is trusted.
 */
function resolveTrustedFanoutContext(options, head) {
  const ctx = options.trustedFanoutContext ?? {
    githubActions: process.env.GITHUB_ACTIONS === 'true',
    workflow: process.env.GITHUB_WORKFLOW,
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    job: process.env.GITHUB_JOB,
    expectedSha: process.env.GITHUB_SHA,
    packJobDigest: process.env.SATORI_TRUSTED_FANOUT_DIGEST,
  };
  const fail = (reason) => {
    throw new Error(
      `Refusing --tarball-dir candidate publishing without trusted fan-out evidence: ${reason}. `
      + 'Run local qualification with pnpm run release:all (no --tarball-dir) instead.',
    );
  };
  if (ctx.githubActions !== true) fail('not running in GitHub Actions');
  if (ctx.workflow !== 'Release') fail(`unexpected workflow ${JSON.stringify(ctx.workflow)}`);
  const eventOk = (ctx.eventName === 'workflow_dispatch' && ctx.ref === 'refs/heads/master')
    || (ctx.eventName === 'push' && typeof ctx.ref === 'string' && ctx.ref.startsWith('refs/tags/'));
  if (!eventOk) fail(`unexpected event/ref ${JSON.stringify(ctx.eventName)} ${JSON.stringify(ctx.ref)}`);
  if (ctx.job !== 'publish') fail(`unexpected job ${JSON.stringify(ctx.job)}`);
  if (ctx.expectedSha !== head) {
    fail(`fan-out expected SHA ${JSON.stringify(ctx.expectedSha)} does not match verified HEAD ${head}`);
  }
  if (typeof ctx.packJobDigest !== 'string' || ctx.packJobDigest === '') {
    fail('missing pack job digest');
  }
  return ctx;
}

function validateTarballSha256(report, keys) {
  if (!report?.tarballSha256) return;
  for (const key of keys) {
    const expected = report.tarballSha256[key];
    const packageName = RELEASE_PACKAGES[key].name;
    const version = report.packages[key].localVersion;
    if (typeof expected !== 'string' || expected === '') {
      throw new Error(`Tarball SHA-256 for ${packageName}@${version} was not recorded by qualification; refusing to publish`);
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(report.tarballs[key])).digest('hex');
    if (actual !== expected.toLowerCase()) {
      throw new Error(`Tarball SHA-256 mismatch for ${packageName}@${version}: expected ${expected}, received ${actual}`);
    }
  }
}

function formatEntries(entries) {
  return entries.map((entry) => `${entry.name}@${entry.version}`).join(', ') || 'none';
}

export function ensureNpmAuthenticated(options = {}) {
  const cwd = options.cwd || process.cwd();
  const log = options.log || ((line) => console.log(line));
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const env = createNpmChildEnvironment(options.env ?? process.env);
  // npm exchanges the GitHub identity for a package-specific token during
  // publish. There is no logged-in user for npm whoami to verify beforehand.
  if (env.GITHUB_ACTIONS === 'true' && (env.GITHUB_REF_TYPE === 'tag' || env.GITHUB_EVENT_NAME === 'workflow_dispatch')) {
    if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
      throw new Error('GitHub releases require id-token: write for npm trusted publishing.');
    }
    log('Using GitHub Actions OIDC for npm trusted publishing.');
    return;
  }

  const whoami = () => execFileSyncImpl(
    'npm',
    ['whoami', '--registry', PRODUCTION_NPM_REGISTRY],
    { cwd, env, stdio: REGISTRY_PROBE_STDIO, encoding: 'utf8' },
  );

  try {
    return String(whoami()).trim();
  } catch (error) {
    if (classifyRegistryError(error) !== 'auth') {
      throw new Error(
        `Cannot verify npm authentication against ${PRODUCTION_NPM_REGISTRY}: ${errorMessage(error)}`,
      );
    }
  }

  log(`npm is not authenticated to ${PRODUCTION_NPM_REGISTRY}. Opening npm web login...`);
  try {
    execFileSyncImpl(
      'npm',
      ['login', '--auth-type=web', '--registry', PRODUCTION_NPM_REGISTRY],
      { cwd, env, stdio: 'inherit' },
    );
  } catch (error) {
    throw new Error(`npm web login did not complete successfully: ${errorMessage(error)}`);
  }

  try {
    const username = String(whoami()).trim();
    log(username ? `Authenticated to npm as ${username}.` : 'npm authentication verified.');
    return username;
  } catch (error) {
    throw new Error(
      `npm web login completed, but authentication could not be verified against ${PRODUCTION_NPM_REGISTRY}: ${errorMessage(error)}`,
    );
  }
}

export function assertSourceAuthority(options) {
  const branch = String(options.branchImpl()).trim();
  if (branch !== 'master') {
    throw new Error(`Refusing to publish from branch ${JSON.stringify(branch)}; expected master`);
  }

  options.fetchCanonicalMasterImpl();
  const head = String(options.headImpl()).trim();
  const canonicalMaster = String(options.canonicalMasterImpl()).trim();
  if (options.allowUnpushedHead === true) {
    if (!options.canonicalMasterIsAncestorImpl()) {
      throw new Error(
        `Refusing emergency publication because canonical release master ${canonicalMaster} is not an ancestor of HEAD ${head}. Rebase the local release onto canonical master first.`,
      );
    }
  } else if (head !== canonicalMaster) {
    throw new Error(
      `Refusing to publish because HEAD ${head} does not equal canonical release master ${canonicalMaster} (${CANONICAL_RELEASE_REF}). Push canonical master first or use --allow-unpushed-head only for a locally-ahead emergency release.`,
    );
  }
}

function validateReleaseReport(report) {
  if (!report || typeof report !== 'object' || !report.packages || typeof report.packages !== 'object') {
    throw new Error('Malformed release graph report: packages are missing.');
  }
  if (report.valid !== true) {
    throw new Error('Malformed release graph report: valid must be exactly true.');
  }
  const keys = Object.keys(report.packages).sort();
  const expectedKeys = [...RELEASE_ORDER].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error(`Malformed release graph report: expected packages ${expectedKeys.join(', ')}; received ${keys.join(', ')}.`);
  }
  for (const key of RELEASE_ORDER) {
    const pkg = report.packages[key];
    if (
      !pkg
      || typeof pkg !== 'object'
      || pkg.key !== key
      || pkg.name !== RELEASE_PACKAGES[key].name
      || typeof pkg.localVersion !== 'string'
      || !STABLE_VERSION_PATTERN.test(pkg.localVersion)
      || (pkg.status !== 'unpublished' && pkg.status !== 'published-identical')
    ) {
      throw new Error(`Malformed release graph report: package ${key} must carry its key, name, an exact version and a known status.`);
    }
  }
}

function validateRetainedStorage(report, publisherTempRoot) {
  if (
    typeof report?.tempDirectory !== 'string'
    || !isPathWithin(publisherTempRoot, report.tempDirectory)
  ) {
    throw new Error('Malformed release graph report: retained verification directory is outside the publisher-owned root.');
  }
  for (const key of RELEASE_ORDER) {
    const tarballPath = report.tarballs?.[key];
    if (
      typeof tarballPath !== 'string'
      || !isPathWithin(publisherTempRoot, tarballPath)
      || !isPathWithin(report.tempDirectory, tarballPath)
    ) {
      throw new Error(`Verified tarball for ${key} is outside the retained verification directory.`);
    }
  }
}

function validateVerifiedTarballs(report, toPublish) {
  if (!report || typeof report.tempDirectory !== 'string' || !report.tarballs || typeof report.tarballs !== 'object') {
    throw new Error('Malformed release graph report: retained verified tarballs are missing.');
  }
  for (const key of toPublish) {
    const tarballPath = report.tarballs[key];
    const packageName = RELEASE_PACKAGES[key].name;
    const version = report.packages[key].localVersion;
    if (typeof tarballPath !== 'string' || !path.isAbsolute(tarballPath)) {
      throw new Error(`Verified tarball for ${packageName}@${version} is missing or not absolute.`);
    }
    let stat;
    try {
      stat = fs.lstatSync(tarballPath);
    } catch {
      throw new Error(`Verified tarball for ${packageName}@${version} does not exist: ${tarballPath}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Verified tarball for ${packageName}@${version} must not be a symbolic link.`);
    }
    if (!stat.isFile() || !isPathWithin(report.tempDirectory, tarballPath)) {
      throw new Error(`Verified tarball for ${packageName}@${version} is outside the retained verification directory.`);
    }
    const expectedName = `${packageName.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
    if (path.basename(fs.realpathSync(tarballPath)) !== expectedName) {
      throw new Error(`Verified tarball for ${packageName}@${version} has an unexpected filename.`);
    }
  }
}

export async function publishReleaseGraph(options = {}) {
  if (options.packageKey !== undefined && !RELEASE_ORDER.includes(options.packageKey)) {
    throw new Error(`Unknown release package ${JSON.stringify(options.packageKey)}; expected ${RELEASE_ORDER.join(', ')}.`);
  }
  const packageKeys = options.packageKey === undefined ? RELEASE_ORDER : [options.packageKey];
  const cwd = options.cwd || process.cwd();
  const log = options.log || ((line) => console.log(line));
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const gitStatusImpl = options.gitStatusImpl
    || (() => execFileSyncImpl('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }));
  const branchImpl = options.branchImpl
    || (() => execFileSyncImpl('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).trim());
  const fetchCanonicalMasterImpl = options.fetchCanonicalMasterImpl
    || (() => execFileSyncImpl('git', [...CANONICAL_MASTER_FETCH_ARGS], { cwd, stdio: 'inherit' }));
  const headImpl = options.headImpl
    || (() => execFileSyncImpl('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim());
  const canonicalMasterImpl = options.canonicalMasterImpl
    || (() => execFileSyncImpl('git', ['rev-parse', CANONICAL_RELEASE_REF], { cwd, encoding: 'utf8' }).trim());
  const canonicalMasterIsAncestorImpl = options.canonicalMasterIsAncestorImpl
    || (() => {
      try {
        execFileSyncImpl(
          'git',
          ['merge-base', '--is-ancestor', CANONICAL_RELEASE_REF, 'HEAD'],
          { cwd, stdio: 'ignore' },
        );
        return true;
      } catch (error) {
        if (error && typeof error === 'object' && error.status === 1) {
          return false;
        }
        throw error;
      }
    });
  // Existing-candidate mode (CI fan-out): the tarballs were packed and
  // smoked by unprivileged jobs for one exact commit. The manifest binds
  // them to that commit and to SHA-256 digests; qualification here is only
  // packed-graph verification against the registry over copies in
  // publisher-owned storage — never a restored qualified.json shortcut.
  const existingTarballsDir = options.existingTarballsDir
    ? path.resolve(options.existingTarballsDir)
    : null;
  const qualifyImpl = existingTarballsDir
    ? async (tempRoot) => {
      const manifestPath = path.join(existingTarballsDir, 'satori-tarballs.json');
      const head = String(headImpl()).trim();
      const fanout = resolveTrustedFanoutContext(options, head);
      let manifestBytes;
      try {
        manifestBytes = fs.readFileSync(manifestPath);
      } catch {
        throw new Error(`Cannot read release tarball manifest at ${manifestPath}`);
      }
      const manifestDigest = crypto.createHash('sha256').update(manifestBytes).digest('hex');
      if (manifestDigest !== fanout.packJobDigest.toLowerCase()) {
        throw new Error(
          `Release tarball manifest SHA-256 ${manifestDigest} does not match the pack job output digest `
          + `${fanout.packJobDigest}; refusing to publish`,
        );
      }
      let manifest;
      try {
        manifest = JSON.parse(manifestBytes.toString('utf8'));
      } catch {
        throw new Error(`Release tarball manifest at ${manifestPath} is not valid JSON`);
      }
      if (!manifest || typeof manifest !== 'object' || manifest.commit !== head) {
        throw new Error(
          `Release tarball manifest commit ${JSON.stringify(manifest?.commit)} does not match verified HEAD ${head}; refusing to publish`,
        );
      }
      return checkReleaseGraph({
        cwd,
        tempRoot,
        keepTempDirectory: true,
        execFileSyncImpl,
        registryClient,
        existingTarballs: { dir: existingTarballsDir, manifest },
        expectedCommit: head,
      });
    }
    : options.qualifyImpl
      || ((tempRoot) => qualifyReleaseCandidate({
        cwd,
        tempRoot,
        keepTempDirectory: true,
        execFileSyncImpl,
        gitStatusImpl,
      }));
  const npmProbeBudget = { deadlineAt: null };
  const registryClient = options.registryClient || createReleaseRegistryClient({
    cwd,
    execFileSyncImpl,
    timeoutMs: options.npmProbeTimeoutMs ?? (() => {
      if (npmProbeBudget.deadlineAt === null) return 30_000;
      const remaining = npmProbeBudget.deadlineAt - nowImpl();
      return remaining > 0 ? Math.min(30_000, remaining) : 1;
    }),
  });
  const nowImpl = options.nowImpl || (() => performance.now());
  // Explicit opt-in only: direct-to-latest publishing remains the default
  // wherever the separate dist-tag trusted-publishing permission is absent.
  const promoteDistTags = options.promoteDistTags
    ?? (process.env.SATORI_RELEASE_PROMOTE_DIST_TAGS === '1');
  // Direct-HTTP verification is the production default. Any injected
  // registry/publish seam (tests) keeps the sync npm-view path untouched;
  // an explicit httpClient always wins, and httpClient:null disables it.
  const hasRegistrySeams = Boolean(
    options.publishImpl || options.viewVersionImpl || options.viewDependenciesImpl
    || options.viewManagedRuntimeImpl || options.registryClient || options.execFileSyncImpl,
  );
  const httpClient = options.httpClient !== undefined
    ? options.httpClient
    : (hasRegistrySeams ? null : createProductionReleaseRegistryHttpClient({
      cwd, execFileSyncImpl, registryClient, nowImpl,
    }));
  const authenticateImpl = options.authenticateImpl
    || (options.publishImpl
      ? null
      : () => ensureNpmAuthenticated({ cwd, log, execFileSyncImpl }));
  const publishImpl = options.publishImpl
    || ((packageName, version, tarballPath) => {
      if (typeof tarballPath !== 'string') {
        throw new Error(`No verified tarball for ${packageName}@${version}; publish is refused`);
      }
      return execFileSyncImpl(
        'npm',
        [
          'publish',
          tarballPath,
          '--registry',
          PRODUCTION_NPM_REGISTRY,
          '--tag',
          PRODUCTION_NPM_TAG,
          '--access',
          'public',
        ],
        { cwd, env: createNpmChildEnvironment(process.env), stdio: 'inherit' }
      );
    });
  const publishAsyncImpl = options.publishAsyncImpl
    || (options.publishImpl
      ? null
      : (packageName, version, tarballPath, tag) => new Promise((resolve, reject) => {
        if (typeof tarballPath !== 'string') {
          reject(new Error(`No verified tarball for ${packageName}@${version}; publish is refused`));
          return;
        }
        const child = spawn(
          'npm',
          ['publish', tarballPath, '--registry', PRODUCTION_NPM_REGISTRY, '--tag', tag, '--access', 'public'],
          { cwd, env: createNpmChildEnvironment(process.env), stdio: 'inherit' },
        );
        child.on('error', reject);
        child.on('close', (code) => (code === 0
          ? resolve()
          : reject(new Error(`npm publish ${packageName}@${version} failed with code ${code}`))));
      }));
  const viewVersionImpl = options.viewVersionImpl
    || ((packageName, version) => registryClient.viewVersion(packageName, version));
  const viewDependenciesImpl = options.viewDependenciesImpl
    || ((...args) => registryClient.viewDependencies(...args));
  const viewManagedRuntimeImpl = options.viewManagedRuntimeImpl
    || ((packageName, version) => registryClient.viewManagedRuntime(packageName, version));
  const sleepImpl = options.sleepImpl || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const verifyReleaseImpl = options.verifyReleaseImpl
    || (async (localVersions) => {
      if (!httpClient) {
        return verifyReleaseRegistry({
          localVersions,
          packageKeys,
          registryClient,
          attempts: REGISTRY_POLL_ATTEMPTS,
          sleepImpl,
          retryDelayMs: REGISTRY_POLL_INTERVAL_MS,
        });
      }
      npmProbeBudget.deadlineAt = nowImpl() + REGISTRY_HTTP_PROPAGATION_DEADLINE_MS;
      try {
        return await verifyReleaseRegistry({
          localVersions,
          packageKeys,
          registryClient,
          httpClient,
          deadlineMs: REGISTRY_HTTP_PROPAGATION_DEADLINE_MS,
          sleepImpl,
          nowImpl,
          retryDelayMs: REGISTRY_POLL_INTERVAL_MS,
        });
      } finally {
        npmProbeBudget.deadlineAt = null;
      }
    });
  const verifySkippedLatestImpl = options.verifySkippedLatestImpl
    || ((packageKeys, localVersions) => verifyPublishedIdenticalLatest({
      packageKeys,
      localVersions,
      registryClient,
    }));

  const status = String(gitStatusImpl()).trim();
  if (status !== '') {
    throw new Error(`Working tree is not clean; refusing to publish:\n${status}`);
  }
  const sourceAuthorityOptions = {
    allowUnpushedHead: options.allowUnpushedHead === true,
    branchImpl,
    fetchCanonicalMasterImpl,
    headImpl,
    canonicalMasterImpl,
    canonicalMasterIsAncestorImpl,
  };
  assertSourceAuthority(sourceAuthorityOptions);

  if (promoteDistTags) {
    assertNpmCliSupportsDistTagPromotion({ execFileSyncImpl, env: process.env });
    if (!(options.distTagPermissionConfirmed === true
      || process.env.SATORI_RELEASE_DIST_TAG_PERMISSION_CONFIRMED === '1')) {
      throw new Error(
        'Dist-tag promotion requires the separate npm trusted-publishing dist-tag permission '
        + '("Allow npm dist-tag") on every package; enable it on npmjs.com, then re-run with '
        + '--dist-tag-permission-confirmed or SATORI_RELEASE_DIST_TAG_PERMISSION_CONFIRMED=1',
      );
    }
    if (!httpClient) {
      throw new Error('Dist-tag promotion requires the direct HTTP registry client (or an injected httpClient) for reconciliation');
    }
  }

  // npm never accepts a version twice, so when every local version is already
  // on the registry there is nothing to qualify or publish; only verify.
  // Promotion mode never takes this shortcut: reconciliation must establish
  // exact/tag state from registry evidence after qualification.
  const alreadyPublishedImpl = promoteDistTags || existingTarballsDir
    ? null
    : options.alreadyPublishedImpl
    || (options.qualifyImpl
      ? null
      : () => {
        const graph = readLocalReleaseGraph(cwd);
        const localVersions = Object.fromEntries(
          RELEASE_ORDER.map((key) => [key, graph.packages[key].versionString]),
        );
        const published = packageKeys.every((key) => {
          try {
            return viewVersionImpl(RELEASE_PACKAGES[key].name, localVersions[key]) === localVersions[key];
          } catch {
            return false;
          }
        });
        return published ? Object.freeze(localVersions) : null;
      });
  const publishedVersions = alreadyPublishedImpl?.();
  if (publishedVersions) {
    verifyPrerequisites(publishedVersions);
    log('All local versions are already published; skipping qualification and verifying the registry.');
    await verifyFinal(publishedVersions, [], [], packageKeys);
    log('Release graph verified.');
    return {
      published: Object.freeze([]),
      skipped: Object.freeze([...packageKeys]),
      publishCommandSucceeded: Object.freeze([]),
      registryVerified: Object.freeze([]),
    };
  }

  authenticateImpl?.();
  let report = null;
  const publisherTempRoot = fs.mkdtempSync(path.join(options.tempRoot || os.tmpdir(), 'satori-publish-'));
  try {
    report = await qualifyImpl(publisherTempRoot);
    assertSourceAuthority(sourceAuthorityOptions);
    if (!report || !report.valid) {
      throw new Error('Release graph is invalid; refusing to publish.');
    }
    validateReleaseReport(report);
    const localVersions = Object.freeze(
      Object.fromEntries(RELEASE_ORDER.map((key) => [key, report.packages[key].localVersion]))
    );
    const toPublish = packageKeys.filter((key) => report.packages[key].status === 'unpublished');
    const toSkip = packageKeys.filter((key) => report.packages[key].status === 'published-identical');
    verifyPrerequisites(localVersions);

    if (promoteDistTags) {
      validateRetainedStorage(report, publisherTempRoot);
      if (!options.publishImpl && !options.publishAsyncImpl) {
        validateVerifiedTarballs(report, toPublish);
      }
      validateTarballSha256(report, toPublish);
      return await publishWithPromotion({ report, localVersions, toPublish, toSkip });
    }

    if (toPublish.length > 0) {
      verifySkippedLatestImpl(toSkip, localVersions);
      validateRetainedStorage(report, publisherTempRoot);
      if (!options.publishImpl) {
        validateVerifiedTarballs(report, toPublish);
      }
      validateTarballSha256(report, toPublish);
    }

    if (toPublish.length === 0) {
      log('All packages are published-identical; nothing to publish.');
    } else {
      log(`Publishing in order: ${toPublish.map((key) => RELEASE_PACKAGES[key].name).join(' -> ')}`);
    }
    const publishCommandSucceeded = [];
    const registryVerified = [];
    for (const key of toPublish) {
      const packageName = RELEASE_PACKAGES[key].name;
      const version = localVersions[key];
      const entry = { key, name: packageName, version };
      // Re-verify immediately before this upload (earlier packages may have
      // waited minutes); a local rejection here precedes any registry write
      // for this package, so it stays outside the unknown-state catch below.
      validateTarballSha256(report, [key]);
      log(`Publishing ${packageName}@${version}...`);
      try {
        publishImpl(packageName, version, report.tarballs?.[key]);
        publishCommandSucceeded.push(entry);
      } catch (error) {
        const detail = errorMessage(error);
        throw new Error(
          `The publish command for ${packageName}@${version} failed.\n`
          + `The registry state of ${packageName}@${version} may be unknown. Query the exact version before retrying.\n`
          + `Registry-verified packages:\n- ${formatEntries(registryVerified).replace(/, /g, '\n- ')}\n`
          + `Publish commands that succeeded:\n- ${formatEntries(publishCommandSucceeded).replace(/, /g, '\n- ')}\n`
          + `${releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip, key)}\n`
          + detail
        );
      }
      // A dependent must not become latest before its prerequisites are visible.
      let httpDiagnostics = null;
      try {
        httpDiagnostics = await verifyPublished(key, version, localVersions, {
          viewVersionImpl,
          viewDependenciesImpl,
          viewManagedRuntimeImpl,
          sleepImpl,
          log,
          httpClient,
          tarballPath: report.tarballs?.[key],
          nowImpl,
          npmProbeBudget,
        });
      } catch (error) {
        throw new Error(
          `The publish command succeeded for ${packageName}@${version}, but registry verification failed.\n`
          + `${errorMessage(error)}\n`
          + 'The package may already be published. Do not retry publication until npm registry state is checked.\n'
          + `Publish commands that succeeded:\n- ${formatEntries(publishCommandSucceeded).replace(/, /g, '\n- ')}\n`
          + `Registry-verified packages:\n- ${formatEntries(registryVerified).replace(/, /g, '\n- ')}\n`
          + releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip)
        );
      }
      registryVerified.push(entry);
      log(`Registry verified: ${packageName}@${version}.${formatHttpDiagnostics(httpDiagnostics)}`);
    }
    await verifyFinal(localVersions, publishCommandSucceeded, registryVerified, toSkip);
    log(toPublish.length === 0 ? 'Release graph verified.' : 'Release graph published and verified.');
    return {
      published: Object.freeze(registryVerified),
      skipped: Object.freeze(toSkip),
      publishCommandSucceeded: Object.freeze(publishCommandSucceeded),
      registryVerified: Object.freeze(registryVerified),
    };
  } finally {
    fs.rmSync(publisherTempRoot, { recursive: true, force: true });
  }

  async function publishWithPromotion({ report, localVersions, toPublish, toSkip }) {
    const head = String(headImpl()).trim();
    const commitSlug = head.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 12);
    if (!commitSlug) {
      throw new Error('Cannot derive a release-scoped staging tag from the verified commit');
    }
    const stagingTag = `staging-${commitSlug}`;
    const selected = new Set(packageKeys);
    const entryFor = (key) => ({ key, name: RELEASE_PACKAGES[key].name, version: localVersions[key] });
    const expectedIntegrityFor = (key) => {
      const tarballPath = report.tarballs?.[key];
      return `sha512-${crypto.createHash('sha512').update(fs.readFileSync(tarballPath)).digest('base64')}`;
    };
    const tagVersion = async (packageName, tag) => {
      try {
        const state = await httpClient.lookupDistTag({ packageName, tag });
        return state.version ?? null;
      } catch (error) {
        if (classifyReleaseRegistryHttpError(error) === 'not-found') return null;
        throw error;
      }
    };
    const resolverConfirm = (key) => {
      const packageName = RELEASE_PACKAGES[key].name;
      const version = localVersions[key];
      if (viewVersionImpl(packageName, version) !== version) {
        throw new Error(`${packageName}@${version} is not visible to the npm resolver yet`);
      }
      const mismatch = publishedPinMismatch(key, localVersions, {
        viewDependencies: viewDependenciesImpl,
        viewManagedRuntime: viewManagedRuntimeImpl,
      });
      if (mismatch) throw new Error(mismatch.message);
    };

    const assertIdenticalBinding = (key, snapshot) => {
      const packageName = RELEASE_PACKAGES[key].name;
      const version = localVersions[key];
      const verifiedIntegrity = report.packages[key].registryIntegrity;
      if (typeof verifiedIntegrity !== 'string' || verifiedIntegrity === ''
        || snapshot.integrity !== verifiedIntegrity) {
        throw new Error(
          `Registry conflict for ${packageName}@${version}: registry integrity ${JSON.stringify(snapshot.integrity)} `
          + `does not match the integrity qualification verified (${JSON.stringify(verifiedIntegrity)}); refusing to publish or promote`,
        );
      }
    };

    const reconcile = async (key) => {
      const packageName = RELEASE_PACKAGES[key].name;
      const version = localVersions[key];
      const lookupOnce = async () => {
        try {
          return await httpClient.lookupVersion({ packageName, version });
        } catch (error) {
          const classification = classifyReleaseRegistryHttpError(error);
          if (classification === 'auth') {
            throw new Error(`Registry authentication failed while reconciling ${packageName}@${version}: ${errorMessage(error)}`);
          }
          if (classification !== 'not-found') throw error;
          return null;
        }
      };
      let snapshot = await lookupOnce();
      const stagingVersion = await tagVersion(packageName, stagingTag);
      const latestVersion = await tagVersion(packageName, PRODUCTION_NPM_TAG);
      const inconsistent404 = snapshot === null && (
        report.packages[key].status === 'published-identical'
        || stagingVersion === version
        || latestVersion === version
      );
      if (inconsistent404) {
        // A lone exact-endpoint 404 against qualification/tag evidence is
        // propagation lag or corruption, never upload evidence: bounded-wait
        // for the exact version and fail closed if it does not appear.
        const startedAt = nowImpl();
        while (snapshot === null && nowImpl() - startedAt < REGISTRY_HTTP_PROPAGATION_DEADLINE_MS) {
          const remainingMs = REGISTRY_HTTP_PROPAGATION_DEADLINE_MS - (nowImpl() - startedAt);
          await sleepImpl(Math.min(REGISTRY_POLL_INTERVAL_MS, remainingMs));
          snapshot = await lookupOnce();
        }
        if (snapshot === null) {
          throw new Error(
            `Registry conflict for ${packageName}@${version}: qualification or tag evidence says this version exists, `
            + 'but the exact registry version is still not visible after a bounded wait; refusing to publish',
          );
        }
      }
      let needsUpload = true;
      if (snapshot) {
        // Previously released identical packages keep extracted-content
        // equivalence from qualification (compression may differ), bound to
        // the registry integrity qualification actually verified; staged
        // bytes from an interrupted run must match our tarball exactly.
        if (report.packages[key].status === 'published-identical') {
          assertIdenticalBinding(key, snapshot);
        } else {
          const expected = expectedIntegrityFor(key);
          if (snapshot.integrity !== expected) {
            throw new Error(
              `Registry conflict for ${packageName}@${version}: registry integrity ${JSON.stringify(snapshot.integrity)} `
              + `differs from verified tarball ${expected}; refusing to publish or promote`,
            );
          }
        }
        const mismatch = pinMismatchFromSnapshot(key, localVersions, snapshot);
        if (mismatch) {
          throw new Error(`Registry conflict for ${packageName}@${version}: ${mismatch.message}`);
        }
        needsUpload = false;
      }
      if (stagingVersion !== null && stagingVersion !== version) {
        throw new Error(`Registry conflict for ${packageName}: staging tag ${stagingTag} points at ${stagingVersion}, expected ${version}`);
      }
      if (latestVersion !== null && compareStableVersions(latestVersion, version) > 0) {
        throw new Error(`Refusing to promote ${packageName}@${version}: latest already points at newer ${latestVersion} (downgrade)`);
      }
      return { key, name: packageName, version, snapshot, needsUpload, uploaded: false, stagingVersion, latestVersion };
    };

    const states = new Map();
    for (const key of packageKeys) states.set(key, await reconcile(key));

    const levelOf = new Map();
    const levelFor = (key, visiting) => {
      if (levelOf.has(key)) return levelOf.get(key);
      if (visiting.has(key)) throw new Error(`Release dependency cycle at ${key}`);
      visiting.add(key);
      const prerequisites = RELEASE_EDGES
        .filter((edge) => edge.from === key && selected.has(edge.to))
        .map((edge) => edge.to);
      const level = prerequisites.length === 0
        ? 0
        : 1 + Math.max(...prerequisites.map((prerequisite) => levelFor(prerequisite, visiting)));
      visiting.delete(key);
      levelOf.set(key, level);
      return level;
    };
    for (const key of packageKeys) levelFor(key, new Set());
    const levels = [...new Set(packageKeys.map((key) => levelOf.get(key)))]
      .sort((a, b) => a - b)
      .map((level) => packageKeys.filter((key) => levelOf.get(key) === level));

    const publishCommandSucceeded = [];
    const registryVerified = [];
    const publishOne = async (key) => {
      const state = states.get(key);
      // Long waits between levels must not let mutated retained bytes reach
      // the registry: re-verify the recorded digest immediately before upload.
      validateTarballSha256(report, [key]);
      log(`Staging ${state.name}@${state.version} under ${stagingTag}...`);
      if (publishAsyncImpl) {
        await publishAsyncImpl(state.name, state.version, report.tarballs?.[key], stagingTag);
      } else {
        await publishImpl(state.name, state.version, report.tarballs?.[key], stagingTag);
      }
    };

    for (const level of levels) {
      const uploads = level.filter((key) => states.get(key).needsUpload);
      // Independent packages in one level upload concurrently; every
      // started upload settles before any dependent level begins.
      const outcomes = await Promise.allSettled(uploads.map((key) => publishOne(key)));
      uploads.forEach((key, index) => {
        if (outcomes[index].status === 'fulfilled') {
          publishCommandSucceeded.push(entryFor(key));
          states.get(key).needsUpload = false;
          states.get(key).uploaded = true;
        }
      });
      // An unknown upload response is reconciled against remote evidence
      // (exact version + integrity + pins) without relaunching the upload;
      // anything unconfirmed retains the safe failure below.
      const remainingFailures = [];
      for (let index = 0; index < outcomes.length; index += 1) {
        if (outcomes[index].status !== 'rejected') continue;
        const key = uploads[index];
        const state = states.get(key);
        let confirmedSnapshot = null;
        try {
          const snapshot = await httpClient.lookupVersion({ packageName: state.name, version: state.version });
          if (snapshot.integrity === expectedIntegrityFor(key)
            && !pinMismatchFromSnapshot(key, localVersions, snapshot)) {
            confirmedSnapshot = snapshot;
          }
        } catch {
          confirmedSnapshot = null;
        }
        if (confirmedSnapshot) {
          publishCommandSucceeded.push(entryFor(key));
          state.needsUpload = false;
          state.uploaded = true;
          state.snapshot = confirmedSnapshot;
          log(`Upload of ${state.name}@${state.version} confirmed after an unknown response; not republished.`);
        } else {
          remainingFailures.push(index);
        }
      }
      const failedIndex = remainingFailures.length > 0 ? remainingFailures[0] : -1;
      if (failedIndex >= 0) {
        const key = uploads[failedIndex];
        const state = states.get(key);
        throw new Error(
          `The publish command for ${state.name}@${state.version} failed.\n`
          + `The registry state of ${state.name}@${state.version} may be unknown. Query the exact version before retrying.\n`
          + `Registry-verified packages:\n- ${formatEntries(registryVerified).replace(/, /g, '\n- ')}\n`
          + `Publish commands that succeeded:\n- ${formatEntries(publishCommandSucceeded).replace(/, /g, '\n- ')}\n`
          + `${releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip, key)}\n`
          + errorMessage(outcomes[failedIndex].reason),
        );
      }
      const verifyOutcomes = await Promise.allSettled(level.map(async (key) => {
        const state = states.get(key);
        if (state.snapshot && !state.uploaded) {
          if (state.snapshot.diagnostics?.transport !== 'npm-fallback') resolverConfirm(key);
          return null;
        }
        return verifyPublished(key, state.version, localVersions, {
          viewVersionImpl,
          viewDependenciesImpl,
          viewManagedRuntimeImpl,
          sleepImpl,
          log,
          httpClient,
          tarballPath: report.tarballs?.[key],
          nowImpl,
          npmProbeBudget,
        });
      }));
      const verifyFailedIndex = verifyOutcomes.findIndex((outcome) => outcome.status === 'rejected');
      if (verifyFailedIndex >= 0) {
        const key = level[verifyFailedIndex];
        const state = states.get(key);
        throw new Error(
          `The publish command succeeded for ${state.name}@${state.version}, but registry verification failed.\n`
          + `${errorMessage(verifyOutcomes[verifyFailedIndex].reason)}\n`
          + 'The package may already be published. Do not retry publication until npm registry state is checked.\n'
          + `Publish commands that succeeded:\n- ${formatEntries(publishCommandSucceeded).replace(/, /g, '\n- ')}\n`
          + `Registry-verified packages:\n- ${formatEntries(registryVerified).replace(/, /g, '\n- ')}\n`
          + releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip),
        );
      }
      for (const key of level) {
        if (report.packages[key].status !== 'published-identical') registryVerified.push(entryFor(key));
      }
    }

    // Verify the entire graph before flipping any latest tag.
    for (const key of packageKeys) {
      const state = states.get(key);
      const snapshot = await httpClient.lookupVersion({ packageName: state.name, version: state.version });
      if (report.packages[key].status === 'published-identical') {
        assertIdenticalBinding(key, snapshot);
      } else {
        const expected = expectedIntegrityFor(key);
        if (snapshot.integrity !== expected) {
          throw new Error(
            `Registry conflict for ${state.name}@${state.version}: registry integrity ${JSON.stringify(snapshot.integrity)} `
            + `differs from verified tarball ${expected}; refusing to promote`,
          );
        }
      }
      const mismatch = pinMismatchFromSnapshot(key, localVersions, snapshot);
      if (mismatch) throw new Error(`Registry conflict for ${state.name}@${state.version}: ${mismatch.message}`);
      if (snapshot.diagnostics?.transport !== 'npm-fallback') resolverConfirm(key);
      state.snapshot = snapshot;
      state.latestVersion = await tagVersion(state.name, PRODUCTION_NPM_TAG);
      if (state.latestVersion !== null && compareStableVersions(state.latestVersion, state.version) > 0) {
        throw new Error(`Refusing to promote ${state.name}@${state.version}: latest already points at newer ${state.latestVersion} (downgrade)`);
      }
    }

    const classifyPromotionAddError = (error) => {
      if (!error) return null;
      const execLike = typeof error.stderr === 'string' || typeof error.stdout === 'string' || 'status' in Object(error);
      if (!execLike) return 'unknown';
      const classification = classifyRegistryError(error);
      return classification === 'auth' || classification === 'permanent' ? classification : 'unknown';
    };

    const pollLatest = async (state) => {
      const startedAt = nowImpl();
      for (;;) {
        const latestVersion = await tagVersion(state.name, PRODUCTION_NPM_TAG);
        if (latestVersion === state.version) return latestVersion;
        if (latestVersion !== null && compareStableVersions(latestVersion, state.version) > 0) {
          throw new Error(
            `Registry conflict for ${state.name}: latest points at newer ${latestVersion}, expected ${state.version}; refusing to continue promotion`,
          );
        }
        const remainingMs = REGISTRY_HTTP_PROPAGATION_DEADLINE_MS - (nowImpl() - startedAt);
        if (remainingMs <= 0) return null;
        await sleepImpl(Math.min(REGISTRY_POLL_INTERVAL_MS, remainingMs));
      }
    };

    const promoted = [];
    for (const key of RELEASE_ORDER.filter((candidate) => selected.has(candidate))) {
      const state = states.get(key);
      // Mutable tag state is rechecked immediately before each write: an
      // earlier package's verification may have taken minutes.
      const beforeLatest = await tagVersion(state.name, PRODUCTION_NPM_TAG);
      state.latestVersion = beforeLatest;
      if (beforeLatest === state.version) {
        promoted.push(entryFor(key));
        continue;
      }
      if (beforeLatest !== null && compareStableVersions(beforeLatest, state.version) > 0) {
        throw new Error(
          `Refusing to promote ${state.name}@${state.version}: latest already points at newer ${beforeLatest} (downgrade)`,
        );
      }
      if (typeof registryClient.addDistTag !== 'function') {
        throw new Error(`Registry client cannot promote ${state.name}: dist-tag support is unavailable`);
      }
      log(`Promoting ${state.name}@${state.version} to latest...`);
      let addError = null;
      try {
        registryClient.addDistTag(state.name, state.version, PRODUCTION_NPM_TAG);
      } catch (error) {
        addError = error;
      }
      const addClassification = classifyPromotionAddError(addError);
      if (addClassification === 'auth' || addClassification === 'permanent') {
        // Explicit registry refusals stop immediately after one reconcile
        // read; only unknown/transient responses earn bounded polling.
        const once = await tagVersion(state.name, PRODUCTION_NPM_TAG).catch(() => null);
        if (once !== state.version) {
          throw new Error(
            `Dist-tag promotion failed for ${state.name}@${state.version}.\n`
            + `${errorMessage(addError)}\n`
            + `${releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip)}\n`
            + 'The staging tag is retained; re-running reconciles exact and tag state without republishing.',
          );
        }
        log(`Promotion of ${state.name}@${state.version} confirmed after a lost response`);
        state.latestVersion = once;
        promoted.push(entryFor(key));
        continue;
      }
      const confirmed = await pollLatest(state);
      if (confirmed !== state.version) {
        throw new Error(
          `Dist-tag promotion failed for ${state.name}@${state.version}.\n`
          + (addError ? `${errorMessage(addError)}\n` : 'Latest tag did not converge within the propagation deadline.\n')
          + `${releaseStatus(localVersions, publishCommandSucceeded, registryVerified, toSkip)}\n`
          + 'The staging tag is retained; re-running reconciles exact and tag state without republishing.',
        );
      }
      if (addError) log(`Promotion of ${state.name}@${state.version} confirmed after a lost response`);
      state.latestVersion = confirmed;
      promoted.push(entryFor(key));
    }

    await verifyFinal(localVersions, publishCommandSucceeded, registryVerified, toSkip);
    log('Release graph staged, promoted, and verified.');

    // Only our own release-scoped staging tags, only after success, and
    // only while they still point at this release (ownership rechecked).
    for (const key of packageKeys) {
      const state = states.get(key);
      if (!state.uploaded && state.stagingVersion !== state.version) continue;
      const currentStaging = await tagVersion(state.name, stagingTag).catch(() => null);
      const currentLatest = await tagVersion(state.name, PRODUCTION_NPM_TAG).catch(() => null);
      if (currentStaging !== state.version || currentLatest !== state.version) {
        log(
          `Warning: leaving staging tag ${stagingTag} on ${state.name} in place `
          + `(staging=${JSON.stringify(currentStaging)}, latest=${JSON.stringify(currentLatest)}, expected ${state.version})`,
        );
        continue;
      }
      if (typeof registryClient.removeDistTag !== 'function') {
        log(`Warning: registry client cannot remove staging tag ${stagingTag} from ${state.name}`);
        continue;
      }
      try {
        registryClient.removeDistTag(state.name, stagingTag);
        log(`Removed staging tag ${stagingTag} from ${state.name}.`);
      } catch (error) {
        log(`Warning: failed to remove staging tag ${stagingTag} from ${state.name}: ${errorMessage(error)}`);
      }
    }

    return {
      published: Object.freeze(registryVerified),
      skipped: Object.freeze(toSkip),
      publishCommandSucceeded: Object.freeze(publishCommandSucceeded),
      registryVerified: Object.freeze(registryVerified),
      promoted: Object.freeze(promoted),
    };
  }

  function releaseStatus(localVersions, succeeded, verified, skipped, failedKey) {
    return 'Release status (latest closure is not confirmed):\n' + packageKeys.map((key) => {
      const state = key === failedKey ? 'publish command failed; registry state unknown'
        : verified.some((entry) => entry.key === key) ? 'exact version and metadata verified'
          : succeeded.some((entry) => entry.key === key) ? 'publish command succeeded; registry verification incomplete'
            : skipped.includes(key) ? 'already published; skipped'
              : 'publish not attempted';
      return `- ${RELEASE_PACKAGES[key].name}@${localVersions[key]}: ${state}`;
    }).join('\n');
  }

  async function verifyFinal(localVersions, succeeded, verified, skipped) {
    try {
      await verifyReleaseImpl(localVersions);
    } catch (error) {
      throw new Error(
        `Final release verification failed.\n${errorMessage(error)}\n`
        + `${releaseStatus(localVersions, succeeded, verified, skipped)}\n`
        + 'Check exact versions, dependency metadata, and latest tags before retrying. Publication is never retried automatically.',
      );
    }
    for (const key of packageKeys) {
      log(`Release verified: ${RELEASE_PACKAGES[key].name}@${localVersions[key]} (exact version, metadata, latest).`);
    }
  }

  function verifyPrerequisites(localVersions) {
    for (const key of packageKeys) {
      for (const dependency of releaseClosure(key).order) {
        if (packageKeys.includes(dependency)) continue;
        const name = RELEASE_PACKAGES[dependency].name;
        const version = localVersions[dependency];
        try {
          if (viewVersionImpl(name, version) !== version) {
            throw new Error('Exact version is not published.');
          }
          const mismatch = publishedPinMismatch(dependency, localVersions, {
            viewDependencies: viewDependenciesImpl, viewManagedRuntime: viewManagedRuntimeImpl,
          });
          if (mismatch) {
            const label = mismatch.to;
            throw new Error(`Published ${dependency.toUpperCase()} does not pin the selected ${label[0].toUpperCase() + label.slice(1)} version. ${mismatch.message}`);
          }
        } catch (error) {
          throw new Error(`Cannot release ${RELEASE_PACKAGES[key].name}: prerequisite ${name}@${version} must already be published and valid. ${errorMessage(error)}`);
        }
      }
    }
  }
}

const VERIFY_FATAL_CODE = 'SATORI_REGISTRY_VERIFY_FATAL';

function formatHttpDiagnostics(diagnostics) {
  if (!diagnostics) return '';
  const parts = [
    `status=${diagnostics.status ?? 'n/a'}`,
    `durationMs=${diagnostics.durationMs ?? 'n/a'}`,
    `attempts=${diagnostics.attempts ?? 'n/a'}`,
  ];
  if (diagnostics.cache?.cfCacheStatus) parts.push(`cf=${diagnostics.cache.cfCacheStatus}`);
  if (diagnostics.cache?.age) parts.push(`age=${diagnostics.cache.age}`);
  if (diagnostics.transport) parts.push(`transport=${diagnostics.transport}`);
  return ` [http ${parts.join(' ')}]`;
}

function verifyFatal(message) {
  return Object.assign(new Error(message), { code: VERIFY_FATAL_CODE });
}

async function verifyPublishedHttp(key, version, localVersions, impls) {
  const budget = impls.npmProbeBudget ?? null;
  const previousDeadlineAt = budget?.deadlineAt ?? null;
  if (budget) budget.deadlineAt = impls.nowImpl() + REGISTRY_HTTP_PROPAGATION_DEADLINE_MS;
  try {
    return await verifyPublishedHttpInner(key, version, localVersions, impls);
  } finally {
    if (budget) budget.deadlineAt = previousDeadlineAt;
  }
}

async function verifyPublishedHttpInner(key, version, localVersions, impls) {
  const {
    httpClient, tarballPath, viewVersionImpl, viewDependenciesImpl, viewManagedRuntimeImpl, sleepImpl, log, nowImpl,
  } = impls;
  const packageName = RELEASE_PACKAGES[key].name;
  if (typeof tarballPath !== 'string') {
    throw verifyFatal(`No verified tarball for ${packageName}@${version}; registry integrity cannot be verified`);
  }
  let expectedIntegrity;
  try {
    expectedIntegrity = `sha512-${crypto.createHash('sha512').update(fs.readFileSync(tarballPath)).digest('base64')}`;
  } catch (error) {
    throw verifyFatal(`Cannot read verified tarball for ${packageName}@${version}: ${errorMessage(error)}`);
  }
  const startedAt = nowImpl();
  let lastMismatch = null;
  let lastDiagnostics = null;
  for (let attempt = 1; ; attempt += 1) {
    if (attempt > 1 && nowImpl() - startedAt >= REGISTRY_HTTP_PROPAGATION_DEADLINE_MS) break;
    try {
      const snapshot = await httpClient.lookupVersion({
        packageName,
        version,
        deadlineMs: Math.max(1, REGISTRY_HTTP_PROPAGATION_DEADLINE_MS - (nowImpl() - startedAt)),
      });
      lastDiagnostics = snapshot.diagnostics ?? null;
      if (snapshot.integrity !== expectedIntegrity) {
        throw verifyFatal(
          `Registry integrity for ${packageName}@${version} is ${JSON.stringify(snapshot.integrity)}, expected ${expectedIntegrity} from the verified tarball`,
        );
      }
      const mismatch = pinMismatchFromSnapshot(key, localVersions, snapshot);
      if (mismatch) {
        lastMismatch = mismatch.message;
      } else if (snapshot.diagnostics?.transport === 'npm-fallback') {
        // Fallback snapshots are already npm-resolver evidence (views plus
        // integrity); repeating the same sync calls would only duplicate it.
        return snapshot.diagnostics ?? null;
      } else if (nowImpl() - startedAt >= REGISTRY_HTTP_PROPAGATION_DEADLINE_MS) {
        lastMismatch = `${packageName}@${version} verification deadline exceeded`;
      } else {
        // The new endpoint alone never authorizes a dependent publication:
        // the npm resolver path must also see the exact version and pins.
        let resolverMismatch = null;
        try {
          if (viewVersionImpl(packageName, version) !== version) {
            resolverMismatch = `${packageName}@${version} is not visible to the npm resolver yet`;
          } else {
            const resolverPin = publishedPinMismatch(key, localVersions, {
              viewDependencies: viewDependenciesImpl,
              viewManagedRuntime: viewManagedRuntimeImpl,
            });
            resolverMismatch = resolverPin?.message ?? null;
          }
        } catch (error) {
          const classification = classifyRegistryError(error);
          if (classification === 'auth') {
            throw verifyFatal(`Registry authentication failed while verifying ${packageName}@${version} after publish: ${errorMessage(error)}`);
          }
          if (classification === 'permanent') {
            throw verifyFatal(`Registry verification failed for ${packageName}@${version} after publish: ${errorMessage(error)}`);
          }
          resolverMismatch = `${packageName}@${version} resolver metadata is not visible yet`;
        }
        if (!resolverMismatch) return snapshot.diagnostics ?? null;
        lastMismatch = resolverMismatch;
      }
    } catch (error) {
      if (error?.code === VERIFY_FATAL_CODE) throw error;
      const classification = classifyReleaseRegistryHttpError(error);
      if (classification === 'auth') {
        throw verifyFatal(`Registry authentication failed while verifying ${packageName}@${version} after publish: ${errorMessage(error)}`);
      }
      if (classification === 'permanent' || classification === 'aborted') throw error;
      if (error instanceof ReleaseRegistryHttpError) lastDiagnostics = error.diagnostics ?? lastDiagnostics;
      lastMismatch = `${packageName}@${version} is not fully visible yet (${classification})`;
    }
    if (attempt % REGISTRY_PROGRESS_INTERVAL_ATTEMPTS === 0) {
      const elapsedSeconds = Math.round((nowImpl() - startedAt) / 1000);
      log(
        `Waiting for npm registry processing: ${packageName}@${version} is not fully visible after ${elapsedSeconds}s...${formatHttpDiagnostics(lastDiagnostics)}`,
      );
    }
    const remainingMs = REGISTRY_HTTP_PROPAGATION_DEADLINE_MS - (nowImpl() - startedAt);
    if (remainingMs <= 0) break;
    await sleepImpl(Math.min(REGISTRY_POLL_INTERVAL_MS, remainingMs));
  }
  const timeoutMinutes = REGISTRY_HTTP_PROPAGATION_DEADLINE_MS / 60_000;
  if (lastMismatch) {
    throw new Error(`${lastMismatch} after waiting up to ${timeoutMinutes} minutes`);
  }
  throw new Error(`${packageName}@${version} was not visible on the registry after waiting up to ${timeoutMinutes} minutes`);
}

async function verifyPublished(key, version, localVersions, impls) {
  if (impls.httpClient) return verifyPublishedHttp(key, version, localVersions, impls);
  const { viewVersionImpl, viewDependenciesImpl, viewManagedRuntimeImpl, sleepImpl, log } = impls;
  const packageName = RELEASE_PACKAGES[key].name;
  let lastDependencyMismatch = null;
  for (let attempt = 1; attempt <= REGISTRY_POLL_ATTEMPTS; attempt += 1) {
    let visible = false;
    try {
      const registryVersion = viewVersionImpl(packageName, version);
      visible = registryVersion === version;
    } catch (error) {
      const classification = classifyRegistryError(error);
      if (classification === 'auth') {
        throw new Error(
          `Registry authentication failed while verifying ${packageName}@${version} after publish: ${errorMessage(error)}`
        );
      }
      if (classification === 'permanent') {
        throw new Error(
          `Registry verification failed for ${packageName}@${version} after publish: ${errorMessage(error)}`
        );
      }
      // Transient network failures and exact-version E404s during propagation
      // continue within the bounded polling window.
    }
    if (visible) {
      try {
        lastDependencyMismatch = publishedPinMismatch(key, localVersions, {
          viewDependencies: viewDependenciesImpl, viewManagedRuntime: viewManagedRuntimeImpl,
        })?.message;
        if (!lastDependencyMismatch) return;
      } catch (error) {
        const classification = classifyRegistryError(error);
        if (classification === 'auth' || classification === 'permanent') {
          const reason = classification === 'auth' ? 'authentication' : 'dependency verification';
          throw new Error(`Registry ${reason} failed while verifying ${packageName}@${version} dependency metadata: ${errorMessage(error)}`);
        }
        lastDependencyMismatch = `Published ${packageName}@${version} dependency metadata is not visible yet.`;
      }
    }
    if (attempt < REGISTRY_POLL_ATTEMPTS) {
      if (attempt % REGISTRY_PROGRESS_INTERVAL_ATTEMPTS === 0) {
        const elapsedSeconds = Math.round((attempt * REGISTRY_POLL_INTERVAL_MS) / 1000);
        log(
          `Waiting for npm registry processing: ${packageName}@${version} is not fully visible after ${elapsedSeconds}s...`,
        );
      }
      await sleepImpl(REGISTRY_POLL_INTERVAL_MS);
    }
  }
  const timeoutMinutes = REGISTRY_PROPAGATION_TIMEOUT_MS / 60_000;
  if (lastDependencyMismatch) {
    throw new Error(`${lastDependencyMismatch} after waiting up to ${timeoutMinutes} minutes`);
  }
  throw new Error(
    `${packageName}@${version} was not visible on the registry after waiting up to ${timeoutMinutes} minutes`
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const allowUnpushedHead = args.includes('--allow-unpushed-head');
  const promoteDistTags = args.includes('--promote-dist-tags');
  const distTagPermissionConfirmed = args.includes('--dist-tag-permission-confirmed');
  const filteredArgs = [];
  let existingTarballsDir;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--tarball-dir') {
      existingTarballsDir = args[index + 1];
      index += 1;
    } else {
      filteredArgs.push(args[index]);
    }
  }
  if (args.includes('--tarball-dir') && (!existingTarballsDir || existingTarballsDir.startsWith('-'))) {
    console.error('Usage: node scripts/publish-release-graph.mjs [package] [--tarball-dir <dir>]');
    process.exit(2);
  }
  const positional = filteredArgs.filter((arg) => ![
    '--allow-unpushed-head', '--promote-dist-tags', '--dist-tag-permission-confirmed', '--',
  ].includes(arg));
  if (positional.length > 1 || (positional.length === 1 && !RELEASE_ORDER.includes(positional[0]))) {
    console.error(`Usage: node scripts/publish-release-graph.mjs [${RELEASE_ORDER.join('|')}] [--allow-unpushed-head] [--promote-dist-tags --dist-tag-permission-confirmed] [--tarball-dir <dir>]`);
    process.exit(2);
  }
  try {
    await publishReleaseGraph({
      allowUnpushedHead,
      packageKey: positional[0],
      ...(promoteDistTags ? { promoteDistTags: true } : {}),
      ...(distTagPermissionConfirmed ? { distTagPermissionConfirmed: true } : {}),
      ...(existingTarballsDir ? { existingTarballsDir: path.resolve(existingTarballsDir) } : {}),
    });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
