export type ExecutionProfile = 'offline';

export type NetworkPolicy = Readonly<{ kind: 'local-only' }>;

export interface ResolvedExecutionPolicy {
    executionProfile: ExecutionProfile;
    networkPolicy: NetworkPolicy;
}

const OFFLINE_POLICY: ResolvedExecutionPolicy = Object.freeze({
    executionProfile: 'offline',
    networkPolicy: Object.freeze({ kind: 'local-only' as const }),
});

/**
 * Resolve the persisted execution profile into its derived network policy.
 * Local-only offline execution is the sole supported runtime profile; remote
 * inference is enabled only through explicit Voyage reranker selection.
 */
export function resolveExecutionPolicy(value: string | undefined): ResolvedExecutionPolicy {
    if (value === undefined || value === 'offline') return OFFLINE_POLICY;
    if (value === 'connected') {
        throw new Error(
            "SATORI_RUNTIME_PROFILE='connected' is no longer supported; Satori uses local Potion embeddings with native storage. Reinstall with `satori install`.",
        );
    }

    throw new Error(
        `Invalid SATORI_RUNTIME_PROFILE '${value}'. Expected offline.`,
    );
}

export function assertNetworkPolicyAllowsEndpoint(
    _policy: NetworkPolicy,
    endpoint: string,
    label: string,
): void {
    let url: URL;
    try {
        url = new URL(endpoint);
    } catch {
        throw new Error(`${label} must be an absolute HTTP(S) URL in local-only mode.`);
    }

    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = hostname === 'localhost'
        || hostname === '::1'
        || /^127(?:\.\d{1,3}){3}$/.test(hostname);
    if (!['http:', 'https:'].includes(url.protocol) || !isLoopback) {
        throw new Error(
            `${label} must use a loopback HTTP(S) endpoint in local-only mode.`,
        );
    }
}
