import { AsyncLocalStorage } from "node:async_hooks";
import type { PublicationRef } from "@satori-code/core";
import { observeGitCheckout, type GitCheckout } from "@satori-code/core/integration";
import type { ToolResponse } from "../tools/types.js";

type Observation = {
    pin?: string;
    signal?: AbortSignal;
    publication?: PublicationRef;
    current?: GitCheckout | null;
    failure?: "REVISION_UNVERIFIED" | "REVISION_MISMATCH";
};

// Each nested CodeMode call has its own scope. Only the admitted reader knows
// the serving publication, which may differ from the current pointer.
const requests = new AsyncLocalStorage<Observation>();

export function requestedRevision(): string | undefined {
    return requests.getStore()?.pin;
}

function validatePin(state: Observation): void {
    const indexed = state.publication?.publication.git;
    if (!indexed?.commit || !state.current?.commit) state.failure = "REVISION_UNVERIFIED";
    else if (indexed.dirty || state.current.dirty || indexed.commit !== state.pin || state.current.commit !== state.pin) {
        state.failure = "REVISION_MISMATCH";
    }
}

export async function bindNavigationRevision(ref: PublicationRef, inheritedPin?: string): Promise<void> {
    const state = requests.getStore();
    if (!state) return;
    state.pin ??= inheritedPin;
    if (state.publication && state.publication.id !== ref.id) {
        state.failure = "REVISION_UNVERIFIED";
    } else {
        state.publication = ref;
        if (state.pin && state.current === undefined) {
            state.current = await observeGitCheckout(ref.publication.canonicalRoot, state.signal);
            validatePin(state);
        }
    }
    if (state.failure && state.pin) throw new Error(state.failure);
}

function revisionError(state: Observation): ToolResponse {
    return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({
            status: "error", code: state.failure, expected: state.pin,
            indexed: state.publication?.publication.git ?? null,
            current: state.current ?? null,
            message: "Use a clean checkout and a clean index at the requested commit. Reindex if the publication lacks revision evidence.",
        }) }],
    };
}

export async function withNavigationRevision(
    tool: string, pin: string | undefined, signal: AbortSignal | undefined,
    execute: () => Promise<ToolResponse>,
): Promise<ToolResponse> {
    const state: Observation = { pin, signal };
    return requests.run(state, async () => {
        let response: ToolResponse;
        try {
            response = await execute();
        } catch (error) {
            if (state.failure && state.pin) return revisionError(state);
            throw error;
        }
        if (state.failure && state.pin) return revisionError(state);
        if (response.isError) return response;
        if (!state.publication) {
            if (!state.pin) return response;
            // Preserve readiness diagnostics. A successful read must always
            // have bound evidence, even when its source was plain text.
            if (tool !== "read_file") {
                const text = response.content[0]?.text;
                if (text?.startsWith("{") && ["not_ready", "not_indexed", "requires_reindex"].includes(JSON.parse(text).status)) {
                    return response;
                }
            }
            state.failure = "REVISION_UNVERIFIED";
            return revisionError(state);
        }
        const { id, publication } = state.publication;
        state.current = await observeGitCheckout(publication.canonicalRoot, signal);
        if (state.pin) {
            validatePin(state);
            if (state.failure) return revisionError(state);
        }
        const revision = {
            publicationId: state.failure ? null : id,
            indexed: state.failure ? null : publication.git ?? null,
            current: state.current,
        };
        const metadata = { ...response._meta as object, "satori/revision": revision };
        // Ordinary read_file text may itself be JSON source. Preserve its bytes
        // and the hard size limits of symbol-context responses.
        if (tool === "read_file") return { ...response, _meta: metadata };
        const [first, ...rest] = response.content;
        if (!first?.text.startsWith("{")) return { ...response, _meta: metadata };
        const payload = JSON.parse(first.text);
        if (state.pin && payload.freshness?.overlaidPaths?.length) {
            state.failure = "REVISION_MISMATCH";
            return revisionError(state);
        }
        if (state.pin && payload.recommendedNextAction?.args && payload.recommendedNextAction.tool !== "manage_index") {
            payload.recommendedNextAction.args.revision = state.pin;
        }
        return {
            ...response, _meta: metadata,
            content: [{ ...first, text: JSON.stringify({ ...payload, revision }) }, ...rest],
        };
    });
}
