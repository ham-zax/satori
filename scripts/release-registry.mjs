import process from 'node:process';
import { execFileSync } from 'node:child_process';
import {
  RELEASE_ORDER,
  RELEASE_EDGES,
  RELEASE_PACKAGES,
  compareStableVersions,
  parseStableVersion,
  readLocalReleaseGraph,
} from './release-graph.mjs';
import { createNpmChildEnvironment, REGISTRY_PROBE_STDIO } from './npm-child-process.mjs';
import {
  PRODUCTION_NPM_REGISTRY,
  PRODUCTION_NPM_TAG,
  REGISTRY_STATE_NOT_READY_CODE,
  classifyRegistryError,
  classifyReleaseRegistryHttpError,
  createReleaseRegistryHttpClient,
  pinMismatchFromSnapshot,
} from './release-registry-http.mjs';

export { PRODUCTION_NPM_REGISTRY, PRODUCTION_NPM_TAG, classifyRegistryError };

export function parseJsonOutput(output, description) {
  try {
    return JSON.parse(String(output).trim());
  } catch {
    throw new Error(`Malformed ${description}: ${JSON.stringify(String(output).trim())}`);
  }
}

export function normalizeSingleNpmViewValue(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

export function parseNpmViewVersionOutput(output, description) {
  const value = normalizeSingleNpmViewValue(parseJsonOutput(output, description));
  if (typeof value !== 'string') {
    throw new Error(`Malformed ${description}: expected one version string`);
  }
  return value;
}

export function parseNpmViewDependenciesOutput(output, description) {
  const value = normalizeSingleNpmViewValue(parseJsonOutput(output, description));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Malformed ${description}: expected one dependencies object`);
  }
  return value;
}

export function parseNpmViewVersionsOutput(output, description) {
  const value = normalizeSingleNpmViewValue(parseJsonOutput(output, description));
  const versions = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(versions) || versions.some((version) => typeof version !== 'string')) {
    throw new Error(`Malformed ${description}: expected a version string or array of version strings`);
  }
  return versions;
}

function registryStateNotReady(message) {
  return Object.assign(new Error(message), { code: REGISTRY_STATE_NOT_READY_CODE });
}

function isRegistryNotFoundError(error) {
  return (
    error
    && typeof error === 'object'
    && error.status === 1
    && /E404|404\s+Not\s+Found|version\s+not\s+found/i.test(String(error.stderr || ''))
  );
}

export function createReleaseRegistryClient(options = {}) {
  const cwd = options.cwd || process.cwd();
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  if (options.timeoutMs !== undefined && typeof options.timeoutMs !== 'function'
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new RangeError('timeoutMs must be a positive number or a function returning one');
  }
  const resolveProbeTimeoutMs = () => {
    const value = typeof options.timeoutMs === 'function' ? options.timeoutMs() : (options.timeoutMs ?? 30_000);
    return Number.isFinite(value) && value > 0 ? value : 30_000;
  };
  const runNpmView = (args) => execFileSyncImpl(
    'npm',
    [...args, '--registry', PRODUCTION_NPM_REGISTRY],
    {
      cwd,
      env: createNpmChildEnvironment(process.env),
      stdio: REGISTRY_PROBE_STDIO,
      encoding: 'utf8',
      // Bound every npm child so a hung probe cannot outlive the caller's
      // polling budget; classification of the timeout error is unchanged.
      timeout: resolveProbeTimeoutMs(),
    },
  );

  return Object.freeze({
    listStableVersions(packageName) {
      let value;
      try {
        value = parseNpmViewVersionsOutput(
          runNpmView(['view', packageName, 'versions', '--json']),
          `npm view versions output for ${packageName}`,
        );
      } catch (error) {
        if (isRegistryNotFoundError(error)) {
          return Object.freeze([]);
        }
        throw error;
      }
      const stable = value.filter((candidate) => {
        try {
          parseStableVersion(candidate, `${packageName} registry version`);
          return true;
        } catch {
          return false;
        }
      });
      stable.sort(compareStableVersions);
      return Object.freeze(stable);
    },

    viewVersion(packageName, selector) {
      return parseNpmViewVersionOutput(
        runNpmView(['view', `${packageName}@${selector}`, 'version', '--json']),
        `npm view output for ${packageName}@${selector}`,
      );
    },

    viewIntegrity(packageName, version) {
      const metadata = normalizeSingleNpmViewValue(parseJsonOutput(
        runNpmView(['view', `${packageName}@${version}`, 'dist.integrity', '--json']),
        `npm view dist.integrity output for ${packageName}@${version}`,
      ));
      const integrity = typeof metadata === 'string'
        ? metadata
        : metadata?.['dist.integrity'] ?? metadata?.dist?.integrity;
      if (typeof integrity !== 'string' || integrity === '') {
        throw new Error(`Malformed npm view dist.integrity output for ${packageName}@${version}: expected one integrity string`);
      }
      return integrity;
    },

    viewDependencies(packageName, version, section = 'dependencies') {
      return parseNpmViewDependenciesOutput(
        runNpmView(['view', `${packageName}@${version}`, section, '--json']),
        `npm view dependencies for ${packageName}@${version}`,
      );
    },

    addDistTag(packageName, version, tag) {
      runNpmView(['dist-tag', 'add', `${packageName}@${version}`, tag]);
    },

    removeDistTag(packageName, tag) {
      runNpmView(['dist-tag', 'rm', packageName, tag]);
    },

    viewManagedRuntime(packageName, version) {
      return parseNpmViewDependenciesOutput(
        runNpmView(['view', `${packageName}@${version}`, 'satoriManagedRuntime', '--json']),
        `npm view satoriManagedRuntime for ${packageName}@${version}`,
      );
    },
  });
}

const NPM_CONFIG_PROBE_KEYS = Object.freeze([
  'registry', 'proxy', 'http-proxy', 'https-proxy', 'ca', 'cafile', 'cert', 'key', 'strict-ssl',
]);

function effectiveNpmConfigUnsupportedReason(values) {
  const registry = values['registry'];
  if (registry && registry.replace(/\/$/, '').toLowerCase() !== PRODUCTION_NPM_REGISTRY.replace(/\/$/, '').toLowerCase()) {
    return 'effective npm registry configuration points at a non-production registry';
  }
  if (values['proxy'] || values['http-proxy'] || values['https-proxy']) {
    return 'effective npm proxy configuration requires the npm client';
  }
  if (values['ca'] || values['cafile'] || values['cert'] || values['key']) {
    return 'effective custom npm TLS material requires the npm client';
  }
  const strictSsl = values['strict-ssl'];
  if (strictSsl !== undefined && !['true', '1'].includes(strictSsl.toLowerCase())) {
    return 'effective npm strict-ssl=false cannot be honored by direct fetch';
  }
  return null;
}

function packageKeyByName(packageName) {
  return RELEASE_ORDER.find((key) => RELEASE_PACKAGES[key].name === packageName) ?? null;
}

function createNpmClientFallback(syncClient, nowImpl) {
  const diagnostics = (startedAt) => Object.freeze({
    status: 200,
    durationMs: nowImpl() - startedAt,
    attempts: 1,
    cache: Object.freeze({}),
    transport: 'npm-fallback',
  });
  return Object.freeze({
    async lookupVersion({ packageName, version }) {
      const startedAt = nowImpl();
      const observedVersion = syncClient.viewVersion(packageName, version);
      if (observedVersion !== version) {
        throw new Error(
          `npm fallback returned unexpected version ${JSON.stringify(observedVersion)} for ${packageName}@${version}`,
        );
      }
      const key = packageKeyByName(packageName);
      const sections = { dependencies: null, optionalDependencies: null, satoriManagedRuntime: null };
      if (key) {
        for (const { from, section } of RELEASE_EDGES) {
          if (from !== key || sections[section] !== null) continue;
          sections[section] = section === 'satoriManagedRuntime'
            ? syncClient.viewManagedRuntime(packageName, version)
            : syncClient.viewDependencies(packageName, version, section);
        }
      }
      return Object.freeze({
        packageName,
        version,
        integrity: syncClient.viewIntegrity(packageName, version),
        sections: Object.freeze(sections),
        diagnostics: diagnostics(startedAt),
      });
    },
    async lookupDistTag({ packageName, tag = PRODUCTION_NPM_TAG }) {
      const startedAt = nowImpl();
      return Object.freeze({
        packageName,
        tag,
        version: syncClient.viewVersion(packageName, tag),
        diagnostics: diagnostics(startedAt),
      });
    },
  });
}

/**
 * Production direct-HTTP client. Effective npm configuration (including
 * npmrc files, which the environment check cannot see) is probed once via
 * `npm config get` per key; only presence/non-default booleans are retained
 * and values are never logged. When the effective configuration requires
 * proxy/TLS handling direct fetch cannot honor, lookups fall back to the
 * sync npm client (with integrity) instead of bypassing that configuration.
 */
export function createProductionReleaseRegistryHttpClient(options = {}) {
  const cwd = options.cwd || process.cwd();
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const nowImpl = options.nowImpl ?? (() => performance.now());
  const syncClient = options.registryClient || createReleaseRegistryClient({ cwd, execFileSyncImpl });
  let probePromise = null;
  const probeEffectiveConfig = () => {
    probePromise ??= (async () => {
      const values = {};
      for (const key of NPM_CONFIG_PROBE_KEYS) {
        let output;
        try {
          output = execFileSyncImpl('npm', ['config', 'get', key], {
            cwd,
            env: createNpmChildEnvironment(options.env ?? process.env),
            stdio: REGISTRY_PROBE_STDIO,
            encoding: 'utf8',
            timeout: (() => {
              const configured = options.npmProbeTimeoutMs ?? options.timeoutMs ?? 30_000;
              const value = typeof configured === 'function' ? configured() : configured;
              return Number.isFinite(value) && value > 0 ? value : 30_000;
            })(),
          });
        } catch {
          return 'npm config probe failed; use the npm client fallback';
        }
        const value = String(output).trim();
        if (!['', 'undefined', 'null'].includes(value)) values[key] = value;
      }
      return effectiveNpmConfigUnsupportedReason(values);
    })();
    return probePromise;
  };
  return createReleaseRegistryHttpClient({
    fetchImpl: options.fetchImpl,
    nowImpl,
    sleepImpl: options.sleepImpl,
    env: options.env ?? process.env,
    deadlineMs: options.deadlineMs ?? 15_000,
    // The polling loops own retries in production; the HTTP client gets one
    // attempt per poll so retry layers never multiply.
    maxAttempts: options.maxAttempts ?? 1,
    baseRetryDelayMs: options.baseRetryDelayMs,
    maxRetryDelayMs: options.maxRetryDelayMs,
    maxBodyBytes: options.maxBodyBytes,
    fallback: createNpmClientFallback(syncClient, nowImpl),
    unsupportedReasonImpl: probeEffectiveConfig,
  });
}

/**
 * OIDC dist-tag management requires npm CLI 11.21.0+ within the 11.x line or
 * 12.2.0+ within the 12.x line (later majors must be at least 12.2
 * equivalent). Verified before any registry write in promotion mode.
 */
export function assertNpmCliSupportsDistTagPromotion(options = {}) {
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  let output;
  try {
    output = execFileSyncImpl('npm', ['--version'], {
      encoding: 'utf8',
      env: createNpmChildEnvironment(options.env ?? process.env),
      stdio: REGISTRY_PROBE_STDIO,
      timeout: options.timeoutMs ?? 30_000,
    });
  } catch (error) {
    throw new Error(`Cannot verify npm CLI version for dist-tag promotion: ${error instanceof Error ? error.message : String(error)}`);
  }
  const version = String(output).trim();
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`Cannot verify npm CLI version for dist-tag promotion: unexpected version output ${JSON.stringify(version)}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const supported = major === 11 ? minor >= 21 : major > 12 || (major === 12 && minor >= 2);
  if (!supported) {
    throw new Error(
      `npm CLI ${version} does not support OIDC dist-tag management; promotion requires npm 11.21+ (11.x) or 12.2+ (12.x)`,
    );
  }
  return version;
}

export function registryMaxStableVersion(versions) {
  return versions.length === 0
    ? null
    : versions.reduce((maximum, version) => (
        compareStableVersions(version, maximum) > 0 ? version : maximum
      ));
}

export function verifyPublishedIdenticalLatest(options) {
  const { packageKeys, localVersions, registryClient } = options;
  for (const key of packageKeys) {
    const packageName = RELEASE_PACKAGES[key].name;
    const expectedVersion = localVersions[key];
    const latestVersion = registryClient.viewVersion(packageName, PRODUCTION_NPM_TAG);
    if (latestVersion !== expectedVersion) {
      throw new Error(
        `Cannot publish because ${packageName}@${PRODUCTION_NPM_TAG} is ${JSON.stringify(latestVersion)}; expected skipped version ${expectedVersion}`,
      );
    }
  }
}

export function publishedPinMismatch(key, localVersions, registry) {
  const { name } = RELEASE_PACKAGES[key];
  const version = localVersions[key];
  // Collect each section once through the sync npm client, then delegate to
  // the single pin-mismatch owner so sync and direct-HTTP checks cannot drift.
  const sections = {};
  for (const { from, section } of RELEASE_EDGES) {
    if (from !== key || Object.hasOwn(sections, section)) continue;
    sections[section] = section === 'satoriManagedRuntime'
      ? registry.viewManagedRuntime(name, version)
      : registry.viewDependencies(name, version, section);
  }
  return pinMismatchFromSnapshot(key, localVersions, { version, sections });
}

export async function verifyReleaseRegistry(options = {}) {
  const localGraph = options.localGraph || readLocalReleaseGraph(options.cwd || process.cwd());
  const localVersions = options.localVersions || Object.freeze(
    Object.fromEntries(RELEASE_ORDER.map((key) => [key, localGraph.packages[key].versionString])),
  );
  const registry = options.registryClient || createReleaseRegistryClient(options);
  const httpClient = options.httpClient ?? null;
  const deadlineMs = options.deadlineMs ?? null;
  const maxAttempts = options.attempts ?? (deadlineMs === null ? 1 : Number.POSITIVE_INFINITY);
  const sleepImpl = options.sleepImpl || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const retryDelayMs = options.retryDelayMs ?? 5000;
  const nowImpl = options.nowImpl ?? (() => performance.now());
  const packageKeys = options.packageKeys ?? RELEASE_ORDER;
  const startedAt = nowImpl();
  let lastError;

  const remainingMs = () => (deadlineMs === null ? null : deadlineMs - (nowImpl() - startedAt));
  const assertWithinDeadline = () => {
    if (deadlineMs !== null && nowImpl() - startedAt >= deadlineMs) {
      throw registryStateNotReady(`Release registry verification deadline of ${deadlineMs}ms exceeded`);
    }
  };

  const verifySyncKey = (key) => {
    assertWithinDeadline();
    const packageName = RELEASE_PACKAGES[key].name;
    const version = localVersions[key];
    const exactVersion = registry.viewVersion(packageName, version);
    if (exactVersion !== version) {
      throw registryStateNotReady(`${packageName}@${version} is not the exact published version; received ${JSON.stringify(exactVersion)}`);
    }
    const latestVersion = registry.viewVersion(packageName, PRODUCTION_NPM_TAG);
    if (latestVersion !== version) {
      throw registryStateNotReady(`${packageName}@${PRODUCTION_NPM_TAG} is ${JSON.stringify(latestVersion)}; expected ${version}`);
    }
    const mismatch = publishedPinMismatch(key, localVersions, registry);
    if (mismatch) throw registryStateNotReady(mismatch.message);
  };

  const verifySyncAttempt = () => {
    for (const key of packageKeys) verifySyncKey(key);
  };

  // Exact-version snapshots are immutable, so evidence confirmed in one
  // attempt is reused within this verification run; only the mutable
  // dist-tag is re-polled while waiting for tag propagation.
  const confirmedExact = new Map();
  const verifyHttpAttempt = async () => {
    const fallbackConfirmed = new Set();
    for (const key of packageKeys) {
      const packageName = RELEASE_PACKAGES[key].name;
      const version = localVersions[key];
      let confirmed = confirmedExact.get(key);
      if (!confirmed) {
        assertWithinDeadline();
        const snapshot = await httpClient.lookupVersion({
          packageName, version, deadlineMs: remainingMs() ?? undefined,
        });
        const mismatch = pinMismatchFromSnapshot(key, localVersions, snapshot);
        if (mismatch) throw registryStateNotReady(mismatch.message);
        confirmed = { transport: snapshot.diagnostics?.transport ?? null };
        confirmedExact.set(key, confirmed);
      }
      assertWithinDeadline();
      const tagState = await httpClient.lookupDistTag({
        packageName, tag: PRODUCTION_NPM_TAG, deadlineMs: remainingMs() ?? undefined,
      });
      if (tagState.version !== version) {
        throw registryStateNotReady(`${packageName}@${PRODUCTION_NPM_TAG} is ${JSON.stringify(tagState.version)}; expected ${version}`);
      }
      if (confirmed.transport === 'npm-fallback' && tagState.diagnostics?.transport === 'npm-fallback') {
        fallbackConfirmed.add(key);
      }
    }
    // Direct-HTTP visibility alone does not prove resolver (npm client)
    // visibility; confirm once through the sync npm views before returning.
    // Fallback snapshots/tags already are npm-resolver evidence, so that
    // pass is skipped for them instead of repeating the same calls.
    // Integrity is deliberately not compared here: already-published
    // identical packages may have been compressed differently, and newly
    // published tarballs are integrity-checked at publish time.
    for (const key of packageKeys) {
      if (!fallbackConfirmed.has(key)) verifySyncKey(key);
    }
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (deadlineMs !== null && attempt > 1 && nowImpl() - startedAt >= deadlineMs) break;
    try {
      if (httpClient) {
        await verifyHttpAttempt();
      } else {
        verifySyncAttempt();
      }
      return Object.freeze({ verified: true, localVersions });
    } catch (error) {
      lastError = error;
      const classification = httpClient
        ? classifyReleaseRegistryHttpError(error)
        : classifyRegistryError(error);
      const retryable = ['not-found', 'transient', 'state-not-ready'].includes(classification);
      if (!retryable || attempt >= maxAttempts) break;
      let delayMs = retryDelayMs;
      if (deadlineMs !== null) {
        const remainingMs = deadlineMs - (nowImpl() - startedAt);
        if (remainingMs <= 0) break;
        delayMs = Math.min(delayMs, remainingMs);
      }
      await sleepImpl(delayMs);
    }
  }
  throw new Error(`Release registry verification failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await verifyReleaseRegistry();
    console.log(`Release registry closure verified on ${PRODUCTION_NPM_REGISTRY}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
