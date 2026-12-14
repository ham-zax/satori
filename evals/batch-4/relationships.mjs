// Gate 2 task definitions and the original six-call, 32 KiB visible-response grader.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scoreEvidenceTrajectory } from '../agent-discovery/ergonomics-scorer.mjs';
import { withFixture, withSession } from './session.mjs';

const launcher = process.argv[2];
assert.ok(launcher, 'Usage: node evals/batch-4/relationships.mjs LAUNCHER');
const PIN_COMMIT = "8cf13ef142dd83c5fca251c3af885d4b33b70e3c";
const MAX_CALLS = 6;
const MAX_VISIBLE_BYTES = 32_768;
await withFixture(PIN_COMMIT, run);

async function run(REPO_TARGET) {
    const evalTasksV4 = JSON.parse(fs.readFileSync(path.join(REPO_TARGET, "evals/agent-discovery/evaluator-tasks.json"), "utf8")).tasks;
    const evalTasksExp = JSON.parse(fs.readFileSync(path.join(REPO_TARGET, "evals/agent-discovery/evaluator-tasks-exploratory.json"), "utf8")).tasks;

    const knownExactTask = structuredClone(evalTasksV4.find((t) => t.id === "known-exact-target"));
    knownExactTask.expected.ownerSpan = { startLine: 224, endLine: 697 };
    const unknownFreshnessTask = structuredClone(evalTasksV4.find((t) => t.id === "unknown-freshness-reuse"));
    const knownSmallTask = structuredClone(evalTasksExp.find((t) => t.id === "known-exact-small-target"));
    knownSmallTask.expected.ownerSpan = { startLine: 316, endLine: 371 };

    const TASKS = [
        {
            id: "known-exact-target",
            category: "exact_source_plus_rel_large",
            satoriQuery: knownExactTask.satoriQuery,
            prompt: knownExactTask.prompt,
            scorerTask: knownExactTask,
        },
        {
            id: "known-exact-small-target",
            category: "exact_source_plus_rel_small",
            satoriQuery: knownSmallTask.satoriQuery,
            prompt: knownSmallTask.prompt,
            scorerTask: knownSmallTask,
        },
        {
            id: "source-only-identical-bare",
            category: "source_only_ambiguous_pair",
            satoriQuery: "runExactRegistryFastPath",
            prompt: "Locate the production definition of `runExactRegistryFastPath` and report its complete 1-based inclusive source span. Explain its eligibility check, navigation authority guard, exact registry lookup, and why handled hits bypass semantic passes and reranking.",
            scorerTask: {
                id: "source-only-identical-bare",
                expected: {
                    ownerFile: knownExactTask.expected.ownerFile,
                    ownerSymbol: knownExactTask.expected.ownerSymbol,
                    ownerSpan: knownExactTask.expected.ownerSpan,
                    requiredStatements: [
                        { id: "owner_definition", patterns: ["runExactRegistryFastPath"] },
                        { id: "checks_eligibility", patterns: ["isExactRegistryEligible(input, host)"] },
                        { id: "requires_navigation_authority", patterns: ['input.navigationAuthority !== "valid"'] },
                        { id: "exact_match_resolver", patterns: ["findExactRegistryMatch("] },
                        { id: "avoids_semantic_and_rerank", patterns: ["semanticPassesUsed: []", "rerankApplied: false"] },
                    ],
                    requiredRelations: [],
                },
            },
        },
        {
            id: "source-only-buildRerankInput",
            category: "source_only_medium",
            satoriQuery: "buildRerankInput",
            prompt: "Locate the production definition of `buildRerankInput`, report its complete 1-based inclusive source span, and explain how it selects rerank candidates and enforces the input byte budget.",
            scorerTask: {
                id: "source-only-buildRerankInput",
                expected: {
                    ownerFile: "packages/mcp/src/core/search-rerank-execution.ts",
                    ownerSymbol: "buildRerankInput",
                    ownerSpan: { startLine: 189, endLine: 426 },
                    requiredStatements: [
                        { id: "owner_definition", patterns: ["buildRerankInput"] },
                        { id: "selects_candidates", patterns: ["selectRerankCandidates("] },
                        { id: "input_byte_budget", patterns: ["SEARCH_RERANK_INPUT_MAX_UTF8_BYTES"] },
                    ],
                    requiredRelations: [],
                },
            },
        },
        {
            id: "caller-only-explicit",
            category: "caller_only_intent",
            satoriQuery: "callers of projectCallGraphEvidence",
            expectedB2TargetFile: "packages/mcp/src/core/call-graph-evidence-projection.ts",
            expectedB2Direction: "callers",
            prompt: "Identify one production caller that invokes `projectCallGraphEvidence`.",
            scorerTask: {
                id: "caller-only-explicit",
                expected: {
                    ownerFile: "packages/mcp/src/core/call-graph-evidence-projection.ts",
                    ownerSymbol: "projectCallGraphEvidence",
                    ownerSpan: null,
                    requiredStatements: [],
                    requiredRelations: [
                        { relation: "caller", symbol: "executeCallGraph", file: "packages/mcp/src/core/navigation-handlers.ts" },
                    ],
                },
            },
        },
        {
            id: "callee-only-explicit",
            category: "callee_only_intent",
            satoriQuery: "what does projectCallGraphEvidence call",
            expectedB2TargetFile: "packages/mcp/src/core/call-graph-evidence-projection.ts",
            expectedB2Direction: "callees",
            prompt: "Identify the cross-file callee that `projectCallGraphEvidence` calls to serialize canonical JSON.",
            scorerTask: {
                id: "callee-only-explicit",
                expected: {
                    ownerFile: "packages/mcp/src/core/call-graph-evidence-projection.ts",
                    ownerSymbol: "projectCallGraphEvidence",
                    ownerSpan: null,
                    requiredStatements: [],
                    requiredRelations: [
                        { relation: "callee", symbol: "serializeCanonicalJson", file: "packages/mcp/src/core/canonical-json.ts" },
                    ],
                },
            },
        },
        {
            id: "same-file-relationships",
            category: "same_file_rel",
            satoriQuery: "probeRepositoryScale",
            prompt: "Locate `probeRepositoryScale`, report its complete source span, and identify its same-file caller `evaluateAutoIndexPolicy` and same-file callee `readGitInfoExcludeSync`.",
            scorerTask: {
                id: "same-file-relationships",
                expected: {
                    ownerFile: "packages/mcp/src/core/auto-index-policy.ts",
                    ownerSymbol: "probeRepositoryScale",
                    ownerSpan: { startLine: 184, endLine: 363 },
                    requiredStatements: [
                        { id: "owner_definition", patterns: ["probeRepositoryScale"] },
                        { id: "reads_git_exclude", patterns: ["readGitInfoExcludeSync("] },
                    ],
                    requiredRelations: [
                        { relation: "caller", symbol: "evaluateAutoIndexPolicy", file: "packages/mcp/src/core/auto-index-policy.ts" },
                        { relation: "callee", symbol: "readGitInfoExcludeSync", file: "packages/mcp/src/core/auto-index-policy.ts" },
                    ],
                },
            },
        },
        {
            id: "high-fanout-and-tests",
            category: "high_fanout_tests",
            satoriQuery: "who calls createSessionWorkspacePolicy tests",
            expectedB2TargetFile: "packages/mcp/src/core/session-workspace-policy.ts",
            expectedB2Direction: "callers",
            prompt: "Locate `createSessionWorkspacePolicy` and identify one production caller and its test callers.",
            scorerTask: {
                id: "high-fanout-and-tests",
                expected: {
                    ownerFile: "packages/mcp/src/core/session-workspace-policy.ts",
                    ownerSymbol: "createSessionWorkspacePolicy",
                    ownerSpan: null,
                    requiredStatements: [],
                    requiredRelations: [
                        { relation: "caller", symbol: "openSession", file: "packages/mcp/src/server/native-runtime-engine.ts" },
                    ],
                },
            },
        },
        {
            id: "unknown-freshness-reuse",
            category: "wrong_first_owner",
            satoriQuery: unknownFreshnessTask.satoriQuery,
            prompt: unknownFreshnessTask.prompt,
            scorerTask: unknownFreshnessTask,
        },
        {
            id: "ambiguous-symbol",
            category: "ambiguous_symbol",
            satoriQuery: "isPathWithin",
            prompt: "Locate the production definitions of `isPathWithin`.",
            scorerTask: null,
        },
        {
            id: "oversized-symbol",
            category: "oversized_symbol",
            satoriQuery: "executeSearchAttempt",
            prompt: "Locate `executeSearchAttempt` and inspect its beginning and continuation.",
            scorerTask: null,
        },
        {
            id: "debug-full-mode",
            category: "debug_full",
            satoriQuery: "projectCallGraphEvidence",
            debugMode: "full",
            prompt: "Locate `projectCallGraphEvidence` with full debug telemetry.",
            scorerTask: null,
        },
    ];

    function truncateUtf8(str, maxBytes = MAX_VISIBLE_BYTES) {
        const buf = Buffer.from(str, "utf8");
        if (buf.length <= maxBytes) return { text: str, visibleBytes: buf.length, rawBytes: buf.length, truncated: false };
        const sliced = buf.subarray(0, maxBytes).toString("utf8");
        return { text: sliced, visibleBytes: Buffer.byteLength(sliced, "utf8"), rawBytes: buf.length, truncated: true };
    }

    function analyzePublicPrompt(prompt) {
        const needsFullBody = /\b(definition|body|implementation|span|explain|role|handles|locate|beginning|continuation|checks|guard|selects|caps|debug)\b/i.test(prompt);
        const mentionsCaller = /\b(caller|callers|invokes|who calls)\b/i.test(prompt);
        const mentionsCallee = /\b(callee|callees|what does .+ call|helper|callback|invoked by)\b/i.test(prompt);
        const mentionsTests = /\b(test callers|test coverage|tests)\b/i.test(prompt);
        const needsRelations = mentionsCaller || mentionsCallee || mentionsTests || /\b(references|usage)\b/i.test(prompt);
        let direction = "both";
        if ((mentionsCaller || mentionsTests) && !mentionsCallee) direction = "callers";
        else if (mentionsCallee && !mentionsCaller && !mentionsTests) direction = "callees";
        return { needsFullBody, needsRelations, direction, mentionsTests };
    }

    function isCallContextOnlyReadAction(action) {
        return action?.tool === "read_file"
            && action.args?.open_symbol?.context?.preset === "call_context"
            && action.args?.open_symbol?.context?.include?.source === false;
    }

    function spanCovered(ranges, startLine, endLine) {
        if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || ranges.length === 0) return false;
        const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
        let reach = null;
        for (const [s, e] of sorted) {
            if (reach === null) {
                if (s > startLine) return false;
                reach = e;
            } else {
                if (s > reach + 1) return false;
                if (e > reach) reach = e;
            }
            if (reach >= endLine) return true;
        }
        return false;
    }

    function firstUncoveredLine(ranges, startLine, endLine) {
        const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
        let cur = startLine;
        for (const [s, e] of sorted) {
            if (e < cur) continue;
            if (s > cur) return cur;
            cur = e + 1;
            if (cur > endLine) return null;
        }
        return cur <= endLine ? cur : null;
    }

    function updateCoveredRanges(res, targetFile, ranges) {
        const p = res.parsed;
        if (p && typeof p === "object") {
            if (p.hydratedExactSource?.file === targetFile && p.hydratedExactSource.returnedSpan) {
                ranges.push([p.hydratedExactSource.returnedSpan.startLine, p.hydratedExactSource.returnedSpan.endLine]);
            }
            for (const r of p.results ?? []) {
                if (r?.sourceExcerpt?.file === targetFile && r.sourceExcerpt.returnedSpan) {
                    ranges.push([r.sourceExcerpt.returnedSpan.startLine, r.sourceExcerpt.returnedSpan.endLine]);
                }
            }
            if (p.kind === "symbol_context" && p.symbol?.file === targetFile) {
                for (const ex of p.source?.excerpts ?? []) {
                    if (Number.isInteger(ex?.startLine) && typeof ex?.content === "string") {
                        ranges.push([ex.startLine, ex.startLine + ex.content.split(/\r\n|\n|\r/).length - 1]);
                    }
                }
            }
            return;
        }
        if (res.name === "read_file" && String(res.args?.path ?? "").replace(/\\/g, "/").endsWith(targetFile)) {
            const header = /^# .+?:(\d+)-(\d+)/m.exec(res.rawText);
            if (header) { ranges.push([Number(header[1]), Number(header[2])]); return; }
            let minL = Infinity, maxL = -Infinity;
            for (const line of res.rawText.split(/\r\n|\n|\r/)) {
                const m = /^\s*(\d+)[:|]/.exec(line);
                if (m) { const n = Number(m[1]); if (n < minL) minL = n; if (n > maxL) maxL = n; }
            }
            if (minL <= maxL) { ranges.push([minL, maxL]); return; }
            if (Number.isInteger(res.args?.start_line) && res.args.start_line >= 1 && res.rawText.length > 0 && !res.isError) {
                const sL = res.args.start_line;
                const nL = res.rawText.replace(/\r?\n$/, "").split(/\r\n|\n|\r/).length;
                const eL = Number.isInteger(res.args?.end_line) ? Math.min(res.args.end_line, sL + nL - 1) : (sL + nL - 1);
                if (eL >= sL) ranges.push([sL, eL]);
            }
        }
    }

    /** Recognizes production B3 `hints.relationshipCoverage` + `nodes`/`edges` attachment. */
    function attachedRelationshipsSufficient(c1, promptInfo) {
        if (!c1 || typeof c1 !== "object") return false;
        const cov = c1.hints?.relationshipCoverage;
        if (!cov || !cov.counts || !Array.isArray(c1.edges)) return false;
        const dir = cov.direction ?? "both";
        if (!(dir === "both" || dir === promptInfo.direction)) return false;
        if (cov.counts.truncated || cov.counts.dirtyPeersOmitted > 0 || cov.counts.scopeFilteredOmitted > 0) return false;
        if (promptInfo.mentionsTests && cov.counts.testCallersOmitted > 0) return false;
        if (c1.recommendedNextAction?.tool === "call_graph") return false;
        return c1.edges.length > 0 || (Array.isArray(c1.testReferences) && c1.testReferences.length > 0);
    }

    function evaluateRawVerifiedCoverage(task, callRecords) {
        if (!task.scorerTask?.expected) return null;
        const exp = task.scorerTask.expected;
        const ownerFile = exp.ownerFile;
        const ownerSpan = exp.ownerSpan;
        const requiredStatements = exp.requiredStatements
            ?? (task.id === "known-exact-target" ? [
                { id: "owner_definition", patterns: ["runExactRegistryFastPath"] },
                { id: "checks_eligibility", patterns: ["isExactRegistryEligible(input, host)"] },
                { id: "requires_navigation_authority", patterns: ['input.navigationAuthority !== "valid"'] },
                { id: "exact_match_resolver", patterns: ["findExactRegistryMatch("] },
                { id: "avoids_semantic_and_rerank", patterns: ["semanticPassesUsed: []", "rerankApplied: false"] },
            ] : task.id === "known-exact-small-target" ? [
                { id: "owner_definition", patterns: ["projectCallGraphEvidence"] },
                { id: "returns_unchanged_when_not_ok", patterns: ['if (payload.status !== "ok") return payload;'] },
                { id: "clamps_page_size_to_50", patterns: ["Math.min(50, Math.floor(request.limit))"] },
                { id: "requires_symbol_id_for_paging", patterns: ["!payload.symbolRef.symbolId", "InvalidCallGraphEvidenceContinuationError"] },
                { id: "binds_scope_and_parses_cursor", patterns: ["serializeCanonicalJson(", "parseCursor("] },
            ] : task.id === "unknown-freshness-reuse" ? [
                { id: "owner_definition", patterns: ["runSearchFrontDoor"] },
                { id: "serves_previous_generation_during_sync", patterns: ["servePreviousGeneration", "served_previous_generation"] },
                { id: "freshness_blocked_stops_before_second_proof", patterns: ["buildFreshnessBlockedSearchPayload", "skipped_requires_reindex"] },
                { id: "second_readiness_proof_after_freshness", patterns: ["preparePostFreshnessTrackedRootRead("] },
                { id: "stable_root_identity_guard", patterns: ["Tracked root identity changed during search freshness validation."] },
            ] : []);
        const requiredRelations = exp.requiredRelations ?? [];
        const diskCache = new Map();
        const readDisk = (rel) => {
            if (!diskCache.has(rel)) {
                const p = path.join(REPO_TARGET, rel);
                diskCache.set(rel, fs.existsSync(p) ? fs.readFileSync(p, "utf8").split(/\r\n|\n|\r/) : []);
            }
            return diskCache.get(rel);
        };
        const coveredRanges = [];
        let ownerSourceText = "";
        const satStmt = new Set();
        const satRel = new Set();
        let ownerSpanOk = !ownerSpan;
        let firstSuffCall = null;
        const totalReqs = requiredStatements.length + requiredRelations.length + (ownerSpan ? 1 : 0);

        for (let idx = 0; idx < callRecords.length; idx++) {
            const rec = callRecords[idx];
            let parsed = null;
            try { parsed = JSON.parse(rec.visibleText); } catch { /* Clipped JSON cannot establish structured coverage. */ }
            if (parsed && typeof parsed === "object") {
                if (parsed.hydratedExactSource?.file === ownerFile && typeof parsed.hydratedExactSource.content === "string") {
                    ownerSourceText += "\n" + parsed.hydratedExactSource.content;
                    if (parsed.hydratedExactSource.returnedSpan) coveredRanges.push([parsed.hydratedExactSource.returnedSpan.startLine, parsed.hydratedExactSource.returnedSpan.endLine]);
                }
                for (const r of parsed.results ?? []) {
                    if (r?.sourceExcerpt?.file === ownerFile && typeof r.sourceExcerpt.content === "string") {
                        ownerSourceText += "\n" + r.sourceExcerpt.content;
                        if (r.sourceExcerpt.returnedSpan) coveredRanges.push([r.sourceExcerpt.returnedSpan.startLine, r.sourceExcerpt.returnedSpan.endLine]);
                    }
                }
                if (parsed.kind === "symbol_context" && parsed.symbol?.file === ownerFile) {
                    for (const ex of parsed.source?.excerpts ?? []) {
                        if (typeof ex?.content === "string" && Number.isInteger(ex?.startLine)) {
                            ownerSourceText += "\n" + ex.content;
                            coveredRanges.push([ex.startLine, ex.startLine + ex.content.split(/\r\n|\n|\r/).length - 1]);
                        }
                    }
                }
            } else if (rec.tool === "read_file" && String(rec.args?.path ?? "").replace(/\\/g, "/").endsWith(ownerFile)) {
                ownerSourceText += "\n" + rec.visibleText;
                const header = /^# .+?:(\d+)-(\d+)/m.exec(rec.visibleText);
                if (header) coveredRanges.push([Number(header[1]), Number(header[2])]);
                else if (Number.isInteger(rec.args?.start_line) && rec.visibleText.length > 0 && !rec.isError) {
                    const sL = rec.args.start_line;
                    const nL = rec.visibleText.replace(/\r?\n$/, "").split(/\r\n|\n|\r/).length;
                    const eL = Number.isInteger(rec.args?.end_line) ? Math.min(rec.args.end_line, sL + nL - 1) : (sL + nL - 1);
                    if (eL >= sL) coveredRanges.push([sL, eL]);
                }
            }
            if (ownerSpan && spanCovered(coveredRanges, ownerSpan.startLine, ownerSpan.endLine)) ownerSpanOk = true;
            for (const st of requiredStatements) {
                if (!satStmt.has(st.id) && st.patterns.every((pat) => ownerSourceText.includes(pat))) satStmt.add(st.id);
            }
            const verifyOnDisk = (siteFile, siteLine, expectedSym) => {
                if (!siteFile || !Number.isInteger(siteLine) || siteLine < 1) return false;
                const lines = readDisk(siteFile);
                return lines.slice(Math.max(0, siteLine - 2), Math.min(lines.length, siteLine + 2)).join("\n").includes(expectedSym);
            };
            for (const rel of requiredRelations) {
                const key = `${rel.relation}:${rel.symbol}`;
                if (satRel.has(key) || !parsed || typeof parsed !== "object") continue;
                const isCaller = rel.relation === "caller";
                const expectedSiteFile = isCaller ? rel.file : ownerFile;
                const expectedMention = isCaller ? exp.ownerSymbol : rel.symbol;
                const nodeById = new Map((parsed.nodes ?? []).map((n) => [n.symbolId, n]));
                for (const e of parsed.edges ?? []) {
                    if (e.siteProvenance === "symbol_start_fallback") continue;
                    const src = nodeById.get(e.srcSymbolId);
                    const dst = nodeById.get(e.dstSymbolId);
                    const peer = isCaller ? src : dst;
                    const tgt = isCaller ? dst : src;
                    if (!peer || !tgt) continue;
                    if (String(peer.symbolLabel ?? "").includes(rel.symbol)
                        && String(tgt.symbolLabel ?? "").includes(exp.ownerSymbol)
                        && peer.file === rel.file && tgt.file === ownerFile
                        && e.site?.file === expectedSiteFile && verifyOnDisk(e.site.file, e.site.startLine, expectedMention)) {
                        satRel.add(key);
                        break;
                    }
                }
                if (!satRel.has(key) && parsed.kind === "symbol_context" && parsed.symbol?.file === ownerFile) {
                    const sec = isCaller ? parsed.relationships?.callers : parsed.relationships?.callees;
                    for (const item of sec?.items ?? []) {
                        if (String(item.symbolLabel ?? item.name ?? "").includes(rel.symbol) && (item.file === rel.file || !item.file)) {
                            if ((item.sites?.items ?? []).some((s) => s.file === expectedSiteFile && verifyOnDisk(s.file, s.startLine ?? s.line, expectedMention))) {
                                satRel.add(key);
                                break;
                            }
                        }
                    }
                }
            }
            const now = satStmt.size + satRel.size + (ownerSpan && ownerSpanOk ? 1 : 0);
            if (totalReqs > 0 && now === totalReqs && firstSuffCall === null) firstSuffCall = idx + 1;
        }
        const missing = [];
        if (ownerSpan && !ownerSpanOk) missing.push("owner_span");
        for (const st of requiredStatements) if (!satStmt.has(st.id)) missing.push(`statement:${st.id}`);
        for (const rel of requiredRelations) if (!satRel.has(`${rel.relation}:${rel.symbol}`)) missing.push(`relation:${rel.relation}:${rel.symbol}`);
        return {
            sufficient: missing.length === 0 && totalReqs > 0,
            firstSufficientCall: firstSuffCall,
            satisfiedCount: satStmt.size + satRel.size + (ownerSpan && ownerSpanOk ? 1 : 0),
            totalRequired: totalReqs,
            missing,
        };
    }

    async function runTrajectory(client, task) {
        const promptInfo = analyzePublicPrompt(task.prompt);
        const callRecords = [];
        const seenSigs = new Set();
        const coveredRanges = [];

        const execCall = async (tool, toolArgs) => {
            seenSigs.add(`${tool}:${JSON.stringify(toolArgs)}`);
            const res = await client.callTool(tool, toolArgs);
            const trunc = truncateUtf8(res.rawText, MAX_VISIBLE_BYTES);
            const rec = {
                index: callRecords.length + 1,
                tool, args: toolArgs,
                dispatchedAtMs: res.dispatchedAtMs, visibleAtMs: res.visibleAtMs,
                elapsedMs: res.elapsedMs,
                rawBytes: trunc.rawBytes, visibleBytes: trunc.visibleBytes, visibleTruncated: trunc.truncated,
                visibleText: trunc.text, isError: res.isError,
                status: res.parsed?.status ?? (res.isError ? "error" : "text"),
                parsed: res.parsed,
            };
            callRecords.push(rec);
            return { res, rec };
        };

        const call1Args = {
            path: REPO_TARGET, query: task.satoriQuery, scope: "runtime", resultMode: "grouped",
            ...(task.debugMode ? { debugMode: task.debugMode } : {}),
        };
        const { res: res1 } = await execCall("search_codebase", call1Args);
        const c1 = res1.parsed;
        const top = c1?.results?.[0];
        const targetFile = top?.target?.file ?? null;
        const targetSpan = top?.target?.span ?? null;
        if (targetFile) updateCoveredRanges(res1, targetFile, coveredRanges);

        // Check B2 action target & direction preservation
        const recAction = c1?.recommendedNextAction ?? null;
        let b2Check = null;
        if (task.expectedB2TargetFile) {
            const covTarget = c1?.hints?.relationshipCoverage?.target;
            b2Check = {
                recommendedTool: recAction?.tool ?? null,
                recommendedTargetFile: recAction?.args?.symbolRef?.file ?? null,
                recommendedDirection: recAction?.args?.direction ?? null,
                recommendedResultIndex: recAction?.resultIndex ?? null,
                attachedTargetFile: covTarget?.file ?? null,
                attachedDirection: c1?.hints?.relationshipCoverage?.direction ?? null,
                topResultFile: top?.target?.file ?? null,
                targetOffPageFromTop: top?.target?.file !== task.expectedB2TargetFile,
            };
        }

        let graphTargetRef = null;
        if (recAction?.tool === "call_graph" && recAction.args?.symbolRef?.symbolId) {
            graphTargetRef = recAction.args.symbolRef;
        } else if (top?.target?.symbolId && top.navigation?.graph === "ready") {
            graphTargetRef = { file: top.target.file, symbolId: top.target.symbolId, span: top.target.span };
        }

        const isAmbiguousMultiHit = (c1?.results?.length ?? 0) > 1
            && !promptInfo.needsRelations && !c1?.hydratedExactSource && !top?.sourceExcerpt?.truncated
            && recAction?.tool !== "read_file";
        let sourceComplete = !promptInfo.needsFullBody || isAmbiguousMultiHit
            || Boolean(c1?.hydratedExactSource && !c1.hydratedExactSource.truncated)
            || Boolean(top?.sourceExcerpt && !top.sourceExcerpt.truncated)
            || (targetSpan ? spanCovered(coveredRanges, targetSpan.startLine, targetSpan.endLine) : true);
        let relationsComplete = !promptInfo.needsRelations || attachedRelationshipsSufficient(c1, promptInfo);

        const targetLines = targetSpan ? (targetSpan.endLine - targetSpan.startLine + 1) : 0;
        const maxBodyReads = targetLines > 600 ? 1 : 4;
        let bodyReadsDone = 0;
        let pendingAction = recAction;

        while (callRecords.length < MAX_CALLS) {
            if (sourceComplete && relationsComplete) break;
            let nextTool = null, nextArgs = null;
            if (pendingAction?.tool && pendingAction.args) {
                const sig = `${pendingAction.tool}:${JSON.stringify(pendingAction.args)}`;
                const isCallCtx = isCallContextOnlyReadAction(pendingAction);
                const relevant = (pendingAction.tool === "read_file" && !isCallCtx && !sourceComplete && bodyReadsDone < maxBodyReads)
                    || (isCallCtx && promptInfo.needsRelations && !relationsComplete)
                    || (pendingAction.tool === "call_graph" && promptInfo.needsRelations && !relationsComplete);
                if (relevant && !seenSigs.has(sig)) { nextTool = pendingAction.tool; nextArgs = pendingAction.args; }
            }
            if (!nextTool && !sourceComplete && targetFile && targetSpan && bodyReadsDone < maxBodyReads) {
                const nextLine = firstUncoveredLine(coveredRanges, targetSpan.startLine, targetSpan.endLine);
                if (nextLine !== null) {
                    const a = { path: path.join(REPO_TARGET, targetFile), start_line: nextLine, end_line: Math.min(targetSpan.endLine, nextLine + 249) };
                    if (!seenSigs.has(`read_file:${JSON.stringify(a)}`)) { nextTool = "read_file"; nextArgs = a; }
                }
            }
            if (!nextTool && promptInfo.needsRelations && !relationsComplete && graphTargetRef) {
                const a = { path: REPO_TARGET, symbolRef: graphTargetRef, direction: promptInfo.direction, depth: 1, limit: 20 };
                if (!seenSigs.has(`call_graph:${JSON.stringify(a)}`)) { nextTool = "call_graph"; nextArgs = a; }
            }
            if (!nextTool) break;
            const { res } = await execCall(nextTool, nextArgs);
            const wasCallCtx = nextTool === "read_file" && nextArgs?.open_symbol?.context?.preset === "call_context";
            if (nextTool === "read_file" && !wasCallCtx) {
                bodyReadsDone += 1;
                if (targetFile) updateCoveredRanges(res, targetFile, coveredRanges);
                if ((targetSpan && spanCovered(coveredRanges, targetSpan.startLine, targetSpan.endLine)) || bodyReadsDone >= maxBodyReads) {
                    sourceComplete = true;
                }
            }
            if (nextTool === "call_graph" || wasCallCtx) relationsComplete = true;
            pendingAction = res.parsed?.recommendedNextAction ?? null;
        }

        let scorerResult = null;
        if (task.scorerTask) {
            const scorerTools = callRecords.map((r) => ({
                index: r.index, tool: `satori_${r.tool}`, input: r.args, output: r.visibleText,
                dispatchedAtMs: r.dispatchedAtMs, visibleAtMs: r.visibleAtMs,
            }));
            const scored = scoreEvidenceTrajectory({
                repoRoot: REPO_TARGET, task: task.scorerTask, tools: scorerTools,
                fixtureRevision: PIN_COMMIT, expectedFixtureRevision: PIN_COMMIT,
            });
            scorerResult = {
                sufficient: scored.firstSufficientEvidenceCall !== null,
                firstSufficientCall: scored.firstSufficientEvidenceCall,
                deliveredCount: scored.deliveredRequirements.length,
                missing: scored.missingRequirements.map((m) => `${m.kind}:${m.id}`),
            };
        }
        const rawVerified = evaluateRawVerifiedCoverage(task, callRecords);
        const rankingSignature = (c1?.results ?? []).map((r) => `${r.target?.file}:${r.target?.symbolId}`);
        const totalElapsedMs = Number(callRecords.reduce((a, r) => a + r.elapsedMs, 0).toFixed(2));
        const totalVisibleBytes = callRecords.reduce((a, r) => a + r.visibleBytes, 0);
        const timeToRawSuffMs = rawVerified?.firstSufficientCall
            ? Number(callRecords.slice(0, rawVerified.firstSufficientCall).reduce((a, r) => a + r.elapsedMs, 0).toFixed(2))
            : null;
        const timeToScorerSuffMs = scorerResult?.firstSufficientCall
            ? Number(callRecords.slice(0, scorerResult.firstSufficientCall).reduce((a, r) => a + r.elapsedMs, 0).toFixed(2))
            : null;

        return {
            taskId: task.id, category: task.category,
            calls: callRecords.length, toolsUsed: callRecords.map((r) => r.tool),
            call1Ms: callRecords[0].elapsedMs, call1Bytes: callRecords[0].visibleBytes,
            totalElapsedMs, timeToRawSuffMs, timeToScorerSuffMs,
            totalVisibleBytes, anyClipped: callRecords.some((r) => r.visibleTruncated),
            attachedEdges: Array.isArray(c1?.edges) ? c1.edges.length : 0,
            attachedTests: Array.isArray(c1?.testReferences) ? c1.testReferences.length : 0,
            hasRelCoverage: Boolean(c1?.hints?.relationshipCoverage),
            relCoverage: c1?.hints?.relationshipCoverage ?? null,
            b2Check,
            rankingSignature,
            scorerResult,
            rawVerified,
        };
    }

    assert.equal(TASKS.length, 12);
    await withSession(launcher, REPO_TARGET, async session => {
        const client = {
            async callTool(name, args) {
                const result = await session.call(name, args);
                return {
                    ...result, name, args, parsed: result.json, rawText: result.text,
                    elapsedMs: result.visibleAtMs - result.dispatchedAtMs,
                };
            },
        };
        const rows = [];
        for (const task of TASKS) rows.push(await runTrajectory(client, task));
        console.log(JSON.stringify({ revision: PIN_COMMIT, launcherSha256: session.launcherSha256, rows }));
        const target = 'packages/mcp/src/core/call-graph-evidence-projection.ts';
        for (const [file, query, direction] of [
            ['packages/mcp/src/core/navigation-handlers.ts', 'callers of projectCallGraphEvidence', 'callers'],
            ['packages/mcp/src/core/canonical-json.ts', 'what does projectCallGraphEvidence call', 'callees'],
            [target, 'callers of projectCallGraphEvidence', 'callers'],
        ]) {
            const location = path.join(REPO_TARGET, file);
            const original = fs.readFileSync(location, 'utf8');
            try {
                fs.writeFileSync(location, '// dirty relationship endpoint\n' + original);
                const { json } = await session.call('search_codebase', {
                    path: REPO_TARGET, query, scope: 'runtime', resultMode: 'grouped',
                });
                assert.equal(json.status, 'ok');
                const next = json.recommendedNextAction;
                const edges = json.edges ?? [];
                assert.ok(!edges.some(edge => edge.site?.file === file), file);
                if (file === target) {
                    assert.equal(edges.length, 0);
                    assert.notEqual(next?.tool, 'call_graph', 'Dirty target must not redirect to a peer');
                } else {
                    assert.equal(next?.tool, 'call_graph');
                    assert.equal(next.args.symbolRef.file, target);
                    assert.equal(next.args.direction, direction);
                }
                console.log(JSON.stringify({ file, edges: edges.length, next: next?.tool }));
            } finally {
                fs.writeFileSync(location, original);
            }
        }
    }, { watcher: false });
}
