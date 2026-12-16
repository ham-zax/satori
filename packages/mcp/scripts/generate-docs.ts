import fs from "node:fs";
import path from "node:path";
import { ContextMcpConfig } from "../src/config.js";
import { CapabilityResolver } from "../src/core/capabilities.js";
import { getMcpToolList } from "../src/tools/registry.js";
import { ToolContext } from "../src/tools/types.js";

const START_MARKER = '<!-- TOOLS_START -->';
const END_MARKER = '<!-- TOOLS_END -->';

const TOOL_SUMMARIES: Readonly<Record<string, string>> = {
    architecture_overview: 'List scoped published files with `glob` or summarize bounded Publication architecture evidence as existing logical areas plus factual package architecture from the same persisted ownership snapshot: scoped package identities/counts, cross-package CALLS/IMPORTS boundaries, package fan-in/fan-out, and owned-package cycles. Optional subtree/exclusions and runtime/all scope filter evidence before both projections.',
    detect_changes: 'Map a Git diff to hash-matched indexed seeds and bounded inbound CALLS. Edited files use published spans only when the base bytes match the publication. Each seed declares its span basis. Mixed bases add IMPACT_MIXED_SYMBOL_SPANS. Graph-derived callers are labeled direct/transitive with causal paths, explicit proof-backed vs heuristic evidence class, and area aggregation; uncertain semantic references stay separate, and completeness reasons disclose traversal and evidence limits.',
    manage_index: 'Manage the repository-intelligence Publication: create the first index, synchronize source changes, inspect readiness, cancel a live supervised sync, recover with reindex, or clear index state. Managed offline runtimes automatically start or join rebuild-safe background reindex maintenance; explicit reindex remains the operator recovery override.',
    search_codebase: 'Managed launchers default to text, scripts to JSON. Use `literalOutput` for quoted file lists or counts. Search the repository-intelligence Publication with semantic, lexical, and exact evidence and return owner-oriented results. `limit` bounds the frozen result set across all pages; `disclosureLimit` controls only the initial grouped page.',
    continue_search: 'Reveal more of one frozen result set without rerunning retrieval. Use it when the initial disclosure is relevant but incomplete. A grouped envelope without continuation reports pagination.continuation="complete" for the caller-bounded frozen set only; omittedBeyondLimitGroupCount reports groups excluded by the caller limit.',
    call_graph: 'Use `format="text"` for compact edges. Inspect admitted CALLS plus persisted semantic reference evidence. Edited files retain published IDs and spans with stale-source warnings. The default evidenceSummary separates returned CALLS/inbound caller owners from resolved exact target references, reference-only owners, ownerless exact references, ambiguous/unresolved target evidence, and observational sourceReferences; detailed evidence remains pageable.',
    trace_path: 'Find one shortest directed path between published symbols selected by ID or unique file and label over selected persisted CALLS, IMPORTS, EXPORTS, or TESTS edges. The requested path confines nodes and evidence; depth, node, and edge budgets report truncation.',
    find_references: 'Find ranking-independent exact textual occurrences of one canonical symbol across validated published source, with exact spans, owning symbols when available, deterministic path scope, and Publication-hash-bound complete/partial coverage. Edited files are scanned from current bytes and labeled current_source_text. Textual matches are observational only.',
    file_outline: 'Use `format="text"` for compact spans. List indexed symbols and spans in one file. Edited files retain published coordinates with stale-source warnings, and a symbol whose current declaration was proven against the current bytes also reports its current span. Exact Python functions and methods can request on-demand structural analysis; relationship_coverage exposes per-file observed ResolutionClaim construct calibration.',
    read_file: 'Read bounded UTF-8 text in an authorized workspace with or without Git or an index. Batch ranges or symbols in `targets`. Annotated and symbol reads require a current Publication.',
    run_script: 'Run JavaScript and return selected results. Combine Satori repository reads with explicitly allowlisted downstream MCP tools in the same script, or run plain computation.',
    list_codebases: 'List known indexed repositories, readiness, and runtime-owner state. Use it to discover existing publications before creating another one.',
};

function buildToolDocsSection(): string {
    const config: ContextMcpConfig = {
        name: 'Satori MCP Server',
        version: '1.0.0',
        stateRoot: '/tmp/satori-docs',
        executionProfile: 'offline',
        networkPolicy: { kind: 'local-only' },
        vectorStoreProvider: 'Native',
        vectorDbPath: '/tmp/satori-docs/vector/native',
        encoderProvider: 'Potion',
        encoderModel: 'minishlab/potion-code-16M-v2@e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b',
        encoderOutputDimension: 256,
        rankerModel: 'rerank-3-lite',
    };
    const capabilities = new CapabilityResolver(config);

    const minimalContext = {
        capabilities,
    } as ToolContext;

    const tools = getMcpToolList(minimalContext);

    const lines: string[] = [];
    lines.push('## Tools');
    lines.push('');

    const undocumentedTools = tools.filter((tool) => !TOOL_SUMMARIES[tool.name]);
    const removedTools = Object.keys(TOOL_SUMMARIES).filter(
        (toolName) => !tools.some((tool) => tool.name === toolName),
    );
    if (undocumentedTools.length > 0 || removedTools.length > 0) {
        throw new Error(
            `Tool summary mismatch. Missing: ${undocumentedTools.map((tool) => tool.name).join(', ') || 'none'}; `
            + `removed: ${removedTools.join(', ') || 'none'}.`,
        );
    }

    lines.push('| Tool | Purpose |');
    lines.push('|---|---|');
    for (const tool of tools) {
        lines.push(`| \`${tool.name}\` | ${TOOL_SUMMARIES[tool.name]} |`);
    }

    return lines.join('\n');
}

function injectSection(content: string, generatedSection: string): string {
    const start = content.indexOf(START_MARKER);
    const end = content.indexOf(END_MARKER);

    if (start === -1 || end === -1 || end < start) {
        throw new Error(`README markers are missing or invalid. Expected '${START_MARKER}' and '${END_MARKER}'.`);
    }

    const before = content.slice(0, start + START_MARKER.length);
    const after = content.slice(end);

    return `${before}\n\n${generatedSection}\n\n${after}`;
}

function main(): void {
    const checkMode = process.argv.includes('--check');
    const readmePath = path.resolve(process.cwd(), 'README.md');

    const current = fs.readFileSync(readmePath, 'utf8');
    const generatedSection = buildToolDocsSection();
    const next = injectSection(current, generatedSection);

    if (checkMode) {
        if (next !== current) {
            console.error('[docs:check] README tool reference is out of date. Run: pnpm docs:generate');
            process.exit(1);
        }
        console.log('[docs:check] README tool reference is up to date.');
        return;
    }

    fs.writeFileSync(readmePath, next);
    console.log('[docs:generate] README tool reference updated.');
}

main();
