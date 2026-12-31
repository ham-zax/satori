import type { SourceSpan } from '../language-analysis';
import type { RelationshipAnalysisEvidence } from './builder';
import {
    MAX_PYTHON_FLOW_HOPS,
    NATIVE_PYTHON_PROVIDER_ID,
    type ResolutionAuthority,
    type ResolutionCallConstruct,
    type ResolutionClaim,
    type ResolutionDecision,
    type ResolutionObservedCandidate,
    type ResolutionProofStep,
    type ResolutionProofStepKind,
} from './resolution';
import { isCanonicalResolutionClaim } from './resolution-claim-validation';

export const COMPACT_RESOLUTION_CLAIMS_VERSION = 1 as const;

const COMPACT_TAG_UNSUPPORTED = 0;
const COMPACT_TAG_GENERAL = 1;
const COMPACT_UNSUPPORTED_ROW_LENGTH = 18;
const COMPACT_GENERAL_ROW_LENGTH = 25;
const COMPACT_CANDIDATE_TUPLE_LENGTH = 10;
const COMPACT_PROOF_STEP_TUPLE_LENGTH = 5;
const COMPACT_SPAN_TUPLE_LENGTH = 6;
const COMPACT_ABSENT_STRING = -1;
const COMPACT_SAME_AS_CALLEE_NAME = -2;
const COMPACT_SPAN_ABSENT = 0;
const COMPACT_SPAN_SAME_AS_CALL = -1;

type CompactSpanTuple = readonly [
    startLine: number,
    endLine: number,
    startByte: number,
    endByte: number,
    startColumn: number,
    endColumn: number,
];

type CompactCandidateTuple = readonly [
    file: number,
    startLine: number,
    endLine: number,
    startByte: number,
    endByte: number,
    startColumn: number,
    endColumn: number,
    name: number,
    qualifiedName: number,
    symbolInstanceId: number,
];

type CompactProofStepTuple = readonly [
    kind: number,
    subject: number,
    detail: number,
    span: 0 | -1 | CompactSpanTuple,
    hop: number,
];

type CompactUnsupportedRow = readonly [
    tag: typeof COMPACT_TAG_UNSUPPORTED,
    providerId: number,
    providerVersion: number,
    environmentConfigId: number,
    sourceInstanceId: number,
    startLine: number,
    endLine: number,
    startByte: number,
    endByte: number,
    startColumn: number,
    endColumn: number,
    calleeName: number,
    calleeText: number,
    receiverText: number,
    receiverType: number,
    construct: number,
    reasonSubject: number,
    dependencyKey: number,
];

type CompactGeneralRow = readonly [
    tag: typeof COMPACT_TAG_GENERAL,
    providerId: number,
    providerVersion: number,
    environmentConfigId: number,
    sourceInstanceId: number,
    targetInstanceId: number,
    targetSymbol: number,
    startLine: number,
    endLine: number,
    startByte: number,
    endByte: number,
    startColumn: number,
    endColumn: number,
    calleeName: number,
    calleeText: number,
    receiverText: number,
    receiverType: number,
    construct: number,
    candidates: 0 | readonly CompactCandidateTuple[],
    decision: number,
    relationshipType: number,
    resolutionAuthority: number,
    proofSteps: readonly CompactProofStepTuple[],
    dependencyKeys: 0 | readonly number[],
    flowHops: number,
];

export type CompactResolutionClaimRow = CompactUnsupportedRow | CompactGeneralRow;

export interface CompactResolutionClaimsTable {
    readonly v: typeof COMPACT_RESOLUTION_CLAIMS_VERSION;
    readonly d: readonly string[];
    readonly r: readonly CompactResolutionClaimRow[];
}

const COMPACT_TABLE_KEYS = new Set(['v', 'd', 'r']);
const EMPTY_CANDIDATES: readonly ResolutionObservedCandidate[] = Object.freeze([]);
const EMPTY_DEPENDENCY_KEYS: readonly string[] = Object.freeze([]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function compareResolutionClaims(left: ResolutionClaim, right: ResolutionClaim): number {
    if (left.sourceFile !== right.sourceFile) return compareStrings(left.sourceFile, right.sourceFile);
    if (left.callSpan.startByte !== right.callSpan.startByte) return left.callSpan.startByte - right.callSpan.startByte;
    if (left.callSpan.endByte !== right.callSpan.endByte) return left.callSpan.endByte - right.callSpan.endByte;
    if (left.decision !== right.decision) return compareStrings(left.decision, right.decision);
    return compareStrings(left.targetSymbol ?? '', right.targetSymbol ?? '');
}

function compareCandidates(left: ResolutionObservedCandidate, right: ResolutionObservedCandidate): number {
    return compareStrings(left.file, right.file)
        || left.span.startByte - right.span.startByte
        || left.span.endByte - right.span.endByte
        || compareStrings(left.name, right.name)
        || compareStrings(left.symbolInstanceId ?? '', right.symbolInstanceId ?? '');
}

function spansEqual(left: SourceSpan, right: SourceSpan): boolean {
    return left.startByte === right.startByte
        && left.endByte === right.endByte
        && left.startLine === right.startLine
        && left.endLine === right.endLine
        && left.startColumn === right.startColumn
        && left.endColumn === right.endColumn;
}

function packSpan(span: SourceSpan): CompactSpanTuple {
    return [
        span.startLine,
        span.endLine,
        span.startByte,
        span.endByte,
        span.startColumn,
        span.endColumn,
    ];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyCompactTableKeys(value: Record<string, unknown>): boolean {
    for (const key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key) && !COMPACT_TABLE_KEYS.has(key)) {
            return false;
        }
    }
    return true;
}

function isNonNegativeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function decodeSpanFrom(values: readonly unknown[], offset: number): SourceSpan | undefined {
    const startLine = values[offset];
    const endLine = values[offset + 1];
    const startByte = values[offset + 2];
    const endByte = values[offset + 3];
    const startColumn = values[offset + 4];
    const endColumn = values[offset + 5];
    if (
        !isPositiveInt(startLine)
        || !isPositiveInt(endLine)
        || endLine < startLine
        || !isNonNegativeInt(startByte)
        || !isNonNegativeInt(endByte)
        || endByte < startByte
        || !isNonNegativeInt(startColumn)
        || !isNonNegativeInt(endColumn)
        || (startLine === endLine && endColumn < startColumn)
    ) {
        return undefined;
    }
    return { startLine, endLine, startByte, endByte, startColumn, endColumn };
}

function isValidResolutionClaim(claim: ResolutionClaim): boolean {
    return isCanonicalResolutionClaim(claim)
        && (claim.providerId !== NATIVE_PYTHON_PROVIDER_ID || claim.flowHops <= MAX_PYTHON_FLOW_HOPS);
}

/**
 * Losslessly packs canonical resolution claims belonging to one `filePath` into
 * a deterministic, string-interned compact table. Returns `undefined` when any
 * claim does not match `filePath` or carries a non-canonical empty string, so
 * callers can fall back to the legacy array representation without altering
 * validation error semantics.
 */
export function packCompactResolutionClaims(
    filePath: string,
    claims: readonly ResolutionClaim[],
    options?: { readonly preserveOrder?: boolean },
): CompactResolutionClaimsTable | undefined {
    const ordered = options?.preserveOrder ? claims : [...claims].sort(compareResolutionClaims);
    const dict: string[] = [];
    const dictIndex = new Map<string, number>();

    const internReq = (value: string): number | undefined => {
        if (typeof value !== 'string' || value.length === 0) return undefined;
        let id = dictIndex.get(value);
        if (id === undefined) {
            id = dict.length;
            dict.push(value);
            dictIndex.set(value, id);
        }
        return id;
    };

    const internOpt = (value: string | undefined): number | undefined => {
        if (value === undefined) return COMPACT_ABSENT_STRING;
        return internReq(value);
    };

    const rows: CompactResolutionClaimRow[] = new Array(ordered.length);
    for (let index = 0; index < ordered.length; index += 1) {
        const claim = ordered[index]!;
        if (claim.sourceFile !== filePath) return undefined;

        const providerId = internReq(claim.providerId);
        const providerVersion = internReq(claim.providerVersion);
        const environmentConfigId = internReq(claim.environmentConfigId);
        const sourceInstanceId = internOpt(claim.sourceInstanceId);
        const obs = claim.observation;
        const calleeName = internReq(obs.calleeName);
        const calleeText = obs.calleeText === obs.calleeName
            ? COMPACT_SAME_AS_CALLEE_NAME
            : internReq(obs.calleeText);
        const receiverText = internOpt(obs.receiverText);
        const receiverType = internOpt(obs.receiverType);
        const construct = internReq(obs.construct);
        if (
            providerId === undefined
            || providerVersion === undefined
            || environmentConfigId === undefined
            || sourceInstanceId === undefined
            || calleeName === undefined
            || calleeText === undefined
            || receiverText === undefined
            || receiverType === undefined
            || construct === undefined
        ) {
            return undefined;
        }

        const span = claim.callSpan;
        if (
            claim.decision === 'unresolved'
            && claim.resolutionAuthority === 'unsupported'
            && claim.relationshipType === 'REFERENCES'
            && claim.targetInstanceId === undefined
            && claim.targetSymbol === undefined
            && claim.flowHops === 0
            && obs.candidates.length === 0
            && claim.proofSteps.length === 1
            && claim.proofSteps[0]!.kind === 'unresolved_dependency'
            && claim.proofSteps[0]!.detail === undefined
            && claim.proofSteps[0]!.span === undefined
            && claim.proofSteps[0]!.hop === undefined
            && claim.dependencyKeys.length === 1
        ) {
            const reasonSubject = internReq(claim.proofSteps[0]!.subject);
            const depKey = internReq(claim.dependencyKeys[0]!);
            if (reasonSubject === undefined || depKey === undefined) return undefined;
            rows[index] = [
                COMPACT_TAG_UNSUPPORTED,
                providerId,
                providerVersion,
                environmentConfigId,
                sourceInstanceId,
                span.startLine,
                span.endLine,
                span.startByte,
                span.endByte,
                span.startColumn,
                span.endColumn,
                calleeName,
                calleeText,
                receiverText,
                receiverType,
                construct,
                reasonSubject,
                depKey,
            ];
            continue;
        }

        const targetInstanceId = internOpt(claim.targetInstanceId);
        const targetSymbol = internOpt(claim.targetSymbol);
        const decision = internReq(claim.decision);
        const relationshipType = internReq(claim.relationshipType);
        const resolutionAuthority = internReq(claim.resolutionAuthority);
        if (
            targetInstanceId === undefined
            || targetSymbol === undefined
            || decision === undefined
            || relationshipType === undefined
            || resolutionAuthority === undefined
        ) {
            return undefined;
        }

        let packedCandidates: 0 | CompactCandidateTuple[] = 0;
        if (obs.candidates.length > 0) {
            const sortedCandidates = options?.preserveOrder
                ? obs.candidates
                : [...obs.candidates].sort(compareCandidates);
            packedCandidates = new Array(sortedCandidates.length);
            for (let c = 0; c < sortedCandidates.length; c += 1) {
                const candidate = sortedCandidates[c]!;
                const candFile = internReq(candidate.file);
                const candName = internReq(candidate.name);
                const candQualified = internOpt(candidate.qualifiedName);
                const candInstance = internOpt(candidate.symbolInstanceId);
                if (
                    candFile === undefined
                    || candName === undefined
                    || candQualified === undefined
                    || candInstance === undefined
                ) {
                    return undefined;
                }
                packedCandidates[c] = [
                    candFile,
                    candidate.span.startLine,
                    candidate.span.endLine,
                    candidate.span.startByte,
                    candidate.span.endByte,
                    candidate.span.startColumn,
                    candidate.span.endColumn,
                    candName,
                    candQualified,
                    candInstance,
                ];
            }
        }

        if (claim.proofSteps.length === 0) return undefined;
        const packedProofs: CompactProofStepTuple[] = new Array(claim.proofSteps.length);
        for (let p = 0; p < claim.proofSteps.length; p += 1) {
            const step = claim.proofSteps[p]!;
            const stepKind = internReq(step.kind);
            const stepSubject = internReq(step.subject);
            const stepDetail = internOpt(step.detail);
            if (stepKind === undefined || stepSubject === undefined || stepDetail === undefined) {
                return undefined;
            }
            const stepSpan = step.span === undefined
                ? COMPACT_SPAN_ABSENT
                : spansEqual(step.span, span)
                    ? COMPACT_SPAN_SAME_AS_CALL
                    : packSpan(step.span);
            const stepHop = step.hop === undefined ? -1 : step.hop;
            packedProofs[p] = [stepKind, stepSubject, stepDetail, stepSpan, stepHop];
        }

        let packedDepKeys: 0 | number[] = 0;
        if (claim.dependencyKeys.length > 0) {
            const sortedDeps = options?.preserveOrder
                ? claim.dependencyKeys
                : [...claim.dependencyKeys].sort(compareStrings);
            packedDepKeys = new Array(sortedDeps.length);
            for (let k = 0; k < sortedDeps.length; k += 1) {
                const depId = internReq(sortedDeps[k]!);
                if (depId === undefined) return undefined;
                packedDepKeys[k] = depId;
            }
        }

        rows[index] = [
            COMPACT_TAG_GENERAL,
            providerId,
            providerVersion,
            environmentConfigId,
            sourceInstanceId,
            targetInstanceId,
            targetSymbol,
            span.startLine,
            span.endLine,
            span.startByte,
            span.endByte,
            span.startColumn,
            span.endColumn,
            calleeName,
            calleeText,
            receiverText,
            receiverType,
            construct,
            packedCandidates,
            decision,
            relationshipType,
            resolutionAuthority,
            packedProofs,
            packedDepKeys,
            claim.flowHops,
        ];
    }

    return { v: COMPACT_RESOLUTION_CLAIMS_VERSION, d: dict, r: rows };
}

/**
 * Decodes and strictly validates a persisted compact resolution claims table.
 * Returns `undefined` on any structural, bounds, or semantic claim violation.
 */
export function unpackCompactResolutionClaims(
    filePath: string,
    raw: unknown,
    options?: { readonly validateClaims?: boolean },
): ResolutionClaim[] | undefined {
    if (!isPlainRecord(raw) || !hasOnlyCompactTableKeys(raw)) return undefined;
    if (raw.v !== COMPACT_RESOLUTION_CLAIMS_VERSION) return undefined;
    if (!Array.isArray(raw.d) || !Array.isArray(raw.r)) return undefined;

    const dict = raw.d;
    for (let i = 0; i < dict.length; i += 1) {
        const entry = dict[i];
        if (typeof entry !== 'string' || entry.length === 0) return undefined;
    }
    const strings = dict as readonly string[];
    const validateClaims = options?.validateClaims !== false;

    const reqStr = (value: unknown): string | undefined => {
        if (!isNonNegativeInt(value) || value >= strings.length) return undefined;
        return strings[value];
    };
    const optStr = (value: unknown): { ok: true; value: string | undefined } | { ok: false } => {
        if (value === COMPACT_ABSENT_STRING) return { ok: true, value: undefined };
        const str = reqStr(value);
        return str === undefined ? { ok: false } : { ok: true, value: str };
    };
    const calleeTextStr = (value: unknown, calleeName: string): string | undefined => {
        if (value === COMPACT_SAME_AS_CALLEE_NAME) return calleeName;
        return reqStr(value);
    };

    const rows = raw.r;
    const claims: ResolutionClaim[] = new Array(rows.length);

    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (!Array.isArray(row) || row.length === 0) return undefined;
        const tag = row[0];

        if (tag === COMPACT_TAG_UNSUPPORTED) {
            if (row.length !== COMPACT_UNSUPPORTED_ROW_LENGTH) return undefined;
            const providerId = reqStr(row[1]);
            const providerVersion = reqStr(row[2]);
            const environmentConfigId = reqStr(row[3]);
            const sourceInstanceId = optStr(row[4]);
            const callSpan = decodeSpanFrom(row, 5);
            const calleeName = reqStr(row[11]);
            const calleeText = calleeName === undefined ? undefined : calleeTextStr(row[12], calleeName);
            const receiverText = optStr(row[13]);
            const receiverType = optStr(row[14]);
            const construct = reqStr(row[15]);
            const reasonSubject = reqStr(row[16]);
            const depKey = reqStr(row[17]);

            if (
                providerId === undefined
                || providerVersion === undefined
                || environmentConfigId === undefined
                || !sourceInstanceId.ok
                || callSpan === undefined
                || calleeName === undefined
                || calleeText === undefined
                || !receiverText.ok
                || !receiverType.ok
                || construct === undefined
                || reasonSubject === undefined
                || depKey === undefined
            ) {
                return undefined;
            }

            const claim: ResolutionClaim = {
                providerId,
                providerVersion,
                environmentConfigId,
                sourceFile: filePath,
                ...(sourceInstanceId.value !== undefined ? { sourceInstanceId: sourceInstanceId.value } : {}),
                callSpan,
                observation: {
                    kind: 'call',
                    calleeName,
                    calleeText,
                    ...(receiverText.value !== undefined ? { receiverText: receiverText.value } : {}),
                    ...(receiverType.value !== undefined ? { receiverType: receiverType.value } : {}),
                    construct: construct as ResolutionCallConstruct,
                    candidates: EMPTY_CANDIDATES,
                },
                decision: 'unresolved',
                relationshipType: 'REFERENCES',
                resolutionAuthority: 'unsupported',
                proofSteps: [{ kind: 'unresolved_dependency', subject: reasonSubject }],
                dependencyKeys: [depKey],
                flowHops: 0,
            };
            if (validateClaims && !isValidResolutionClaim(claim)) return undefined;
            claims[index] = claim;
            continue;
        }

        if (tag === COMPACT_TAG_GENERAL) {
            if (row.length !== COMPACT_GENERAL_ROW_LENGTH) return undefined;
            const providerId = reqStr(row[1]);
            const providerVersion = reqStr(row[2]);
            const environmentConfigId = reqStr(row[3]);
            const sourceInstanceId = optStr(row[4]);
            const targetInstanceId = optStr(row[5]);
            const targetSymbol = optStr(row[6]);
            const callSpan = decodeSpanFrom(row, 7);
            const calleeName = reqStr(row[13]);
            const calleeText = calleeName === undefined ? undefined : calleeTextStr(row[14], calleeName);
            const receiverText = optStr(row[15]);
            const receiverType = optStr(row[16]);
            const construct = reqStr(row[17]);
            const rawCandidates = row[18];
            const decision = reqStr(row[19]);
            const relationshipType = reqStr(row[20]);
            const resolutionAuthority = reqStr(row[21]);
            const rawProofSteps = row[22];
            const rawDepKeys = row[23];
            const flowHops = row[24];

            if (
                providerId === undefined
                || providerVersion === undefined
                || environmentConfigId === undefined
                || !sourceInstanceId.ok
                || !targetInstanceId.ok
                || !targetSymbol.ok
                || callSpan === undefined
                || calleeName === undefined
                || calleeText === undefined
                || !receiverText.ok
                || !receiverType.ok
                || construct === undefined
                || decision === undefined
                || (relationshipType !== 'CALLS' && relationshipType !== 'REFERENCES')
                || resolutionAuthority === undefined
                || !Array.isArray(rawProofSteps)
                || rawProofSteps.length === 0
                || !isNonNegativeInt(flowHops)
            ) {
                return undefined;
            }

            let candidates: readonly ResolutionObservedCandidate[] = EMPTY_CANDIDATES;
            if (rawCandidates !== 0) {
                if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) return undefined;
                const decodedCandidates: ResolutionObservedCandidate[] = new Array(rawCandidates.length);
                for (let c = 0; c < rawCandidates.length; c += 1) {
                    const entry = rawCandidates[c];
                    if (!Array.isArray(entry) || entry.length !== COMPACT_CANDIDATE_TUPLE_LENGTH) return undefined;
                    const candFile = reqStr(entry[0]);
                    const candSpan = decodeSpanFrom(entry, 1);
                    const candName = reqStr(entry[7]);
                    const candQualified = optStr(entry[8]);
                    const candInstance = optStr(entry[9]);
                    if (
                        candFile === undefined
                        || candSpan === undefined
                        || candName === undefined
                        || !candQualified.ok
                        || !candInstance.ok
                    ) {
                        return undefined;
                    }
                    decodedCandidates[c] = {
                        file: candFile,
                        span: candSpan,
                        name: candName,
                        ...(candQualified.value !== undefined ? { qualifiedName: candQualified.value } : {}),
                        ...(candInstance.value !== undefined ? { symbolInstanceId: candInstance.value } : {}),
                    };
                }
                candidates = decodedCandidates;
            }

            const proofSteps: ResolutionProofStep[] = new Array(rawProofSteps.length);
            for (let p = 0; p < rawProofSteps.length; p += 1) {
                const entry = rawProofSteps[p];
                if (!Array.isArray(entry) || entry.length !== COMPACT_PROOF_STEP_TUPLE_LENGTH) return undefined;
                const stepKind = reqStr(entry[0]);
                const stepSubject = reqStr(entry[1]);
                const stepDetail = optStr(entry[2]);
                const rawStepSpan = entry[3];
                const rawStepHop = entry[4];
                if (stepKind === undefined || stepSubject === undefined || !stepDetail.ok) return undefined;

                let stepSpan: SourceSpan | undefined;
                if (rawStepSpan === COMPACT_SPAN_ABSENT) {
                    stepSpan = undefined;
                } else if (rawStepSpan === COMPACT_SPAN_SAME_AS_CALL) {
                    stepSpan = { ...callSpan };
                } else if (Array.isArray(rawStepSpan) && rawStepSpan.length === COMPACT_SPAN_TUPLE_LENGTH) {
                    stepSpan = decodeSpanFrom(rawStepSpan, 0);
                    if (stepSpan === undefined) return undefined;
                } else {
                    return undefined;
                }

                let stepHop: number | undefined;
                if (rawStepHop === -1) {
                    stepHop = undefined;
                } else if (isNonNegativeInt(rawStepHop)) {
                    stepHop = rawStepHop;
                } else {
                    return undefined;
                }

                proofSteps[p] = {
                    kind: stepKind as ResolutionProofStepKind,
                    subject: stepSubject,
                    ...(stepDetail.value !== undefined ? { detail: stepDetail.value } : {}),
                    ...(stepSpan !== undefined ? { span: stepSpan } : {}),
                    ...(stepHop !== undefined ? { hop: stepHop } : {}),
                };
            }

            let dependencyKeys: readonly string[] = EMPTY_DEPENDENCY_KEYS;
            if (rawDepKeys !== 0) {
                if (!Array.isArray(rawDepKeys) || rawDepKeys.length === 0) return undefined;
                const decodedDeps: string[] = new Array(rawDepKeys.length);
                for (let k = 0; k < rawDepKeys.length; k += 1) {
                    const key = reqStr(rawDepKeys[k]);
                    if (key === undefined) return undefined;
                    decodedDeps[k] = key;
                }
                dependencyKeys = decodedDeps;
            }

            const claim: ResolutionClaim = {
                providerId,
                providerVersion,
                environmentConfigId,
                sourceFile: filePath,
                ...(sourceInstanceId.value !== undefined ? { sourceInstanceId: sourceInstanceId.value } : {}),
                ...(targetInstanceId.value !== undefined ? { targetInstanceId: targetInstanceId.value } : {}),
                ...(targetSymbol.value !== undefined ? { targetSymbol: targetSymbol.value } : {}),
                callSpan,
                observation: {
                    kind: 'call',
                    calleeName,
                    calleeText,
                    ...(receiverText.value !== undefined ? { receiverText: receiverText.value } : {}),
                    ...(receiverType.value !== undefined ? { receiverType: receiverType.value } : {}),
                    construct: construct as ResolutionCallConstruct,
                    candidates,
                },
                decision: decision as ResolutionDecision,
                relationshipType,
                resolutionAuthority: resolutionAuthority as ResolutionAuthority,
                proofSteps,
                dependencyKeys,
                flowHops,
            };
            if (validateClaims && !isValidResolutionClaim(claim)) return undefined;
            claims[index] = claim;
            continue;
        }

        return undefined;
    }

    return claims;
}

type WorkerPackedClaimsEntry = readonly [
    file: string,
    payload: CompactResolutionClaimsTable | readonly ResolutionClaim[],
];

/**
 * Encodes a worker's `claimsByFile` map into a single unpooled UTF-8
 * `Uint8Array` suitable for zero-copy `ArrayBuffer` transfer via `postMessage`.
 */
export function encodeWorkerClaimsMap(
    claimsByFile: ReadonlyMap<string, readonly ResolutionClaim[]>,
    options?: { readonly canonicalOrder?: boolean },
): Uint8Array<ArrayBuffer> {
    const entries: WorkerPackedClaimsEntry[] = [];
    const preserveOrder = options?.canonicalOrder !== true;
    for (const [file, claims] of claimsByFile) {
        if (claims.length === 0) {
            entries.push([file, []]);
            continue;
        }
        const packed = packCompactResolutionClaims(file, claims, { preserveOrder });
        entries.push([file, packed ?? claims]);
    }
    return TEXT_ENCODER.encode(JSON.stringify(entries));
}

/**
 * Decodes a `Uint8Array` produced by `encodeWorkerClaimsMap` into compact
 * per-file tables without materializing JS `ResolutionClaim` objects.
 */
export function decodeWorkerClaimsTables(
    bytes: Uint8Array,
): Map<string, CompactResolutionClaimsTable | readonly ResolutionClaim[]> {
    const parsed = JSON.parse(TEXT_DECODER.decode(bytes)) as readonly WorkerPackedClaimsEntry[];
    const result = new Map<string, CompactResolutionClaimsTable | readonly ResolutionClaim[]>();
    for (const [file, payload] of parsed) {
        result.set(file, payload);
    }
    return result;
}

/**
 * Decodes a `Uint8Array` produced by `encodeWorkerClaimsMap` back into exact
 * `ResolutionClaim[]` lists per file.
 */
export function decodeWorkerClaimsMap(bytes: Uint8Array): Map<string, readonly ResolutionClaim[]> {
    const parsed = decodeWorkerClaimsTables(bytes);
    const claimsByFile = new Map<string, readonly ResolutionClaim[]>();
    for (const [file, payload] of parsed) {
        if (Array.isArray(payload)) {
            claimsByFile.set(file, payload);
        } else {
            const unpacked = unpackCompactResolutionClaims(file, payload, { validateClaims: false });
            if (!unpacked) {
                throw new Error(`Invalid packed worker resolution claims for '${file}'.`);
            }
            claimsByFile.set(file, unpacked);
        }
    }
    return claimsByFile;
}

/**
 * Extracts only `decision === 'resolved' && relationshipType === 'CALLS'`
 * claims from a compact table so central admission can run without expanding
 * unsupported, unresolved, ambiguous, or JSX claims into JS objects.
 */
export function extractResolvedCallClaimsFromCompactTable(
    filePath: string,
    table: CompactResolutionClaimsTable,
): ResolutionClaim[] {
    const strings = table.d;
    const rows = table.r;
    const resolvedIdx = strings.indexOf('resolved');
    const callsIdx = strings.indexOf('CALLS');
    if (resolvedIdx < 0 || callsIdx < 0) return [];

    const filteredRows: CompactResolutionClaimRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row[0] === COMPACT_TAG_GENERAL && row[19] === resolvedIdx && row[20] === callsIdx) {
            filteredRows.push(row);
        }
    }
    if (filteredRows.length === 0) return [];
    const unpacked = unpackCompactResolutionClaims(
        filePath,
        { v: table.v, d: strings, r: filteredRows },
        { validateClaims: false },
    );
    if (!unpacked) {
        throw new Error(`Invalid packed resolution claims for '${filePath}'.`);
    }
    return unpacked;
}

/**
 * Extracts resolution-claim locator keys (`s\0`, `i\0`, `n\0`) directly from a
 * compact table without allocating `ResolutionClaim` objects.
 */
export function shardClaimKeysFromCompactTable(table: CompactResolutionClaimsTable): string[] {
    const strings = table.d;
    const rows = table.r;
    const keys = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row[0] === COMPACT_TAG_UNSUPPORTED) {
            const sourceId = row[4];
            if (sourceId >= 0) keys.add(`s\0${strings[sourceId]!}`);
            continue;
        }
        const sourceId = row[4];
        const targetId = row[5];
        const targetSym = row[6];
        if (sourceId >= 0) keys.add(`s\0${strings[sourceId]!}`);
        if (targetId >= 0) keys.add(`i\0${strings[targetId]!}`);
        if (targetSym >= 0) keys.add(`n\0${strings[targetSym]!}`);
        const candidates = row[18];
        if (candidates !== 0) {
            for (let c = 0; c < candidates.length; c += 1) {
                const cand = candidates[c]!;
                if (cand[9] >= 0) keys.add(`i\0${strings[cand[9]]!}`);
                if (cand[8] >= 0) keys.add(`n\0${strings[cand[8]]!}`);
            }
        }
    }
    return [...keys];
}

/**
 * Extracts target file paths from `dependencyKeys` inside a compact table,
 * matching `delta-dependencies.ts` without unpacking claims.
 */
export function dependencyTargetFilesFromCompactTable(table: CompactResolutionClaimsTable): string[] {
    const strings = table.d;
    const rows = table.r;
    const files = new Set<string>();
    const recordKey = (key: string): void => {
        const trimmed = key.startsWith('typescript-target:') ? key.slice('typescript-target:'.length) : key;
        const colon = trimmed.indexOf(':');
        if (colon > 0) files.add(trimmed.slice(0, colon));
    };
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row[0] === COMPACT_TAG_UNSUPPORTED) {
            recordKey(strings[row[17]]!);
            continue;
        }
        const deps = row[23];
        if (deps !== 0) {
            for (let k = 0; k < deps.length; k += 1) {
                recordKey(strings[deps[k]!]!);
            }
        }
    }
    return [...files];
}

export function compactTableHasDependencyPrefix(
    table: CompactResolutionClaimsTable,
    prefix: string,
): boolean {
    const strings = table.d;
    const rows = table.r;
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row[0] === COMPACT_TAG_UNSUPPORTED) {
            if (strings[row[17]]!.startsWith(prefix)) return true;
            continue;
        }
        const deps = row[23];
        if (deps !== 0) {
            for (let k = 0; k < deps.length; k += 1) {
                if (strings[deps[k]!]!.startsWith(prefix)) return true;
            }
        }
    }
    return false;
}

export function compactTableMatchesChangedFiles(
    table: CompactResolutionClaimsTable,
    changedFiles: ReadonlySet<string>,
    changedPrefixes?: readonly string[],
): boolean {
    const strings = table.d;
    const rows = table.r;
    const matches = (dependencyKey: string): boolean => {
        if (changedPrefixes) {
            return changedPrefixes.some((prefix) => dependencyKey.startsWith(prefix));
        }
        const colon = dependencyKey.indexOf(':');
        return colon > 0 && changedFiles.has(dependencyKey.slice(0, colon));
    };
    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row[0] === COMPACT_TAG_UNSUPPORTED) {
            if (matches(strings[row[17]]!)) return true;
            continue;
        }
        const deps = row[23];
        if (deps !== 0) {
            for (let k = 0; k < deps.length; k += 1) {
                if (matches(strings[deps[k]!]!)) return true;
            }
        }
    }
    return false;
}

const packedClaimsByEvidence = new WeakMap<RelationshipAnalysisEvidence, {
    readonly file: string;
    readonly table: CompactResolutionClaimsTable;
}>();

export function attachPackedResolutionClaims(
    evidence: RelationshipAnalysisEvidence,
    file: string,
    table: CompactResolutionClaimsTable,
): void {
    packedClaimsByEvidence.set(evidence, { file, table });
}

export function getPackedResolutionClaims(
    evidence: RelationshipAnalysisEvidence | undefined,
): { readonly file: string; readonly table: CompactResolutionClaimsTable } | undefined {
    return evidence ? packedClaimsByEvidence.get(evidence) : undefined;
}

export function materializeResolutionClaims(
    evidence: RelationshipAnalysisEvidence | undefined,
): readonly ResolutionClaim[] | undefined {
    if (!evidence) return undefined;
    if (evidence.resolutionClaims !== undefined) return evidence.resolutionClaims;
    const packed = packedClaimsByEvidence.get(evidence);
    if (!packed) return undefined;
    return unpackCompactResolutionClaims(packed.file, packed.table, { validateClaims: false });
}
