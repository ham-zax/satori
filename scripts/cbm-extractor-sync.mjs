#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some((arg) => arg.startsWith('--') && arg !== '--check') || args.filter((arg) => arg !== '--check').length > 1) {
    throw new Error('Usage: node scripts/cbm-extractor-sync.mjs [--check] [<cbm-checkout>]');
}
const checkOnly = args.includes('--check');
const cbmRoot = path.resolve(args.find((arg) => arg !== '--check') ?? '/home/hamza/repo/codebase-memory-mcp');
const outputRoot = path.join(repoRoot, 'third_party/cbm-extractor');
const mapText = readFileSync(path.join(repoRoot, 'packages/core/src/languages/cbm-language-map.ts'), 'utf8');
const pinnedCommit = /CBM_LANGUAGE_MAP_COMMIT = '([0-9a-f]{40})'/.exec(mapText)?.[1];
if (!pinnedCommit) throw new Error('CBM extractor sync: missing pinned language-map commit');
const checkoutCommit = execFileSync('git', ['-C', cbmRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (checkoutCommit !== pinnedCommit) throw new Error(`CBM extractor sync: checkout ${checkoutCommit} is not pinned ${pinnedCommit}`);

const closureFiles = [
    'internal/cbm/arena.h',
    'internal/cbm/callable_sig.c',
    'internal/cbm/callable_sig.h',
    'internal/cbm/cbm.h',
    'internal/cbm/doclink.h',
    'internal/cbm/extract_defs.c',
    'internal/cbm/extract_node_stack.h',
    'internal/cbm/helpers.c',
    'internal/cbm/helpers.h',
    'internal/cbm/lang_specs.c',
    'internal/cbm/lang_specs.h',
    'internal/cbm/resolve_stats.h',
    'internal/cbm/ts_runtime.c',
    'internal/cbm/vendored/verstable/verstable.h',
    'src/discover/test_conventions.h',
    'src/foundation/arena.c',
    'src/foundation/arena.h',
    'src/foundation/compat.h',
    'src/foundation/constants.h',
    'src/foundation/hash_table.c',
    'src/foundation/hash_table.h',
    'src/foundation/log.h',
    'src/foundation/mem_core.h',
    'src/foundation/mem_events.h',
    'src/foundation/platform.h',
    'src/foundation/secure_random.c',
    'src/foundation/secure_random.h',
    'src/foundation/sha256.c',
    'src/foundation/sha256.h',
    'src/semantic/ast_profile.c',
    'src/semantic/ast_profile.h',
    'src/simhash/minhash.c',
    'src/simhash/minhash.h',
    'vendored/xxhash/xxhash.h',
];
const runtimeFiles = execFileSync('git', ['-C', cbmRoot, 'ls-tree', '-r', '--name-only', pinnedCommit, '--', 'internal/cbm/vendored/ts_runtime'], { encoding: 'utf8' })
    .trim().split('\n').filter((name) => /\.(?:c|h)$/.test(name));
if (runtimeFiles.length < 30) throw new Error(`CBM extractor sync: incomplete tree-sitter runtime (${runtimeFiles.length} files)`);
const sourceFiles = [...new Set([...closureFiles, ...runtimeFiles, 'LICENSE',
    'internal/cbm/vendored/ts_runtime/LICENSE', 'internal/cbm/vendored/verstable/LICENSE',
    'vendored/xxhash/LICENSE'])].sort();

function source(name) {
    return execFileSync('git', ['-C', cbmRoot, 'show', `${pinnedCommit}:${name}`]);
}
function patchHeader(input) {
    const marker = '    const struct CBMDefTypeFacts *type_facts;';
    if (input.split(marker).length !== 2) throw new Error('CBM extractor sync: CBMDefinition tail changed');
    const output = input.replace(marker, `${marker}\n    uint32_t start_byte;\n    uint32_t end_byte;`);
    if (!/uint32_t end_byte;\n} CBMDefinition;/.test(output)) throw new Error('CBM extractor sync: span fields are not at CBMDefinition tail');
    return output;
}
function replaceExactOnce(input, oldText, newText, label) {
    if (input.split(oldText).length !== 2) {
        throw new Error(`CBM extractor sync: missing or ambiguous anchor for ${label}`);
    }
    return input.replace(oldText, newText);
}
function patchDefinitions(input) {
    const starts = [...input.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.start_line\s*=/g)].length;
    const ends = [...input.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.end_line\s*=/g)].length;
    let pairs = 0;
    let output = input.replace(
        /^([ \t]*)([A-Za-z_][A-Za-z0-9_]*)\.start_line = (ts_node_start_point\(([^)]+)\)\.row \+ TS_LINE_OFFSET|FIRST_LINE);\r?\n\1\2\.end_line = ts_node_end_point\(([^)]+)\)\.row \+ TS_LINE_OFFSET;/gm,
        (_match, indent, variable, startLine, startNode, endNode) => {
            pairs++;
            const startByte = startLine === 'FIRST_LINE' ? '0' : `ts_node_start_byte(${startNode})`;
            return `${indent}${variable}.start_line = ${startLine};\n` +
                `${indent}${variable}.start_byte = ${startByte};\n` +
                `${indent}${variable}.end_line = ts_node_end_point(${endNode}).row + TS_LINE_OFFSET;\n` +
                `${indent}${variable}.end_byte = ts_node_end_byte(${endNode});`;
        },
    );

    // The definition walker now uses two routines from the native application.
    // Pull their implementations from the same tree without linking the server.
    const core = source('internal/cbm/cbm.c').toString('utf8');
    output += '\n#include "foundation/compat.h"\n';
    for (const signature of ['uint32_t cbm_source_line_count(', 'static CBM_TLS TSTreeCursor tl_cursor;']) {
        const start = core.indexOf('\n' + signature);
        const end = core.indexOf('\n}\n', start);
        if (start < 0 || end < 0 || core.lastIndexOf('\n' + signature) !== start) {
            throw new Error('CBM extractor sync: missing or ambiguous ' + signature);
        }
        output += core.slice(start, end + 3);
    }
    // CBM now computes Dart's final node itself. Use exactly its nodes for bytes.
    for (const node of ['node', 'child']) {
        const first = node === 'node' ? 'configured_split ? name_node : node' : node;
        const last = 'def_end_node(ctx->language, ' + node + ')';
        const start = '    def.start_line = ts_node_start_point(' + first + ').row + TS_LINE_OFFSET;';
        const end = '    def.end_line = ts_node_end_point(' + last + ').row + TS_LINE_OFFSET;';
        output = replaceExactOnce(output, start + '\n' + end,
            start + '\n    def.start_byte = ts_node_start_byte(' + first + ');\n' +
            end + '\n    def.end_byte = ts_node_end_byte(' + last + ');', 'Dart ' + node);
        pairs++;
    }
    // Mirror the upstream backward section walk. A heading can include many
    // nested sections, so rescanning the source once per heading is quadratic.
    for (const [anchor, replacement] of [
        ['int end_line;         /* inclusive span with its subsections */', 'int end_line;\n    uint32_t section_end;'],
        ['static void md_settle_section_spans(CBMExtractCtx *ctx, md_headings_t *hs) {',
            `static uint32_t section_end_byte(const char *source, uint32_t end) {
    if (end && source[end - 1] == '\\n') {
        end--;
        if (end && source[end - 1] == '\\r') end--;
    }
    return end;
}

static void md_settle_section_spans(CBMExtractCtx *ctx, md_headings_t *hs) {`],
        ['int next_end[MD_HEADING_LEVELS];', 'int next_end[MD_HEADING_LEVELS];\n    uint32_t next_byte[MD_HEADING_LEVELS];'],
        ['next_end[i] = source_end;', 'next_end[i] = source_end;\n        next_byte[i] = (uint32_t)ctx->source_len;'],
        ['h->end_line = next_end[rank]', `h->section_end = section_end_byte(ctx->source, next_byte[rank]);
        uint32_t line_start = h->start;
        while (line_start && ctx->source[line_start - 1] != '\\n') line_start--;
        h->end_line = next_end[rank]`],
        ['next_end[j] = start_line - SKIP_ONE;', 'next_end[j] = start_line - SKIP_ONE;\n            next_byte[j] = line_start;'],
        ['const char *label, const char *docstring, int end_line) {',
            'const char *label, const char *docstring, int end_line, uint32_t section_end) {'],
        ['        def.end_line = end_line;\n        def.lines', '        def.end_line = end_line;\n        def.end_byte = section_end;\n        def.lines'],
        ['qn_safe_segment(ctx->arena, name), label, docstring, 0);', 'qn_safe_segment(ctx->arena, name), label, docstring, 0, 0);'],
        ['heading ? heading->end_line : 0);', 'heading ? heading->end_line : 0, heading ? heading->section_end : 0);'],
    ]) output = replaceExactOnce(output, anchor, replacement, 'Markdown section ' + anchor);
    pairs++;

    // 2) Elixir multi-clause folding + extract_elixir_func_def.
    output = replaceExactOnce(
        output,
        '    if (end_line > prev->end_line) {\n        prev->end_line = end_line;\n    }',
        '    if (end_line > prev->end_line) {\n        prev->end_line = end_line;\n    }\n' +
            '    uint32_t end_byte = ts_node_end_byte(node);\n' +
            '    if (end_byte > prev->end_byte) {\n        prev->end_byte = end_byte;\n    }',
        'fold_elixir_clause end_byte',
    );
    output = replaceExactOnce(
        output,
        '    def.start_line = start_line;\n    def.end_line = end_line;',
        '    def.start_line = start_line;\n' +
            '    def.start_byte = ts_node_start_byte(node);\n' +
            '    def.end_line = end_line;\n' +
            '    def.end_byte = ts_node_end_byte(node);',
        'extract_elixir_func_def span',
    );
    pairs++;

    // 3) recover_c_error_tag_heads + c_matching_brace_line.
    output = replaceExactOnce(
        output,
        'static uint32_t c_matching_brace_line(const char *src, uint32_t open, uint32_t limit,\n' +
            '                                      uint32_t open_row) {',
        'static uint32_t c_matching_brace_line(const char *src, uint32_t open, uint32_t limit,\n' +
            '                                      uint32_t open_row, uint32_t *out_end_byte) {',
        'c_matching_brace_line signature',
    );
    output = replaceExactOnce(
        output,
        '        } else if (c == \'}\' && --depth == 0) {\n            return row + TS_LINE_OFFSET;\n        }',
        '        } else if (c == \'}\' && --depth == 0) {\n' +
            '            if (out_end_byte) {\n                *out_end_byte = i + 1;\n            }\n' +
            '            return row + TS_LINE_OFFSET;\n        }',
        'c_matching_brace_line return',
    );
    output = replaceExactOnce(
        output,
        '        uint32_t end_line = unclosed ? 0\n' +
            '                                     : c_matching_brace_line(ctx->source, ts_node_start_byte(brace),\n' +
            '                                                             ts_node_end_byte(error_node),\n' +
            '                                                             ts_node_start_point(brace).row);',
        '        uint32_t brace_end_byte = 0;\n' +
            '        uint32_t end_line = unclosed ? 0\n' +
            '                                     : c_matching_brace_line(ctx->source, ts_node_start_byte(brace),\n' +
            '                                                             ts_node_end_byte(error_node),\n' +
            '                                                             ts_node_start_point(brace).row,\n' +
            '                                                             &brace_end_byte);',
        'recover_c_error_tag_heads call',
    );
    output = replaceExactOnce(
        output,
        '        def.start_line = ts_node_start_point(kw).row + TS_LINE_OFFSET;\n' +
            '        def.end_line = end_line ? end_line : ts_node_end_point(error_node).row + TS_LINE_OFFSET;',
        '        def.start_line = ts_node_start_point(kw).row + TS_LINE_OFFSET;\n' +
            '        def.start_byte = ts_node_start_byte(kw);\n' +
            '        def.end_line = end_line ? end_line : ts_node_end_point(error_node).row + TS_LINE_OFFSET;\n' +
            '        def.end_byte = end_line ? brace_end_byte : ts_node_end_byte(error_node);',
        'recover_c_error_tag_heads span',
    );
    pairs++;

    const patchedStarts = [...output.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.start_byte\s*=/g)].length;
    const patchedEnds = [...output.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.end_byte\s*=/g)].length;
    if (pairs < 20 || pairs !== ends || starts + 1 !== ends || patchedStarts !== starts || patchedEnds !== ends) {
        throw new Error(`CBM extractor sync: incomplete byte-span patch: ${pairs} pairs, ${starts} start_line sites, ${ends} end_line sites`);
    }
    return { output, pairs };
}

const expected = new Map();
let spanSites = 0;
for (const name of sourceFiles) {
    let contents = source(name);
    if (name === 'internal/cbm/cbm.h') contents = Buffer.from(patchHeader(contents.toString('utf8')));
    if (name === 'internal/cbm/extract_defs.c') {
        const patched = patchDefinitions(contents.toString('utf8'));
        contents = Buffer.from(patched.output);
        spanSites = patched.pairs;
    }
    expected.set(name, contents);
}
const upstream = `# CBM definition extractor sources\n\n` +
    `Pinned upstream commit: \`${pinnedCommit}\` ([codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp)).\n\n` +
    `These files are copied from that commit. Grammar sources are read from the pinned checkout during the build.\n\n` +
    `## Local patches\n\n` +
    `- \`internal/cbm/cbm.h\`: append \`start_byte\` and \`end_byte\` to \`CBMDefinition\`.\n` +
    `- \`internal/cbm/extract_defs.c\`: derive byte offsets alongside ${spanSites} end-line assignments, including Dart bodies, Markdown sections and folded Elixir clauses. Include CBM's cursor and source line-count helpers.\n` +
    `- \`satori_extractor.c\` and \`satori_shim.c\` are Satori-owned ABI and link shims (including \`cbm_test_declarations_{preset,items}\` stubs so \`test_conventions.c\` and \`yyjson\` are not vendored or linked).\n\n` +
    `## Vendored files\n\n${sourceFiles.map((name) => `- \`${name}\``).join('\n')}\n`;
expected.set('UPSTREAM.md', Buffer.from(upstream));

const localFiles = new Set(['satori_extractor.c', 'satori_shim.c']);
function existingFiles(dir) {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const absolute = path.join(dir, entry.name);
        return entry.isDirectory() ? existingFiles(absolute) : entry.isFile() ? [path.relative(outputRoot, absolute).split(path.sep).join('/')] : [];
    });
}
const unexpected = existingFiles(outputRoot).filter((name) => !expected.has(name) && !localFiles.has(name));
if (unexpected.length) throw new Error(`CBM extractor sync: unexpected vendored files: ${unexpected.join(', ')}`);
const shimPath = path.join(outputRoot, 'satori_shim.c');
if (checkOnly || existsSync(shimPath)) {
    if (!existsSync(shimPath)) throw new Error('CBM extractor sync: missing Satori shim');
    const upstreamCbm = source('internal/cbm/cbm.c').toString('utf8');
    const shim = readFileSync(shimPath, 'utf8');
    const macroStart = upstreamCbm.indexOf('#define GROW_ARRAY(');
    const macroEnd = upstreamCbm.indexOf('} while (0)', macroStart) + '} while (0)'.length;
    if (macroStart < 0 || macroEnd < macroStart || !shim.includes(upstreamCbm.slice(macroStart, macroEnd))) {
        throw new Error('CBM extractor sync: GROW_ARRAY differs from pinned CBM');
    }
    for (const name of ['cbm_first_line', 'cbm_js_family_path', 'cbm_js_name_is_junk',
        'cbm_defs_push', 'cbm_usages_push', 'cbm_fieldtype_push', 'cbm_impltrait_push', 'cbm_result_alloc']) {
        const definition = new RegExp(`^[^\\n;]*\\b${name}\\([^;]*\\)\\s*\\{`, 'm').exec(upstreamCbm);
        if (!definition) throw new Error(`CBM extractor sync: missing pinned ${name}`);
        const end = upstreamCbm.indexOf('\n}\n', definition.index) + 2;
        if (end < 2 || !shim.includes(upstreamCbm.slice(definition.index, end))) {
            throw new Error(`CBM extractor sync: ${name} differs from pinned CBM`);
        }
    }
}
for (const [name, contents] of expected) {
    const filename = path.join(outputRoot, name);
    if (checkOnly) {
        if (!existsSync(filename) || !readFileSync(filename).equals(contents)) throw new Error(`CBM extractor sync: stale ${name}`);
    } else {
        mkdirSync(path.dirname(filename), { recursive: true });
        writeFileSync(filename, contents);
    }
}
console.log(`${checkOnly ? 'Checked' : 'Vendored'} ${sourceFiles.length} CBM files at ${pinnedCommit}; ${spanSites} byte-span sites`);
