export * from './query';
export * from './store';
export {
    NAVIGATION_SNAPSHOT_FILE_NAME,
    captureNavigationDirectoryWitness,
    readNavigationSnapshot,
    resolveNavigationSnapshotPath,
    verifyNavigationDirectoryWitness,
    writeNavigationSnapshot,
} from './snapshot';
export {
    IDENTIFIER_POSTINGS_FILE_NAME,
    IDENTIFIER_POSTINGS_MAX_TOKENS_PER_FILE,
    MAX_IDENTIFIER_POSTINGS_BYTES,
    IdentifierPostingsIndex,
    buildIdentifierPostingsBuffer,
    extractExactIdentifierQueryTokens,
    extractSingleIdentifierLiteralPhrase,
    extractLiteralPhraseIdentifierRuns,
    extractWholeFileIdentifierTokens,
    isValidUtf8Bytes,
    parseIdentifierPostingsBuffer,
    readIdentifierPostingsFile,
    updateIdentifierPostingsBuffer,
} from './identifier-postings';
export type {
    LiteralPhraseIdentifierRun,
    LiteralPhraseIdentifierRunKind,
    IdentifierCandidatesResult,
    IdentifierPostingsDeltaInput,
    IdentifierPostingsFileInput,
    IdentifierPostingsFileRecord,
    IdentifierPostingsReadResult,
} from './identifier-postings';
export type {
    NavigationDirectoryWitness,
    NavigationFileStatWitness,
    NavigationSnapshotHeader,
    VerifiedNavigationSnapshot,
} from './snapshot';
export type { RelationshipAdjacency, RelationshipAdjacencyRecord } from './relationship-adjacency';
