import { hasExactSymbolMarker } from "../core/symbol-context-public-contract.js";

const discovery = new Set(["search_codebase", "continue_search", "file_outline", "call_graph",
    "find_references", "trace_path", "architecture_overview", "detect_changes"]);

export function usesManagedFormat(name: string, args: unknown): boolean {
    return discovery.has(name) || (name === "read_file" && !!args && typeof args === "object"
        && (("symbol" in args && typeof args.symbol === "string" && !!args.symbol.trim())
            || ("open_symbol" in args && hasExactSymbolMarker(args.open_symbol))));
}
