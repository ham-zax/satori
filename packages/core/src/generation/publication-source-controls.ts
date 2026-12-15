import * as path from 'path';
import type { ResolutionProjectAnalyzer } from '../relationships';
import { discoverNodePackageOwnershipControls } from '../packages/ownership';

const TYPESCRIPT_RESOLUTION_SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const JAVASCRIPT_RESOLUTION_SOURCE_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'] as const;

/**
 * Package-ownership controls that can enter a publication source checkpoint.
 * Cargo manifests are filtered out by the established policy, so only the
 * Node discovery runs here: it owns every control in this list (package.json
 * manifests and pnpm-workspace.yaml) and still throws on malformed Node
 * workspace files. Full Cargo parsing stays with `discoverPackageOwnership`
 * at publication time.
 */
export function discoverPackageOwnershipSourceControls(codebasePath: string): string[] {
    return discoverNodePackageOwnershipControls(codebasePath).controlFiles
        .map(([filePath]) => filePath)
        .filter((filePath) => path.posix.basename(filePath) !== 'Cargo.toml');
}

/** Shared control discovery keeps publication and read comparisons on the same policy. */
export async function collectPublicationSourceControls(
    codebasePath: string,
    sourcePaths: readonly string[],
    analyzer?: ResolutionProjectAnalyzer,
): Promise<{
    resolutionSourceControls: string[];
    packageOwnershipSourceControls: string[];
    publicationSourceControls: string[];
}> {
    const resolutionControls = new Set<string>();
    if (analyzer?.getSourceControlFiles) {
        const normalizedPaths = sourcePaths.map((filePath) => filePath.replace(/\\/g, '/').replace(/^\/+/, ''));
        const requests: { language: string; sourceFiles: string[] }[] = [];
        for (const [language, extensions] of [
            ['typescript', TYPESCRIPT_RESOLUTION_SOURCE_EXTENSIONS],
            ['javascript', JAVASCRIPT_RESOLUTION_SOURCE_EXTENSIONS],
        ] as const) {
            if (!analyzer.supportsLanguage(language)) continue;
            const matchingFiles = normalizedPaths.filter((filePath) => extensions.some((extension) =>
                filePath.toLowerCase().endsWith(extension)));
            if (matchingFiles.length === 0) continue;
            requests.push({ language, sourceFiles: matchingFiles });
        }
        if (analyzer.getSourceControlFilesForLanguages && requests.length > 0) {
            // One batched discovery: configs shared across languages parse once.
            const byLanguage = await analyzer.getSourceControlFilesForLanguages({
                rootPath: codebasePath,
                requests,
            });
            for (const request of requests) {
                for (const control of byLanguage.get(request.language) ?? []) {
                    resolutionControls.add(control);
                }
            }
        } else {
            for (const request of requests) {
                for (const control of await analyzer.getSourceControlFiles({
                    rootPath: codebasePath,
                    language: request.language,
                    sourceFiles: request.sourceFiles,
                })) {
                    resolutionControls.add(control);
                }
            }
        }
    }
    const resolutionSourceControls = [...resolutionControls].sort();
    const packageOwnershipSourceControls = discoverPackageOwnershipSourceControls(codebasePath);
    return {
        resolutionSourceControls,
        packageOwnershipSourceControls,
        publicationSourceControls: [...new Set([
            ...resolutionSourceControls,
            ...packageOwnershipSourceControls,
        ])].sort(),
    };
}

const warnedControlFailures = new Set<string>();

function warnControlFailureOnce(publicationId: string, error: unknown): void {
    if (!warnedControlFailures.has(publicationId)) {
        warnedControlFailures.add(publicationId);
        console.warn(
            `[Context] Publication '${publicationId}' freshness is unavailable: source control discovery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * Read-time variant: a failure to discover controls means freshness cannot be
 * proven, so callers get `null` (unavailable) instead of a rejected search.
 * The failure is warned once per publication id.
 */
export async function tryCollectPublicationSourceControls(
    publicationId: string,
    codebasePath: string,
    sourcePaths: readonly string[],
    analyzer?: ResolutionProjectAnalyzer,
): Promise<Awaited<ReturnType<typeof collectPublicationSourceControls>> | null> {
    try {
        return await collectPublicationSourceControls(codebasePath, sourcePaths, analyzer);
    } catch (error) {
        warnControlFailureOnce(publicationId, error);
        return null;
    }
}

/**
 * Package-ownership controls alone, with the same warn-once unavailable
 * contract as `tryCollectPublicationSourceControls`. The exact-path freshness
 * fast path validates these first (malformed pnpm-workspace.yaml must stay
 * unavailable) before deciding whether resolution controls could matter.
 */
export async function tryDiscoverPackageOwnershipSourceControls(
    publicationId: string,
    codebasePath: string,
): Promise<string[] | null> {
    try {
        return discoverPackageOwnershipSourceControls(codebasePath);
    } catch (error) {
        warnControlFailureOnce(publicationId, error);
        return null;
    }
}
