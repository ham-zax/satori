export const SCRIPT_TOOL_GUIDE: ReadonlyMap<string, string> = new Map([
    ["architecture_overview", "({path?}) for repository boundaries and hotspots"],
    ["detect_changes", "({path?, baseRef?, includeIndirectTests?}) for Git diff impact"],
    ["list_codebases", "({}) for indexed repositories and readiness; use search_codebase directly for a known path"],
    ["trace_path", "({path?, sourceSymbolId, targetSymbolId}) for a path between exact symbols"],
]);

export const SCRIPT_ALL_TOOL_GUIDES: ReadonlyMap<string, string> = new Map([
    ...SCRIPT_TOOL_GUIDE,
    ["find_references", "({path?, symbolRef: {file, symbolId}}) for exact occurrences"],
    ["search_codebase", "({query, path?, format?, scope?, resultMode?, groupBy?, limit?}) use format='text' for compact hits, 'json' for structured actions"],
    ["continue_search", "({handle, cursor?}) to fetch the next page of a search continuation"],
    ["read_file", "({targets:[{path,ranges:[[start,end]]}], max_tokens?, codebaseRoot?}) or ({path, start_line?, end_line?, symbol?, open_symbol?, format?, codebaseRoot?}). Relative files need codebaseRoot unless one workspace root is bound"],
    ["call_graph", "({path?, symbolRef: {file, symbolId}, direction?, depth?, limit?}) for callers/callees"],
    ["file_outline", "({path?, file, start_line?, limitSymbols?}) for file symbols and spans"],
    ["manage_index", "({action: 'status', path, detail?}) for index readiness and diagnostics (status only here)"],
]);

export const FULL_PROFILE_GUIDANCE = "For direct access to all tools, set SATORI_TOOL_PROFILE=full on the server and reconnect.";

export const CODEMODE_AGENT_GUIDANCE = [
    "If run_script is available, use it to chain related tool calls.",
    `In compact mode, call these additional tools inside run_script: ${[...SCRIPT_TOOL_GUIDE.keys()].join(", ")}.`,
    "Its description gives the tools.<name>(args) signatures for compact mode.",
    FULL_PROFILE_GUIDANCE,
].join(" ");
