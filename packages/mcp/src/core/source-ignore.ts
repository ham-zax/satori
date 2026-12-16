import {DEFAULT_IGNORE_PATTERNS, createIndexIgnoreMatcher, observeIndexPolicyInputs} from "@satori-code/core";

export async function buildSourceIgnoreMatcher(
    codebaseRoot: string,
    getActivePatterns: () => string[] | undefined,
    requireActive = true,
): Promise<(relativePath: string) => boolean> {
    let activePatterns: string[];
    try {
        const active = getActivePatterns();
        if (requireActive && !active?.length) return () => true;
        activePatterns = active ?? [];
    } catch {
        return () => true;
    }
    let observedPatterns: readonly string[];
    try {
        observedPatterns = (await observeIndexPolicyInputs(codebaseRoot)).fileBasedIgnorePatterns;
    } catch {
        return () => true;
    }
    try {
        const matcher = createIndexIgnoreMatcher([
            ...DEFAULT_IGNORE_PATTERNS,
            ...activePatterns.filter((pattern): pattern is string => typeof pattern === "string"),
            ...observedPatterns,
        ]);
        return (relativePath: string) => {
            const normalized = relativePath.replace(/\\/g, "/");
            if (!normalized) {
                return true;
            }
            if (matcher.ignores(normalized)) {
                return true;
            }
            const withSlash = normalized.endsWith("/") ? normalized : `${normalized}/`;
            return matcher.ignores(withSlash);
        };
    } catch {
        return () => true;
    }
}
