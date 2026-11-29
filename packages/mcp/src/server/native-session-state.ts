import path from "node:path";
import type { SearchContinuationOwnerBinding } from "../core/search-result-set-cache.js";
import type { ProviderBackedOperation } from "../tools/types.js";

export type NativeSessionState = Readonly<{
    scopeId: string;
    workspaceRoots: readonly string[];
    owners: Readonly<{ local: SearchContinuationOwnerBinding }
        & Partial<Record<ProviderBackedOperation, SearchContinuationOwnerBinding>>>;
}>;

export function parseNativeSessionState(value: unknown): NativeSessionState {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid native session state.");
    const state = value as Record<string, unknown>;
    if (typeof state.scopeId !== "string" || !/^[a-f0-9]{48}$/.test(state.scopeId)
        || !state.owners || typeof state.owners !== "object" || Array.isArray(state.owners)) {
        throw new Error("Invalid native session continuation scope.");
    }
    if (!Array.isArray(state.workspaceRoots) || state.workspaceRoots.length === 0 || state.workspaceRoots.length > 16
        || state.workspaceRoots.some(root => typeof root !== "string" || !path.isAbsolute(root)
            || root.includes("\\0") || path.resolve(root) !== root)
        || new Set(state.workspaceRoots).size !== state.workspaceRoots.length) {
        throw new Error("Invalid immutable native workspace roots.");
    }
    const owners = state.owners as Record<string, unknown>;
    if (!Object.hasOwn(owners, "local")) throw new Error("Missing native local continuation owner.");
    const seen = new Set<string>();
    for (const [role, value] of Object.entries(owners)) {
        if (!["local", "vector_only", "embedding_vector"].includes(role)
            || !value || typeof value !== "object" || Array.isArray(value)) {
            throw new Error("Invalid native continuation owner role.");
        }
        const binding = value as Record<string, unknown>;
        if (binding.scopeId !== state.scopeId || typeof binding.ownerId !== "string"
            || !/^[a-f0-9]{48}$/.test(binding.ownerId) || seen.has(binding.ownerId)) {
            throw new Error("Invalid or aliased native continuation owner binding.");
        }
        seen.add(binding.ownerId);
    }
    return state as unknown as NativeSessionState;
}
