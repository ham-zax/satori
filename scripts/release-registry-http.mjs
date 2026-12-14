import process from 'node:process';
import { RELEASE_EDGES, RELEASE_PACKAGES } from './release-graph.mjs';

// Transport-adjacent registry primitives live here (leaf module: it imports
// only the release graph) so release-registry.mjs can re-export them without
// a circular import.
export const PRODUCTION_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const PRODUCTION_NPM_TAG = 'latest';
export const REGISTRY_STATE_NOT_READY_CODE = 'SATORI_REGISTRY_STATE_NOT_READY';

const TIMEOUT_CODE = 'SATORI_REGISTRY_HTTP_TIMEOUT';
const ABORTED_CODE = 'SATORI_REGISTRY_HTTP_ABORTED';
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const DIST_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PIN_SECTIONS = Object.freeze(['dependencies', 'optionalDependencies', 'satoriManagedRuntime']);

export function classifyRegistryError(error) {
  if (error?.code === REGISTRY_STATE_NOT_READY_CODE) {
    return 'state-not-ready';
  }
  const text = `${error instanceof Error ? error.message : String(error)}\n${String(error?.stderr || '')}\n${String(error?.stdout || '')}`;
  if (/E401|E403|authentication|authorization|login required|permission denied/i.test(text)) {
    return 'auth';
  }
  if (/E404|404\s+Not\s+Found|version\s+not\s+found/i.test(text)) {
    return 'not-found';
  }
  if (/ETIMEDOUT|ECONNRESET|EAI_AGAIN|EAI_NODATA|EAI_NONAME|socket hang up|ECONNREFUSED|HTTP\s+5\d\d|status\s*[:=]\s*5\d\d/i.test(text)) {
    return 'transient';
  }
  return 'permanent';
}

export class ReleaseRegistryHttpError extends Error {
  constructor(message, { classification, status = null, retryable = false, diagnostics = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ReleaseRegistryHttpError';
    this.classification = classification;
    this.status = status;
    this.retryable = retryable;
    this.diagnostics = diagnostics;
  }
}

export function classifyReleaseRegistryHttpError(error) {
  if (error instanceof ReleaseRegistryHttpError) return error.classification;
  if (error?.code === ABORTED_CODE || error?.name === 'AbortError') return 'aborted';
  if (error?.code === TIMEOUT_CODE) return 'transient';
  if (error?.status === 429 || /\b429\b/.test(String(error?.message || ''))) return 'transient';
  return classifyRegistryError(error);
}

function npmConfigValues(env) {
  const values = {};
  for (const [name, value] of Object.entries(env || {})) {
    if (!/^npm_config_/i.test(name) || value === undefined || value === '') continue;
    values[name.toLowerCase().slice('npm_config_'.length).replace(/_/g, '-')] = String(value);
  }
  return values;
}

/**
 * Direct fetch cannot honor npm proxy settings, most custom TLS material, or
 * a non-production registry. When this returns a reason, callers must route
 * through the existing npm client (see the `fallback` option) so the
 * configured proxy/TLS behavior is preserved instead of silently bypassed.
 * Effective npmrc configuration is probed separately by the caller via
 * `unsupportedReasonImpl`, which is combined with this environment check.
 */
export function directRegistryHttpUnsupportedReason(env = process.env) {
  const source = env || {};
  const config = npmConfigValues(source);
  const registry = config['registry'];
  if (registry && registry.replace(/\/$/, '').toLowerCase() !== PRODUCTION_NPM_REGISTRY.replace(/\/$/, '').toLowerCase()) {
    return 'npm_config_registry points at a non-production registry';
  }
  if (config['proxy'] || config['http-proxy'] || config['https-proxy']
    || source.HTTP_PROXY || source.HTTPS_PROXY || source.http_proxy || source.https_proxy) {
    return 'npm proxy configuration requires the npm client';
  }
  if (config['ca'] || config['cafile'] || config['cert'] || config['key']) {
    return 'custom npm TLS material requires the npm client';
  }
  if (config['strict-ssl'] !== undefined && !['true', '1'].includes(config['strict-ssl'].toLowerCase())) {
    return 'npm_config_strict-ssl=false cannot be honored by direct fetch';
  }
  return null;
}

function makeDiagnostics({ status = null, durationMs = 0, attempts = 0, cache = {} } = {}) {
  return Object.freeze({ status, durationMs, attempts, cache: Object.freeze({ ...cache }) });
}

function httpError(label, classification, { status = null, retryable = false, diagnostics = null, cause, detail } = {}) {
  const effectiveStatus = status ?? diagnostics?.status ?? null;
  const where = effectiveStatus === null ? '' : ` returned status ${effectiveStatus}`;
  const suffix = detail ? `: ${detail}` : '';
  return new ReleaseRegistryHttpError(
    `npm registry HTTP lookup for ${label}${where} (${classification})${suffix}`,
    { classification, status: effectiveStatus, retryable, diagnostics, cause },
  );
}

function abortedMarker() {
  return Object.assign(new Error('aborted'), { name: 'AbortError', code: ABORTED_CODE });
}

function safeHeader(headers, name) {
  try {
    const value = headers?.get?.(name);
    return typeof value === 'string' && value !== '' ? value : null;
  } catch {
    return null;
  }
}

function cacheDiagnostics(headers) {
  const cache = {};
  const age = safeHeader(headers, 'age');
  if (age !== null) cache.age = age.slice(0, 32);
  const cacheControl = safeHeader(headers, 'cache-control');
  if (cacheControl !== null) cache.cacheControl = cacheControl.slice(0, 128);
  const cfCacheStatus = safeHeader(headers, 'cf-cache-status');
  if (cfCacheStatus !== null) cache.cfCacheStatus = cfCacheStatus.slice(0, 32);
  if (safeHeader(headers, 'etag') !== null) cache.etagPresent = true;
  return cache;
}

function retryAfterMs(headers) {
  const value = safeHeader(headers, 'retry-after');
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  return Number.parseInt(value.trim(), 10) * 1000;
}

function classificationForStatus(status) {
  if (status === 404) return ['not-found', false];
  if (status === 401 || status === 403) return ['auth', false];
  if (status === 429) return ['transient', true];
  if (status >= 500 && status < 600) return ['transient', true];
  return ['permanent', false];
}

function assertPositiveNumber(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive number`);
}

function assertNonNegativeNumber(value, name) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be a non-negative number`);
}

async function readBodyText(response, maxBodyBytes, label) {
  const tooLarge = () => httpError(label, 'permanent', {
    status: response.status,
    cause: new Error(`response body exceeds ${maxBodyBytes} bytes`),
  });
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > maxBodyBytes) throw tooLarge();
  return text;
}

export function createReleaseRegistryHttpClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const deadlineMs = options.deadlineMs ?? 10_000;
  const maxAttempts = options.maxAttempts ?? 3;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 250;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 5_000;
  const maxBodyBytes = options.maxBodyBytes ?? 8 * 1024 * 1024;
  const nowImpl = options.nowImpl ?? (() => performance.now());
  const sleepImpl = options.sleepImpl ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const fallback = options.fallback ?? null;
  const unsupportedReasonImpl = options.unsupportedReasonImpl ?? null;
  assertPositiveNumber(deadlineMs, 'deadlineMs');
  if (deadlineMs > 2_147_483_647) throw new RangeError('deadlineMs must be at most 2147483647');
  assertPositiveNumber(maxBodyBytes, 'maxBodyBytes');
  assertNonNegativeNumber(baseRetryDelayMs, 'baseRetryDelayMs');
  assertNonNegativeNumber(maxRetryDelayMs, 'maxRetryDelayMs');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('maxAttempts must be a positive integer');
  const environmentReason = directRegistryHttpUnsupportedReason(options.env ?? process.env);
  let unsupportedPromise = null;
  function resolveUnsupportedReason() {
    unsupportedPromise ??= (async () => {
      if (environmentReason) return environmentReason;
      return unsupportedReasonImpl ? unsupportedReasonImpl() : null;
    })();
    return unsupportedPromise;
  }

  function stampDiagnostics(error, { startedAt, attempts, lastStatus, lastCache }) {
    const cache = error.diagnostics?.cache ?? lastCache;
    error.diagnostics = makeDiagnostics({
      status: error.status ?? lastStatus,
      durationMs: nowImpl() - startedAt,
      attempts,
      cache,
    });
    return error;
  }

  function timeoutError(label, startedAt, attempts, lastStatus, lastCache, effectiveDeadlineMs) {
    return stampDiagnostics(httpError(label, 'transient', {
      retryable: true,
      detail: `timed out after ${effectiveDeadlineMs}ms (ETIMEDOUT)`,
      cause: Object.assign(new Error(`deadline ${effectiveDeadlineMs}ms exceeded`), { code: TIMEOUT_CODE }),
    }), { startedAt, attempts, lastStatus, lastCache });
  }

  async function sleepAbortable(milliseconds, signal) {
    if (signal?.aborted) throw abortedMarker();
    let rejectAbort;
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(abortedMarker());
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      await Promise.race([sleepImpl(milliseconds), abortPromise]);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  async function runAttempt(url, accept, { label, signal, budgetMs }) {
    if (typeof fetchImpl !== 'function') {
      throw httpError(label, 'permanent', { detail: 'no fetch implementation available' });
    }
    const controller = new AbortController();
    const timeoutError = Object.assign(new Error(`timed out after ${budgetMs}ms (ETIMEDOUT)`), { code: TIMEOUT_CODE });
    let rejectDeadline;
    let rejectAbort;
    const deadlinePromise = new Promise((_, reject) => { rejectDeadline = reject; });
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    const timer = setTimeout(() => { controller.abort(); rejectDeadline(timeoutError); }, budgetMs);
    const onCallerAbort = () => { controller.abort(); rejectAbort(abortedMarker()); };
    signal?.addEventListener?.('abort', onCallerAbort, { once: true });

    const work = (async () => {
      const response = await fetchImpl(url, {
        method: 'GET',
        // Only the fixed public production origin is ever contacted; no
        // credentials are read from the environment or forwarded, redirects
        // (which could leave that origin) are refused, and caches must
        // revalidate instead of serving a stale packument/version document.
        headers: { accept, 'cache-control': 'no-cache' },
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
      });
      const cache = cacheDiagnostics(response.headers);
      if (response.status !== 200) {
        try { await response.body?.cancel?.(); } catch { /* best effort */ }
        return { status: response.status, cache, retryAfterMs: retryAfterMs(response.headers), text: null };
      }
      const text = await readBodyText(response, maxBodyBytes, label);
      return { status: 200, cache, retryAfterMs: null, text };
    })();
    work.catch(() => {});

    try {
      return await Promise.race([work, deadlinePromise, abortPromise]);
    } catch (error) {
      if (signal?.aborted || error?.code === ABORTED_CODE) throw abortedMarker();
      if (error?.code === TIMEOUT_CODE) {
        throw httpError(label, 'transient', {
          retryable: true,
          cause: error,
          detail: `timed out after ${budgetMs}ms (ETIMEDOUT)`,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onCallerAbort);
    }
  }

  async function requestText({ label, url, accept, signal, deadlineMs: deadlineOverrideMs }) {
    if (signal?.aborted) {
      const error = httpError(label, 'aborted');
      error.diagnostics = makeDiagnostics();
      throw error;
    }
    const effectiveDeadlineMs = deadlineOverrideMs ?? deadlineMs;
    assertPositiveNumber(effectiveDeadlineMs, 'deadlineMs');
    const startedAt = nowImpl();
    let lastCache = {};
    let lastStatus = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const budgetMs = effectiveDeadlineMs - (nowImpl() - startedAt);
      if (budgetMs <= 0) throw timeoutError(label, startedAt, attempt - 1, lastStatus, lastCache, effectiveDeadlineMs);
      let failure;
      try {
        const result = await runAttempt(url, accept, { label, signal, budgetMs });
        lastStatus = result.status;
        lastCache = result.cache;
        if (result.status === 200) {
          return {
            text: result.text,
            diagnostics: makeDiagnostics({ status: 200, durationMs: nowImpl() - startedAt, attempts: attempt, cache: result.cache }),
          };
        }
        const [classification, retryable] = classificationForStatus(result.status);
        failure = stampDiagnostics(httpError(label, classification, { status: result.status, retryable }), {
          startedAt, attempts: attempt, lastStatus, lastCache,
        });
        failure.retryAfterMs = result.retryAfterMs;
      } catch (error) {
        const classification = classifyReleaseRegistryHttpError(error);
        failure = stampDiagnostics(
          error instanceof ReleaseRegistryHttpError && classification !== 'aborted'
            ? error
            : httpError(label, classification === 'state-not-ready' ? 'permanent' : classification, {
              retryable: classification === 'transient',
              cause: error,
            }),
          { startedAt, attempts: attempt, lastStatus, lastCache },
        );
      }
      if (!failure.retryable || attempt >= maxAttempts) throw failure;
      const remainingMs = effectiveDeadlineMs - (nowImpl() - startedAt);
      if (remainingMs <= 0) throw timeoutError(label, startedAt, attempt, lastStatus, lastCache, effectiveDeadlineMs);
      const retryAfter = failure.status === 429 ? failure.retryAfterMs : null;
      const delay = retryAfter !== null && retryAfter !== undefined
        ? Math.min(retryAfter, maxRetryDelayMs)
        : Math.min(baseRetryDelayMs * 2 ** (attempt - 1), maxRetryDelayMs);
      try {
        await sleepAbortable(Math.min(delay, remainingMs), signal);
      } catch (error) {
        throw stampDiagnostics(httpError(label, 'aborted', { cause: error }), {
          startedAt, attempts: attempt, lastStatus, lastCache,
        });
      }
    }
    throw timeoutError(label, startedAt, maxAttempts, lastStatus, lastCache, effectiveDeadlineMs);
  }

  function unsupportedError(label, reason) {
    return new ReleaseRegistryHttpError(
      `Direct npm registry HTTP lookup for ${label} cannot honor ${reason}; use the npm client fallback`,
      { classification: 'permanent', diagnostics: makeDiagnostics() },
    );
  }

  function parseJson(text, label, diagnostics) {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw httpError(label, 'permanent', { diagnostics, cause: error });
    }
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  async function unsupportedFallback(args, label, method) {
    const reason = await resolveUnsupportedReason();
    if (!reason) return false;
    if (typeof fallback?.[method] === 'function') return fallback[method](args);
    throw unsupportedError(label, reason);
  }

  async function lookupVersion(args = {}) {
    const { packageName, version, signal, deadlineMs: deadlineOverrideMs } = args;
    const label = `${packageName}@${version}`;
    const delegated = await unsupportedFallback(args, label, 'lookupVersion');
    if (delegated !== false) return delegated;
    if (typeof packageName !== 'string' || !PACKAGE_NAME_PATTERN.test(packageName)) {
      throw httpError(label, 'permanent', { diagnostics: makeDiagnostics() });
    }
    if (typeof version !== 'string' || !EXACT_VERSION_PATTERN.test(version)) {
      throw httpError(label, 'permanent', { diagnostics: makeDiagnostics() });
    }
    const url = `${PRODUCTION_NPM_REGISTRY}${encodeURIComponent(packageName)}/${encodeURIComponent(version)}`;
    // Full version document (not abbreviated metadata) so every published
    // manifest field — dependencies, optionalDependencies, and custom
    // fields such as satoriManagedRuntime — is preserved verbatim.
    const { text, diagnostics } = await requestText({ label, url, accept: 'application/json', signal, deadlineMs: deadlineOverrideMs });
    const manifest = parseJson(text, label, diagnostics);
    if (!isPlainObject(manifest) || manifest.name !== packageName || manifest.version !== version) {
      throw httpError(label, 'permanent', { diagnostics });
    }
    const integrity = manifest.dist?.integrity;
    if (typeof integrity !== 'string' || integrity === '') {
      throw httpError(label, 'permanent', { diagnostics });
    }
    const sections = {};
    for (const section of PIN_SECTIONS) {
      const value = manifest[section];
      if (value === undefined || value === null) {
        sections[section] = null;
      } else if (isPlainObject(value)) {
        sections[section] = Object.freeze({ ...value });
      } else {
        throw httpError(label, 'permanent', { diagnostics });
      }
    }
    return Object.freeze({
      packageName,
      version,
      integrity,
      sections: Object.freeze(sections),
      diagnostics,
    });
  }

  async function lookupDistTag(args = {}) {
    const { packageName, tag = 'latest', signal, deadlineMs: deadlineOverrideMs } = args;
    const label = `${packageName}#${tag}`;
    const delegated = await unsupportedFallback(args, label, 'lookupDistTag');
    if (delegated !== false) return delegated;
    if (typeof packageName !== 'string' || !PACKAGE_NAME_PATTERN.test(packageName)) {
      throw httpError(label, 'permanent', { diagnostics: makeDiagnostics() });
    }
    if (typeof tag !== 'string' || !DIST_TAG_PATTERN.test(tag)) {
      throw httpError(label, 'permanent', { diagnostics: makeDiagnostics() });
    }
    const url = `${PRODUCTION_NPM_REGISTRY}${encodeURIComponent(packageName)}`;
    // Mutable tag state lives only in the packument's dist-tags; it is
    // reported distinctly from exact-version existence above.
    const { text, diagnostics } = await requestText({
      label,
      url,
      accept: 'application/vnd.npm.install-v1+json',
      signal,
      deadlineMs: deadlineOverrideMs,
    });
    const packument = parseJson(text, label, diagnostics);
    if (!isPlainObject(packument) || !isPlainObject(packument['dist-tags'])) {
      throw httpError(label, 'permanent', { diagnostics });
    }
    const tagged = packument['dist-tags'][tag];
    if (tagged !== undefined && typeof tagged !== 'string') {
      throw httpError(label, 'permanent', { diagnostics });
    }
    return Object.freeze({
      packageName,
      tag,
      version: tagged ?? null,
      diagnostics,
    });
  }

  return Object.freeze({ lookupVersion, lookupDistTag });
}

/**
 * The single owner of release pin-mismatch semantics. `publishedPinMismatch`
 * in release-registry.mjs delegates here after collecting registry sections
 * through the sync npm client; direct-HTTP snapshots are checked the same way.
 */
export function pinMismatchFromSnapshot(key, localVersions, snapshot) {
  if (!Object.hasOwn(RELEASE_PACKAGES, key)) throw new Error(`Unknown release package key: ${JSON.stringify(key)}`);
  const { name } = RELEASE_PACKAGES[key];
  const version = localVersions[key];
  for (const { from, to, section, field } of RELEASE_EDGES) {
    if (from !== key) continue;
    const actual = snapshot?.sections?.[section]?.[field];
    if (actual !== localVersions[to]) {
      const label = section === 'satoriManagedRuntime' ? section : 'dependency';
      return {
        to,
        message: `Published ${name}@${version} ${label} ${field} is ${JSON.stringify(actual)}, expected ${localVersions[to]}`,
      };
    }
  }
  return null;
}
