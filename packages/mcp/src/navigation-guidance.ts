export function navigationHint(kind: "search" | "read" | "combo"): string {
    if (kind === "combo") return 'Chain Satori tools.search_codebase(...) and tools.read_file({targets:[...]}) in run_script. For direct search use format="text".';
    return kind === "search"
        ? 'Try Satori search_codebase({query:"...",format:"text"}) for owner excerpts.'
        : 'Batch source ranges with Satori read_file({targets:[{path:"...",ranges:[[1,20]]}]}).';
}
