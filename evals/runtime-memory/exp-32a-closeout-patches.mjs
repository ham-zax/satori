// Stage 3.2A Closeout — Production-credible disposable runtime patches
// Applied ONLY to disposable isolated copies of the packed Stage 3.1 runtime.
// Never modifies repository production source.
//
// Interventions (independently composable):
//   - fastMatchAux (T1): pre-indexed lowercase exact/suffix auxiliary matcher in
//     DefaultSemanticLanguageRegistry. Strips trailing slashes to match path.basename(),
//     preserves registration order/duplicates, and returns fresh mutable objects from
//     matchAuxiliaries() so caller mutation cannot corrupt internal tables.
//   - debugClonesOnly (T2-C): removes redundant deep structuredClone() passes in
//     search-result-finalization.js, search-exact-registry-hit.js, and
//     search-request-coordinator.js (attachSearchResultSet + freezeContinuationHints),
//     relying on SearchResultSetCache.store()'s single authoritative defensive clone.
//   - structuredSerialize (T2-S): replaces JSON.parse/JSON.stringify round-trips in
//     withNavigationRevision() and attachInvocationIdentity() with a non-enumerable
//     Symbol structured-envelope carrier + lazy text getter. Zero JSON string splicing;
//     identical JS object transformation semantics, shallow-copying pinned args, and
//     falling back cleanly to original JSON.parse/stringify for any legacy/plain response.
//   - selectorOnly (T3-sel): avoids duplicate Buffer.from() and redundant buildExcerpts()
//     in bounded-source-selector.js while keeping VerifiedRerankSourceCache at 32 MiB.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function replaceExact(filePath, oldStr, newStr, label) {
  const text = fs.readFileSync(filePath, 'utf8');
  const idx = text.indexOf(oldStr);
  if (idx < 0) {
    throw new Error(`Patch anchor not found (${label}) in ${filePath}`);
  }
  const next = text.slice(0, idx) + newStr + text.slice(idx + oldStr.length);
  fs.writeFileSync(filePath, next);
}

export function applyCloseoutPatches(runtimeRootCopy, flags = {}) {
  const coreDist = path.join(runtimeRootCopy, 'node_modules', '@satori-code', 'core', 'dist');
  const mcpDist = path.join(runtimeRootCopy, 'node_modules', '@satori-code', 'mcp', 'dist');
  const modifiedFiles = new Map();

  const touch = (filePath) => {
    if (!modifiedFiles.has(filePath)) {
      modifiedFiles.set(filePath, {
        relPath: path.relative(runtimeRootCopy, filePath),
        beforeSha256: sha256File(filePath),
        afterSha256: null,
      });
    }
  };

  if (flags.fastMatchAux) {
    const descPath = path.join(coreDist, 'semantic', 'descriptor.js');
    touch(descPath);
    replaceExact(descPath,
`        this.descriptorsByLanguage = new Map();
        this.descriptorsByExtension = new Map();`,
`        this.descriptorsByLanguage = new Map();
        this.descriptorsByExtension = new Map();
        this._auxExactLower = new Set();
        this._auxSuffixes = [];`,
      'T1:descriptor-ctor-init',
    );
    replaceExact(descPath,
`            for (const ext of desc.extensions) {
                this.descriptorsByExtension.set(ext.toLowerCase(), desc);
            }
        }`,
`            for (const ext of desc.extensions) {
                this.descriptorsByExtension.set(ext.toLowerCase(), desc);
            }
            for (const aux of desc.auxiliaryFiles) {
                const isStar = aux.pattern.startsWith('**/');
                const target = (isStar ? aux.pattern.slice(3) : aux.pattern).toLowerCase();
                if (!target.includes('/')) {
                    this._auxExactLower.add(target);
                }
                this._auxSuffixes.push({
                    isStar,
                    target,
                    slashTarget: '/' + target,
                    role: aux.role,
                    language: canonical,
                });
            }
        }`,
      'T1:descriptor-ctor-index',
    );
    replaceExact(descPath,
`    matchAuxiliaries(filePath) {
        const matches = [];
        for (const [lang, desc] of this.descriptorsByLanguage) {
            for (const aux of desc.auxiliaryFiles) {
                if (matchPattern(filePath, aux.pattern)) {
                    matches.push({ role: aux.role, language: lang });
                }
            }
        }
        return matches;
    }
    isAuxiliaryPath(filePath) {
        return this.matchAuxiliaries(filePath).length > 0;
    }`,
`    matchAuxiliaries(filePath) {
        const norm = filePath.indexOf('\\\\') >= 0 ? filePath.replace(/\\\\/g, '/') : filePath;
        let end = norm.length;
        while (end > 1 && norm.charCodeAt(end - 1) === 47) end -= 1;
        const trimmed = end === norm.length ? norm : norm.slice(0, end);
        const slash = trimmed.lastIndexOf('/');
        const baseLower = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
        let normLower = null;
        let matches = null;
        const list = this._auxSuffixes;
        for (let i = 0; i < list.length; i += 1) {
            const p = list[i];
            let hit = baseLower === p.target;
            if (!hit) {
                if (normLower === null) normLower = norm.toLowerCase();
                hit = p.isStar ? normLower.endsWith(p.slashTarget) : normLower.endsWith(p.target);
            }
            if (hit) {
                if (matches === null) matches = [];
                // Always return fresh objects so caller mutation cannot corrupt internal tables.
                matches.push({ role: p.role, language: p.language });
            }
        }
        return matches || [];
    }
    isAuxiliaryPath(filePath) {
        const norm = filePath.indexOf('\\\\') >= 0 ? filePath.replace(/\\\\/g, '/') : filePath;
        let end = norm.length;
        while (end > 1 && norm.charCodeAt(end - 1) === 47) end -= 1;
        const trimmed = end === norm.length ? norm : norm.slice(0, end);
        const slash = trimmed.lastIndexOf('/');
        const baseLower = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
        if (this._auxExactLower.has(baseLower)) return true;
        let normLower = null;
        const list = this._auxSuffixes;
        for (let i = 0; i < list.length; i += 1) {
            const p = list[i];
            if (p.isStar) {
                if (normLower === null) normLower = norm.toLowerCase();
                if (normLower.endsWith(p.slashTarget)) return true;
            } else {
                if (normLower === null) normLower = norm.toLowerCase();
                if (normLower.endsWith(p.target)) return true;
            }
        }
        return false;
    }`,
      'T1:descriptor-match-fast',
    );
  }

  if (flags.debugClonesOnly) {
    // 1. search-result-finalization.js: shallow copy candidateSurvival + stages array
    const finPath = path.join(mcpDist, 'core', 'search-result-finalization.js');
    touch(finPath);
    replaceExact(finPath,
`        const projectedCandidateSurvival = candidateSurvival && disclosedResults
            ? structuredClone(candidateSurvival)
            : candidateSurvival;`,
`        const projectedCandidateSurvival = candidateSurvival && disclosedResults
            ? { ...candidateSurvival, stages: [...candidateSurvival.stages] }
            : candidateSurvival;`,
      'T2-C:fin-shallow-survival',
    );

    // 2. search-exact-registry-hit.js: shallow copy debugSearch + candidateSurvival + stages
    const exactHitPath = path.join(mcpDist, 'core', 'search-exact-registry-hit.js');
    touch(exactHitPath);
    replaceExact(exactHitPath,
`                const debugSearch = structuredClone(input.debugSearch);
                const candidateSurvival = structuredClone(input.candidateSurvival);`,
`                const debugSearch = { ...input.debugSearch };
                const candidateSurvival = { ...input.candidateSurvival, stages: [...input.candidateSurvival.stages] };`,
      'T2-C:exact-hit-shallow-survival',
    );

    // 3. search-request-coordinator.js: shallow freezeContinuationHints & baseEnvelopeDraft
    // SearchResultSetCache.store() remains the single authoritative deep structuredClone boundary.
    const coordPath = path.join(mcpDist, 'core', 'search-request-coordinator.js');
    touch(coordPath);
    replaceExact(coordPath,
`function freezeContinuationHints(hints) {
    if (!hints)
        return undefined;
    const frozen = structuredClone(hints);
    delete frozen.noiseMitigation;
    if (frozen.verification) {
        const verification = { ...frozen.verification };
        delete verification.generatedArtifacts;
        if (Object.keys(verification).length > 0) {
            frozen.verification = verification;
        }
        else {
            delete frozen.verification;
        }
    }
    if (frozen.debugSearch && "candidateSurvival" in frozen.debugSearch) {
        const debugSearch = structuredClone(frozen.debugSearch);
        if (debugSearch.candidateSurvival) {
            debugSearch.candidateSurvival.stages = debugSearch.candidateSurvival.stages.filter((stage) => stage.stage !== "disclosed");
            debugSearch.candidateSurvival.removals = debugSearch.candidateSurvival.removals.filter((removal) => removal.afterStage !== "disclosed");
        }
        frozen.debugSearch = debugSearch;
    }
    return Object.keys(frozen).length > 0 ? frozen : undefined;
}`,
`function freezeContinuationHints(hints) {
    if (!hints)
        return undefined;
    const { noiseMitigation: _nm, verification: origVerification, debugSearch: origDebugSearch, ...rest } = hints;
    const frozen = { ...rest };
    if (origVerification) {
        const { generatedArtifacts: _ga, ...verification } = origVerification;
        if (Object.keys(verification).length > 0) {
            frozen.verification = verification;
        }
    }
    if (origDebugSearch !== undefined) {
        if ("candidateSurvival" in origDebugSearch && origDebugSearch.candidateSurvival) {
            frozen.debugSearch = {
                ...origDebugSearch,
                candidateSurvival: {
                    ...origDebugSearch.candidateSurvival,
                    stages: origDebugSearch.candidateSurvival.stages.filter((stage) => stage.stage !== "disclosed"),
                    removals: origDebugSearch.candidateSurvival.removals.filter((removal) => removal.afterStage !== "disclosed"),
                },
            };
        }
        else {
            frozen.debugSearch = origDebugSearch;
        }
    }
    return Object.keys(frozen).length > 0 ? frozen : undefined;
}`,
      'T2-C:coord-freeze-hints',
    );
    replaceExact(coordPath,
`                    const baseEnvelopeDraft = structuredClone(successfulEnvelope);
                    const resultSpecificHints = baseEnvelopeDraft.hints;
                    delete baseEnvelopeDraft.results;
                    delete baseEnvelopeDraft.disclosure;
                    delete baseEnvelopeDraft.continuation;
                    delete baseEnvelopeDraft.pagination;
                    delete baseEnvelopeDraft.recommendedNextAction;
                    delete baseEnvelopeDraft.rankedSetDigest;
                    delete baseEnvelopeDraft.resultIndex;
                    delete baseEnvelopeDraft.hints;`,
`                    const {
                        results: _r, disclosure: _d, continuation: _c, pagination: _p,
                        recommendedNextAction: _rna, rankedSetDigest: _rsd, resultIndex: _ri,
                        hints: resultSpecificHints, ...baseEnvelopeDraft
                    } = successfulEnvelope;`,
      'T2-C:coord-shallow-draft',
    );
  }

  if (flags.structuredSerialize) {
    // Production-credible structured response lifecycle (zero string splicing):
    // Carries the tool-owned JSON object via Symbol.for('satori.structuredToolEnvelope')
    // alongside a lazy-caching getter on content[0].text so direct callers/tests still
    // see standard { type: 'text', text: string }, while withNavigationRevision and
    // attachInvocationIdentity transform the structured JS object directly and serialize ONCE.
    const coordPath = path.join(mcpDist, 'core', 'search-request-coordinator.js');
    const navRevPath = path.join(mcpDist, 'core', 'navigation-revision.js');
    const invPath = path.join(mcpDist, 'telemetry', 'invocation.js');
    touch(coordPath);
    touch(navRevPath);
    touch(invPath);

    // Add helper in search-request-coordinator.js
    replaceExact(coordPath,
`function removeCacheAdmissionWarning(envelope) {`,
`const SATORI_STRUCTURED_ENVELOPE = Symbol.for("satori.structuredToolEnvelope");
function makeDeferredJsonContent(payload, stringify) {
    let cachedText;
    const block = {
        type: "text",
        get text() {
            if (cachedText === undefined) cachedText = stringify(payload);
            return cachedText;
        },
        set text(v) {
            cachedText = v;
        },
    };
    return [block];
}
function attachDeferredEnvelope(response, payload, stringify) {
    Object.defineProperty(response, SATORI_STRUCTURED_ENVELOPE, {
        value: { payload, stringify },
        enumerable: false,
        configurable: true,
    });
    return response;
}
function removeCacheAdmissionWarning(envelope) {`,
      'T2-S:coord-helper',
    );

    // 1) Main search_codebase return in search-request-coordinator.js
    replaceExact(coordPath,
`                    return {
                        content: [{ type: "text", text: this.hints.stringifyToolJson(envelope) }],
                        ...(initialPageTooLarge ? { isError: true } : {}),
                        meta: { searchDiagnostics }
                    };`,
`                    return attachDeferredEnvelope({
                        content: makeDeferredJsonContent(envelope, (p) => this.hints.stringifyToolJson(p)),
                        ...(initialPageTooLarge ? { isError: true } : {}),
                        meta: { searchDiagnostics }
                    }, envelope, (p) => this.hints.stringifyToolJson(p));`,
      'T2-S:coord-main-return',
    );

    // 2) Exact fast-path return in search-request-coordinator.js
    replaceExact(coordPath,
`                        return {
                            content: [{ type: "text", text: measureResponsePhase('search.exact_serialize', () => this.hints.stringifyToolJson(exactEnvelope)) }],
                            ...(exactFastPath.finalized.kind === "page_too_large" ? { isError: true } : {}),
                            meta: {`,
`                        return attachDeferredEnvelope({
                            content: makeDeferredJsonContent(exactEnvelope, (p) => measureResponsePhase('search.exact_serialize', () => this.hints.stringifyToolJson(p))),
                            ...(exactFastPath.finalized.kind === "page_too_large" ? { isError: true } : {}),
                            meta: {`,
      'T2-S:coord-exact-return-open',
    );
    replaceExact(coordPath,
`                                    searchPassFailureCount: 0,
                                }
                            }
                        };`,
`                                    searchPassFailureCount: 0,
                                }
                            }
                        }, exactEnvelope, (p) => measureResponsePhase('search.exact_serialize', () => this.hints.stringifyToolJson(p)));`,
      'T2-S:coord-exact-return-close',
    );

    // 3) navigation-revision.js: transform structured object directly if present, no JSON.parse/stringify
    replaceExact(navRevPath,
`        const [first, ...rest] = response.content;
        if (!first?.text.startsWith("{"))
            return { ...response, _meta: metadata };
        const payload = JSON.parse(first.text);
        if (state.pin && payload.freshness?.overlaidPaths?.length) {
            state.failure = "REVISION_MISMATCH";
            return revisionError(state);
        }
        if (state.pin && payload.recommendedNextAction?.args && payload.recommendedNextAction.tool !== "manage_index") {
            payload.recommendedNextAction.args.revision = state.pin;
        }
        if (state.pin && tool === "file_outline" && payload.hints?.nextPage?.args) {
            payload.hints.nextPage.args.revision = state.pin;
        }
        const enriched = { ...payload, revision };
        const delivered = tool === "file_outline" ? fitFileOutlineResponseBudget({
            payload: enriched,
            maxResponseBytes: FILE_OUTLINE_RESPONSE_MAX_UTF8_BYTES,
            continuationArgs: { path: payload.path, file: payload.file, ...state.outlineWindow?.continuationArgs,
                ...(state.pin ? { revision: state.pin } : {}) },
            requestedStartLine: state.outlineWindow?.requestedStartLine,
            stringify: JSON.stringify,
        }) : enriched;
        return {
            ...response, _meta: metadata,
            content: [{ ...first, text: JSON.stringify(delivered) }, ...rest],
        };`,
`        const SATORI_STRUCTURED_ENVELOPE = Symbol.for("satori.structuredToolEnvelope");
        const carrier = response[SATORI_STRUCTURED_ENVELOPE];
        const [first, ...rest] = response.content;
        if (carrier && carrier.payload && typeof carrier.payload === "object" && !Array.isArray(carrier.payload)) {
            const payload = carrier.payload;
            if (state.pin && payload.freshness?.overlaidPaths?.length) {
                state.failure = "REVISION_MISMATCH";
                return revisionError(state);
            }
            const enriched = { ...payload };
            if (state.pin && payload.recommendedNextAction?.args && payload.recommendedNextAction.tool !== "manage_index") {
                enriched.recommendedNextAction = {
                    ...payload.recommendedNextAction,
                    args: { ...payload.recommendedNextAction.args, revision: state.pin },
                };
            }
            if (state.pin && tool === "file_outline" && payload.hints?.nextPage?.args) {
                enriched.hints = {
                    ...payload.hints,
                    nextPage: {
                        ...payload.hints.nextPage,
                        args: { ...payload.hints.nextPage.args, revision: state.pin },
                    },
                };
            }
            enriched.revision = revision;
            const delivered = tool === "file_outline" ? fitFileOutlineResponseBudget({
                payload: enriched,
                maxResponseBytes: FILE_OUTLINE_RESPONSE_MAX_UTF8_BYTES,
                continuationArgs: { path: payload.path, file: payload.file, ...state.outlineWindow?.continuationArgs,
                    ...(state.pin ? { revision: state.pin } : {}) },
                requestedStartLine: state.outlineWindow?.requestedStartLine,
                stringify: JSON.stringify,
            }) : enriched;
            let cachedText;
            const block = {
                type: first.type,
                get text() {
                    if (cachedText === undefined) cachedText = JSON.stringify(delivered);
                    return cachedText;
                },
                set text(v) { cachedText = v; },
            };
            const out = { ...response, _meta: metadata, content: [block, ...rest] };
            Object.defineProperty(out, SATORI_STRUCTURED_ENVELOPE, {
                value: { payload: delivered, stringify: JSON.stringify },
                enumerable: false,
                configurable: true,
            });
            return out;
        }
        if (!first?.text.startsWith("{"))
            return { ...response, _meta: metadata };
        const payload = JSON.parse(first.text);
        if (state.pin && payload.freshness?.overlaidPaths?.length) {
            state.failure = "REVISION_MISMATCH";
            return revisionError(state);
        }
        if (state.pin && payload.recommendedNextAction?.args && payload.recommendedNextAction.tool !== "manage_index") {
            payload.recommendedNextAction.args.revision = state.pin;
        }
        if (state.pin && tool === "file_outline" && payload.hints?.nextPage?.args) {
            payload.hints.nextPage.args.revision = state.pin;
        }
        const enriched = { ...payload, revision };
        const delivered = tool === "file_outline" ? fitFileOutlineResponseBudget({
            payload: enriched,
            maxResponseBytes: FILE_OUTLINE_RESPONSE_MAX_UTF8_BYTES,
            continuationArgs: { path: payload.path, file: payload.file, ...state.outlineWindow?.continuationArgs,
                ...(state.pin ? { revision: state.pin } : {}) },
            requestedStartLine: state.outlineWindow?.requestedStartLine,
            stringify: JSON.stringify,
        }) : enriched;
        return {
            ...response, _meta: metadata,
            content: [{ ...first, text: JSON.stringify(delivered) }, ...rest],
        };`,
      'T2-S:nav-rev-structured',
    );

    // 4) telemetry/invocation.js: serialize ONCE at the authoritative outer boundary
    replaceExact(invPath,
`export function attachInvocationIdentity(response, tool, requestId) {
    const metadata = isObject(response._meta) ? response._meta : {};
    let content = response.content;
    if (tool === "search_codebase" || tool === "continue_search") {
        const first = content[0];
        if (first?.type === "text") {
            let envelope;
            try {
                envelope = JSON.parse(first.text);
            }
            catch { /* plain-text diagnostic */ }
            if (isObject(envelope)) {
                const { meta, ...rest } = envelope;
                content = [{
                        ...first,
                        text: JSON.stringify({
                            meta: { ...(isObject(meta) ? meta : {}), request_id: requestId },
                            ...rest,
                        }),
                    }, ...content.slice(1)];
            }
        }
    }
    return {
        ...response,
        content,
        _meta: { ...metadata, "satori/request_id": requestId },
    };
}`,
`export function attachInvocationIdentity(response, tool, requestId) {
    const SATORI_STRUCTURED_ENVELOPE = Symbol.for("satori.structuredToolEnvelope");
    const carrier = response[SATORI_STRUCTURED_ENVELOPE];
    const metadata = isObject(response._meta) ? response._meta : {};
    let content = response.content;
    if (carrier && isObject(carrier.payload)) {
        const first = content[0];
        if (first?.type === "text") {
            if (tool === "search_codebase" || tool === "continue_search") {
                const { meta, ...rest } = carrier.payload;
                content = [{
                    type: first.type,
                    text: JSON.stringify({
                        meta: { ...(isObject(meta) ? meta : {}), request_id: requestId },
                        ...rest,
                    }),
                }, ...content.slice(1)];
            }
            else {
                content = [{
                    type: first.type,
                    text: JSON.stringify(carrier.payload),
                }, ...content.slice(1)];
            }
        }
    }
    else if (tool === "search_codebase" || tool === "continue_search") {
        const first = content[0];
        if (first?.type === "text") {
            let envelope;
            try {
                envelope = JSON.parse(first.text);
            }
            catch { /* plain-text diagnostic */ }
            if (isObject(envelope)) {
                const { meta, ...rest } = envelope;
                content = [{
                        ...first,
                        text: JSON.stringify({
                            meta: { ...(isObject(meta) ? meta : {}), request_id: requestId },
                            ...rest,
                        }),
                    }, ...content.slice(1)];
            }
        }
    }
    return {
        ...response,
        content,
        _meta: { ...metadata, "satori/request_id": requestId },
    };
}`,
      'T2-S:invocation-structured',
    );
  }

  if (flags.selectorOnly) {
    // Source-selector-only optimization (VerifiedRerankSourceCache kept at original 32 MiB):
    // Avoids redundant buildExcerpts() UTF-8 string decoding inside the candidate budget loop.
    // Preserves createBoundedSourceSelector's private Buffer.from() snapshot invariant so
    // caller mutations to input.sourceBytes cannot be observed across repeated budget calls.
    const bssPath = path.join(mcpDist, 'core', 'bounded-source-selector.js');
    touch(bssPath);
    replaceExact(bssPath,
`        const mergedExcerpts = buildExcerpts(sourceBytes, lines, input.symbolSpan, merged);
        const mergedBytes = mergedExcerpts.reduce((total, excerpt) => total + (excerpt.endByte - excerpt.startByte), 0);
        if (mergedBytes > input.budgets.maxSourceBytes
            || mergedExcerpts.some((excerpt) => (excerpt.endByte - excerpt.startByte > input.budgets.maxExcerptBytes
                || excerpt.endLine - excerpt.startLine + 1 > input.budgets.maxExcerptLines))) {
            continue;
        }`,
`        let mergedBytes = 0;
        let exceedsExcerpt = false;
        for (let mi = 0; mi < merged.length; mi += 1) {
            const br = byteRangeForLines(lines, input.symbolSpan.endLine, merged[mi]);
            const len = br.endByte - br.startByte;
            mergedBytes += len;
            if (len > input.budgets.maxExcerptBytes || (br.endLine - br.startLine + 1) > input.budgets.maxExcerptLines) {
                exceedsExcerpt = true;
                break;
            }
        }
        if (mergedBytes > input.budgets.maxSourceBytes || exceedsExcerpt) {
            continue;
        }`,
      'T3-sel:bss-avoid-redundant-excerpts',
    );
  }

  for (const [filePath, meta] of modifiedFiles.entries()) {
    meta.afterSha256 = sha256File(filePath);
    if (meta.afterSha256 === meta.beforeSha256) {
      throw new Error(`Patch produced no file change for ${meta.relPath}`);
    }
  }
  return {
    flags: { ...flags },
    modifiedFiles: [...modifiedFiles.values()],
  };
}
