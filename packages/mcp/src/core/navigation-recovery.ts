import path from "node:path";
import type { CallGraphResponseEnvelope, FileOutlineResponseEnvelope } from "./search-types.js";

export function outlineRecovery(payload: FileOutlineResponseEnvelope, requestedRoot?: unknown): FileOutlineResponseEnvelope {
    if (payload.status === "ok" || !payload.file || !path.isAbsolute(payload.path)) return payload;
    if (!["unsupported", "not_ready", "not_indexed", "requires_reindex"].includes(payload.status)
        || payload.reason === "invalid_request") return payload;
    if (typeof requestedRoot === "string" && path.resolve(requestedRoot) !== payload.path) return payload;
    const file = path.resolve(payload.path, payload.file);
    const relative = path.relative(payload.path, file);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return payload;
    return {
        ...payload,
        message: [payload.message, "Use plain read_file for source now. Skip unavailable files."].filter(Boolean).join(" "),
        recommendedNextAction: payload.recommendedNextAction ?? {
            tool: "read_file",
            args: { path: file, codebaseRoot: payload.path, start_line: 1, end_line: 80 },
            reason: "Inspect source without an outline.",
        },
    };
}

export function graphRecovery(payload: CallGraphResponseEnvelope, requestedRoot?: unknown): CallGraphResponseEnvelope {
    if (payload.status === "ok") return payload;
    let tip: string;
    if (payload.reason === "missing_symbol") {
        tip = "Resolve the current symbol with file_outline or search_codebase before retrying.";
    } else if (payload.reason === "stale_symbol_ref") {
        tip = "Discard the stale ID. Use file_outline on the current file if authorized.";
    } else if (payload.status === "not_indexed" || payload.reason === "indexing") {
        tip = "Use read_file on known paths or authorized rg -n -F for the name. Verify matches before inferring callers.";
    } else if (payload.status === "unsupported" || payload.status === "requires_reindex"
        || payload.status === "not_ready") {
        tip = "Missing graph evidence does not rule out callers. Try find_references if available, then search_codebase with the quoted name and verify matches with read_file.";
    } else {
        return payload;
    }
    const sameRoot = typeof requestedRoot !== "string" || path.resolve(requestedRoot) === payload.path;
    const hints = sameRoot && payload.reason === "unsupported_language" && payload.symbolRef.symbolId
        ? { findReferences: { tool: "find_references", args: { path: payload.path, symbolRef: payload.symbolRef } }, ...payload.hints }
        : payload.hints;
    return { ...payload, ...(hints ? { hints } : {}), message: [payload.message, tip].filter(Boolean).join(" ") };
}

export function traceRecovery(payload: Record<string, unknown>): Record<string, unknown> {
    if (payload.status !== "not_ready" && payload.reason !== "missing_symbol") return payload;
    const tip = payload.reason === "indexing" || payload.reason === "not_indexed"
        ? "Inspect known endpoint files with read_file or use authorized rg -n -F for symbol names."
        : "Resolve endpoints with search_codebase, then check find_references and read_file for each endpoint.";
    return { ...payload, message: [payload.message, "Path evidence unavailable.", tip].filter(Boolean).join(" ") };
}
