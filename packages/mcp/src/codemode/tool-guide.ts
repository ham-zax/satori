export const SCRIPT_TOOL_GUIDE: ReadonlyMap<string, string> = new Map([
    ["architecture_overview", "({path?, glob?, scope?, format?}) for boundaries or published files"],
    ["detect_changes", "({path?, baseRef?, includeIndirectTests?}) for Git diff impact"],
    ["list_codebases", "({}) for indexed repositories and readiness; use search_codebase directly for a known path"],
    ["trace_path", "({path?,sourceSymbolId,targetSymbolId}) or sourceSymbolRef/targetSymbolRef={file,symbolLabel}"],
]);

export const SCRIPT_ALL_TOOL_GUIDES: ReadonlyMap<string, string> = new Map([
    ...SCRIPT_TOOL_GUIDE,
    ["find_references", "({path?, symbolRef: {file, symbolId}}) for exact occurrences"],
    ["search_codebase", "({query, path?, format?, literalOutput?, scope?, resultMode?, groupBy?, limit?}) JSON by default here, format='text' for compact hits"],
    ["continue_search", "({cursor, format?}) to fetch the next page of a search continuation"],
    ["read_file", "({targets:[{path,ranges:[[start,end]]}], max_tokens?, codebaseRoot?, format?}) or ({path, start_line?, end_line?, symbol?, open_symbol?, format?, codebaseRoot?}). Use format='json' for parsed batches. Relative files need codebaseRoot unless one workspace root is bound"],
    ["call_graph", "({path?, symbolRef: {file, symbolId}, direction?, depth?, limit?, format?}) returns nodes and edges (srcSymbolId -> dstSymbolId)"],
    ["file_outline", "({path?, file, start_line?, limitSymbols?, format?}) for file symbols and spans"],
    ["manage_index", "({action: 'status', path, detail?}) for index readiness and diagnostics (status only here)"],
]);

export const FULL_PROFILE_GUIDANCE = "For direct access to all tools, set SATORI_TOOL_PROFILE=full on the server and reconnect.";

export const CODEMODE_AGENT_GUIDANCE = [
    "If run_script is available, use it to chain related tool calls.",
    `In compact mode, call these additional tools inside run_script: ${[...SCRIPT_TOOL_GUIDE.keys()].join(", ")}.`,
    "Its description gives the tools.<name>(args) signatures for compact mode.",
    FULL_PROFILE_GUIDANCE,
].join(" ");
