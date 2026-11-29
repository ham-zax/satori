import assert from "node:assert/strict";
import test from "node:test";
import {
    buildRerankCandidatePool,
    selectRerankCandidates,
    selectRerankInputWithinUtf8Budget,
    shouldCallRerankerForProjectedCandidateCount,
    type RerankCandidateLike,
} from "./search-rerank-policy.js";

type TestCandidate = RerankCandidateLike & {
    id: string;
    score: number;
};

test("preferred source symbols reserve bounded slots while preserving candidate order", () => {
    const original = Array.from({ length: 32 }, (_, index) => candidate({ id: `original-${index}` }));
    const refined = Array.from({ length: 20 }, (_, index) => candidate({ id: `refined-${index}` }));
    const selection = selectRerankCandidates({ candidates: [...original, ...refined],
        preferredCandidates: refined, providerMaximumDocuments: 32 });
    assert.equal(selection.selected.length, 32);
    assert.deepEqual(selection.selected, [...original.slice(0, 16), ...refined.slice(0, 16)]);
});

test("preferred complete source evidence survives the ordinary family chunk cap", () => {
    const partial = Array.from({ length: 4 }, (_, index) => candidate({ id: `partial-${index}`,
        ownerInstanceId: "same-owner", relativePath: "src/owner.ts", startLine: 10 + index * 10 }));
    const full = candidate({ id: "complete", ownerInstanceId: "same-owner", relativePath: "src/owner.ts" });
    const candidates = [...partial, full];
    const selection = selectRerankCandidates({ candidates, preferredCandidates: [full] });
    assert.ok(selection.selected.includes(full));
    assert.deepEqual(selectRerankCandidates({ candidates, preferredCandidates: [] }),
        selectRerankCandidates({ candidates }));
});

function candidate(input: {
    id: string;
    score?: number;
    ownerInstanceId?: string;
    ownerKey?: string;
    exact?: boolean;
    retrievalPasses?: string[];
    startLine?: number;
    relativePath?: string;
    content?: string;
}): TestCandidate {
    const startLine = input.startLine ?? 1;
    return {
        id: input.id,
        score: input.score ?? 1,
        result: {
            relativePath: input.relativePath ?? `src/${input.id}.ts`,
            startLine,
            endLine: startLine + 2,
            language: "typescript",
            content: input.content ?? `export function ${input.id}() {}`,
            symbolLabel: input.id,
            symbolKind: "function",
            breadcrumbs: [`function ${input.id}()`],
            ...(input.ownerInstanceId ? { ownerSymbolInstanceId: input.ownerInstanceId } : {}),
            ...(input.ownerKey ? { ownerSymbolKey: input.ownerKey } : {}),
        },
    };
}

function rank(candidates: TestCandidate[]): TestCandidate[] {
    return [...candidates].sort((left, right) => (
        right.score - left.score
        || left.result.relativePath.localeCompare(right.result.relativePath)
        || (left.result.startLine ?? 0) - (right.result.startLine ?? 0)
    ));
}

test("rerank input byte selection admits only a deterministic whole-document prefix", () => {
    const candidates = [
        candidate({ id: "first" }),
        candidate({ id: "second" }),
        candidate({ id: "third" }),
    ];
    const documents = ["abc", "éé", "tail"];
    const selected = selectRerankInputWithinUtf8Budget({
        candidates,
        documents,
        maxInputBytes: 7,
    });

    assert.deepEqual(selected.candidates.map(({ id }) => id), ["first", "second"]);
    assert.deepEqual(selected.documents, ["abc", "éé"]);
    assert.equal(selected.inputBytes, 7);
    assert.equal(selected.omittedCandidateCount, 1);
});

test("rerank input byte selection never slices an oversized first document", () => {
    const selected = selectRerankInputWithinUtf8Budget({
        candidates: [candidate({ id: "oversized" }), candidate({ id: "later" })],
        documents: ["12345", "x"],
        maxInputBytes: 4,
    });

    assert.deepEqual(selected.candidates, []);
    assert.deepEqual(selected.documents, []);
    assert.equal(selected.inputBytes, 0);
    assert.equal(selected.omittedCandidateCount, 2);
});

test("rerank input byte selection rejects mismatched input pairs", () => {
    assert.throws(() => selectRerankInputWithinUtf8Budget({
        candidates: [candidate({ id: "candidate" })],
        documents: [],
        maxInputBytes: 10,
    }), /equal lengths/);
});

test("rerank selection gives distinct owners priority and retains bounded supplemental chunks", () => {
    const selected = selectRerankCandidates({
        candidates: [
            candidate({ id: "owner-a-primary", ownerInstanceId: "owner-a", score: 10 }),
            candidate({ id: "owner-a-duplicate", ownerInstanceId: "owner-a", score: 9 }),
            candidate({ id: "owner-b-primary", ownerInstanceId: "owner-b", score: 8 }),
            candidate({ id: "owner-a-exact", ownerInstanceId: "owner-a", exact: true, score: 7 }),
            candidate({ id: "owner-b-duplicate", ownerInstanceId: "owner-b", score: 6 }),
        ],
    });

    assert.deepEqual(selected.selected.map(({ id }) => id), [
        "owner-a-primary",
        "owner-b-primary",
        "owner-a-duplicate",
        "owner-b-duplicate",
        "owner-a-exact",
    ]);
    assert.equal(selected.familyCount, 2);
    assert.equal(selected.supplementalCandidateCount, 3);
    assert.equal(selected.candidatePoolCount, 5);
    assert.equal(selected.budgetReason, "complete_family_pool");
});

test("rerank candidate pool exposes the production family order without applying a request budget", () => {
    const pool = buildRerankCandidatePool([
        candidate({ id: "owner-a-primary", ownerInstanceId: "owner-a", score: 10 }),
        candidate({ id: "owner-a-duplicate", ownerInstanceId: "owner-a", score: 9 }),
        candidate({ id: "owner-b-primary", ownerInstanceId: "owner-b", score: 8 }),
        candidate({ id: "owner-a-exact", ownerInstanceId: "owner-a", exact: true, score: 7 }),
        candidate({ id: "owner-b-duplicate", ownerInstanceId: "owner-b", score: 6 }),
    ]);

    assert.deepEqual(pool.candidates.map(({ id }) => id), [
        "owner-a-primary",
        "owner-b-primary",
        "owner-a-duplicate",
        "owner-b-duplicate",
        "owner-a-exact",
    ]);
    assert.equal(pool.familyCount, 2);
    assert.equal(pool.supplementalCandidateCount, 3);
});

test("rerank selection preserves a later query-relevant chunk from a split owner", () => {
    const selected = selectRerankCandidates({
        candidates: [
            candidate({
                id: "long-owner-declaration",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 1,
                score: 10,
                content: "export function executeSearch() {",
            }),
            candidate({
                id: "competing-owner",
                ownerInstanceId: "competing-owner",
                score: 9,
                content: "export function retrySearch() { return genericRetry(); }",
            }),
            candidate({
                id: "long-owner-relevant-body",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 31,
                score: 8,
                content: "if (partialRetrievalFailure) retryWithExpandedEvidence();",
            }),
            candidate({
                id: "long-owner-tail",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 61,
                score: 7,
                content: "return finalizeSearchResults();",
            }),
        ],
    });

    assert.equal(
        selected.selected.some(({ result }) => result.content?.includes("retryWithExpandedEvidence")),
        true,
        "the reranker must receive the only chunk containing the query-relevant behavior",
    );
});

test("rerank selection preserves a relevant third chunk from the same owner", () => {
    const selected = selectRerankCandidates({
        candidates: [
            candidate({
                id: "long-owner-declaration",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 1,
                score: 10,
                content: "export function executeSearch() {",
            }),
            candidate({
                id: "long-owner-generic-body",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 31,
                score: 9,
                content: "const candidates = await loadCandidates();",
            }),
            candidate({
                id: "competing-owner",
                ownerInstanceId: "competing-owner",
                score: 8,
                content: "export function retrySearch() { return genericRetry(); }",
            }),
            candidate({
                id: "long-owner-relevant-body",
                ownerInstanceId: "long-owner",
                relativePath: "src/long-owner.ts",
                startLine: 61,
                score: 7,
                content: "if (partialRetrievalFailure) retryWithExpandedEvidence();",
            }),
        ],
    });

    assert.equal(
        selected.selected.some(({ result }) => result.content?.includes("retryWithExpandedEvidence")),
        true,
        "the reranker must receive relevant evidence beyond the first supplemental owner chunk",
    );
});

test("rerank selection never guesses a family when owner metadata is missing", () => {
    const selected = selectRerankCandidates({
        candidates: [
            candidate({ id: "unknown-a", startLine: 1 }),
            candidate({ id: "unknown-b", startLine: 1 }),
            candidate({ id: "unknown-c", startLine: 1 }),
        ],
    });

    assert.deepEqual(selected.selected.map(({ id }) => id), ["unknown-a", "unknown-b", "unknown-c"]);
    assert.equal(selected.familyCount, 3);
    assert.equal(selected.supplementalCandidateCount, 0);
});

test("rerank selection admits the whole available pool below the global ceiling", () => {
    const candidates = Array.from({ length: 30 }, (_, index) => candidate({
        id: `candidate-${String(index).padStart(2, "0")}`,
        ownerInstanceId: `owner-${index}`,
        score: 30 - index,
    }));

    const selection = selectRerankCandidates({ candidates });
    assert.equal(selection.selected.length, 30);
    assert.equal(selection.budget, 30);
    assert.equal(selection.budgetReason, "complete_family_pool");
});

test("advertised provider capacity decouples semantic admission from output limit", () => {
    const candidates = Array.from({ length: 26 }, (_, index) => candidate({
        id: `candidate-${index + 1}`,
        ownerInstanceId: `owner-${index + 1}`,
        score: 26 - index,
    }));
    const selected = selectRerankCandidates({
        candidates,
        providerMaximumDocuments: 32,
    });
    assert.equal(selected.selected.length, 26);
    assert.equal(selected.selected[16]?.id, "candidate-17");
    assert.equal(selected.budgetReason, "complete_family_pool");
});

test("advertised provider and global capacities report the binding admission owner", () => {
    const forty = Array.from({ length: 40 }, (_, index) => candidate({
        id: `provider-${index}`,
        ownerInstanceId: `provider-owner-${index}`,
    }));
    const providerBound = selectRerankCandidates({
        candidates: forty,
        providerMaximumDocuments: 32,
    });
    assert.equal(providerBound.selected.length, 32);
    assert.equal(providerBound.budgetReason, "provider_limit");

    const many = Array.from({ length: 200 }, (_, index) => candidate({
        id: `global-${index}`,
        ownerInstanceId: `global-owner-${index}`,
    }));
    const globallyBound = selectRerankCandidates({
        candidates: many,
        providerMaximumDocuments: 256,
    });
    assert.equal(globallyBound.selected.length, 128);
    assert.equal(globallyBound.budgetReason, "global_limit");
});

test("native capacity admits the full global 128-candidate window", () => {
    const candidates = Array.from({ length: 150 }, (_, index) => candidate({
        id: `deep-${index}`, ownerInstanceId: `owner-${index}`,
    }));
    const selected = selectRerankCandidates({
        candidates,
        providerMaximumDocuments: 128,
    });
    assert.equal(selected.selected.length, 128);
    assert.equal(selected.selected[49]?.id, "deep-49");
    assert.equal(selected.candidatePoolCount, 150);
    assert.equal(selected.budgetReason, "global_limit");
});

test("missing or invalid provider capacity falls back to the global window", () => {
    const candidates = Array.from({ length: 30 }, (_, index) => candidate({
        id: `candidate-${index}`,
        ownerInstanceId: `owner-${index}`,
    }));
    for (const providerMaximumDocuments of [undefined, 0, -1, Number.NaN]) {
        const selected = selectRerankCandidates({
            candidates,
            ...(providerMaximumDocuments === undefined ? {} : { providerMaximumDocuments }),
        });
        assert.equal(selected.selected.length, 30);
        assert.equal(selected.budgetReason, "complete_family_pool");
    }
});

test("provider-capacity selection preserves the existing representative and supplemental byte order", () => {
    const candidates = [
        candidate({ id: "a-1", ownerInstanceId: "a" }),
        candidate({ id: "a-2", ownerInstanceId: "a" }),
        candidate({ id: "b-1", ownerInstanceId: "b" }),
        candidate({ id: "a-3", ownerInstanceId: "a" }),
        candidate({ id: "b-2", ownerInstanceId: "b" }),
    ];
    const pool = buildRerankCandidatePool(candidates);
    const selected = selectRerankCandidates({
        candidates,
        providerMaximumDocuments: 32,
    });
    assert.deepEqual(
        selected.selected.map(({ id }) => id),
        pool.candidates.map(({ id }) => id),
    );
});

test("rerank selection remains stable after shuffled provider rows are deterministically scored", () => {
    const candidates = [
        candidate({ id: "alpha", ownerInstanceId: "owner-a", score: 4 }),
        candidate({ id: "alpha-support", ownerInstanceId: "owner-a", exact: true, score: 1 }),
        candidate({ id: "beta", ownerInstanceId: "owner-b", score: 3 }),
        candidate({ id: "gamma", ownerInstanceId: "owner-c", score: 2 }),
    ];
    const forward = selectRerankCandidates({ candidates: rank(candidates) });
    const shuffled = selectRerankCandidates({
        candidates: rank([candidates[2], candidates[0], candidates[3], candidates[1]]),
    });

    assert.deepEqual(shuffled.selected.map(({ id }) => id), forward.selected.map(({ id }) => id));
});

test("reranker call requires at least two projected candidates", () => {
    assert.equal(shouldCallRerankerForProjectedCandidateCount(0), false);
    assert.equal(shouldCallRerankerForProjectedCandidateCount(1), false);
    assert.equal(shouldCallRerankerForProjectedCandidateCount(2), true);
});

test("preferred reservation prioritizes distinct preferred families before duplicate chunks of the same owner", () => {
    const base = Array.from({ length: 6 }, (_, index) => candidate({ id: `base-${index}`, ownerInstanceId: `base-${index}` }));
    const dupPreferred = [
        candidate({ id: "pref-a-1", ownerInstanceId: "pref-a", startLine: 1 }),
        candidate({ id: "pref-a-2", ownerInstanceId: "pref-a", startLine: 20 }),
        candidate({ id: "pref-a-3", ownerInstanceId: "pref-a", startLine: 40 }),
        candidate({ id: "pref-b-1", ownerInstanceId: "pref-b", startLine: 1 }),
        candidate({ id: "pref-c-1", ownerInstanceId: "pref-c", startLine: 1 }),
    ];
    const selection = selectRerankCandidates({
        candidates: [...base, ...dupPreferred],
        preferredCandidates: dupPreferred,
        providerMaximumDocuments: 6,
    });
    const ids = selection.selected.map(({ id }) => id);
    assert.equal(selection.selected.length, 6);
    assert.ok(ids.includes("pref-a-1"));
    assert.ok(ids.includes("pref-b-1"));
    assert.ok(ids.includes("pref-c-1"));
    assert.equal(ids.includes("pref-a-2"), false);
});

test("preferred reservation overlapping primary owners preserves full 24-owner diversity at D24", () => {
    const primary = Array.from({ length: 24 }, (_, index) => candidate({
        id: `primary-${index}`,
        ownerInstanceId: `owner-${index}`,
        startLine: 10,
    }));
    const preferredWholeSymbols = Array.from({ length: 12 }, (_, index) => candidate({
        id: `preferred-${index}`,
        ownerInstanceId: `owner-${index}`,
        startLine: 1,
    }));
    const selection = selectRerankCandidates({
        candidates: [...primary, ...preferredWholeSymbols],
        preferredCandidates: preferredWholeSymbols,
        providerMaximumDocuments: 24,
    });
    assert.equal(selection.selected.length, 24);
    const distinctOwners = new Set(selection.selected.map((row) => row.result.ownerSymbolInstanceId));
    assert.equal(distinctOwners.size, 24, "owners 12..23 must not be crowded out by duplicate preferred chunks");
});

test("preferred reservation does not reserve overflow duplicates of one family ahead of distinct owners", () => {
    const primary = Array.from({ length: 24 }, (_, index) => candidate({
        id: `primary-${index}`,
        ownerInstanceId: `owner-${index}`,
        startLine: 10,
    }));
    const singleFamilyPreferred = Array.from({ length: 12 }, (_, index) => candidate({
        id: `pref-dup-${index}`,
        ownerInstanceId: "owner-0",
        startLine: 100 + index * 10,
    }));
    const selection = selectRerankCandidates({
        candidates: [...primary, ...singleFamilyPreferred],
        preferredCandidates: singleFamilyPreferred,
        providerMaximumDocuments: 24,
    });
    assert.equal(selection.selected.length, 24);
    const distinctOwners = new Set(selection.selected.map((row) => row.result.ownerSymbolInstanceId));
    assert.equal(distinctOwners.size, 24, "duplicate preferred chunks of owner-0 must not consume distinct family slots");
});
