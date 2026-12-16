export function navigationHint(kind: "search" | "read"): string {
    return kind === "search"
        ? "For code navigation, try Satori search_codebase with format=\"text\" and a behavior or quoted literal. Check the source excerpt before reading more."
        : "For source ranges, use Satori read_file. Batch related files and line ranges in one targets array.";
}
