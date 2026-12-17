import { createHash } from 'node:crypto';
import type { SemanticProjectEvidence, SemanticProviderCoverage } from '../semantic/contracts';

export function inheritedSemanticKeys(postings?: ReadonlyMap<string, readonly string[]>) {
    const keys = new Map<string, string>();
    if (postings) for (const [path, claims] of postings) {
        const key = claims.find(value => value.startsWith('d\0cbm:'));
        if (key) keys.set(path, key);
    }
    return keys;
}

// CBM admission reads the caller's symbols, each exact target file, and the
// provider's occurrences. A matching occurrence stream alone cannot witness
// unchanged symbol IDs when a target's file hash has changed.
export function indexSemanticEvidence(
    keys: Map<string, string>,
    files: readonly { path: string }[],
    evidence: SemanticProjectEvidence,
    coverage: SemanticProviderCoverage,
    parent?: { retained: ReadonlyMap<string, readonly string[]>; changed: ReadonlySet<string> },
): SemanticProjectEvidence {
    if (coverage.status !== 'complete' || evidence.skippedFiles?.length || evidence.partialFiles?.length) {
        for (const file of files) keys.delete(file.path);
        return evidence;
    }
    const affected = new Set<string>();
    const provider = JSON.stringify([coverage.language, coverage.providerId, coverage.providerVersion, coverage.environmentConfigId]);
    for (const { path } of files) {
        const occurrences = evidence.occurrencesByFile.get(path) ?? [];
        const key = 'd\0cbm:' + createHash('sha256').update(provider).update(JSON.stringify(occurrences)).digest('base64');
        keys.set(path, key);
        if (parent && (parent.changed.has(path) || !parent.retained.get(path)?.includes(key)
            || occurrences.some(occ => occ.targetProvenance && parent.changed.has(occ.targetProvenance.file)))) {
            affected.add(path);
        }
    }
    return parent ? { ...evidence, affectedSourceFiles: affected } : evidence;
}
