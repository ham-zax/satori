// Clang's WASM control-flow lowering can exhaust the build cgroup on a
// several-thousand-way switch. Keep Tree-sitter's own START_LEXER loop,
// ACCEPT_TOKEN, ADVANCE and SKIP macros. Only move complete cases into helpers.
// Helpers return the original boolean at END_STATE, or 2 to resume next_state.
export function splitLexer(source) {
    return source.replace(/^(static bool (ts_lex(?:_keywords)?)\(TSLexer \*lexer, TSStateId state\) \{\n {2}START_LEXER\(\);\n(?: {2}eof = lexer->eof\(lexer\);\n)?) {2}switch \(state\) \{\n([\s\S]*?)^ {4}default:\n {6}return false;\n {2}}\n}/gm,
        (original, prefix, name, body) => {
            const cases = body.split(/(?=^ {4}case \d+:)/m);
            const size = 128;
            if (cases.length < 1024) return original;
            if (!cases.every((item, index) => item.startsWith('    case ' + index + ':') &&
                /(?:END_STATE\(\)|ADVANCE\(\d+\)|SKIP\(\d+\));\s*$/.test(item))) {
                throw new Error('Unsupported generated lexer switch in ' + name);
            }
            let helpers = '';
            let dispatch = prefix + '  int action;\n  switch (state / ' + size + ') {\n';
            for (let i = 0; i < cases.length; i += size) {
                const fn = name + '_part_' + i;
                helpers += `static int ${fn}(TSLexer *lexer, TSStateId *next, bool *accepted, bool *skipped,
                           int32_t lookahead, bool eof) {
  TSStateId state = *next;
  bool result = *accepted;
  bool skip = false;
  switch (state) {
${cases.slice(i, i + size).join('')}    default: return false;
  }
next_state:
  *next = state;
  *accepted = result;
  *skipped = skip;
  return 2;
}

`;
                dispatch += `    case ${i / size}: action = ${fn}(lexer, &state, &result, &skip, lookahead, eof); break;\n`;
            }
            return helpers + dispatch + '    default: return false;\n  }\n  if (action == 2) goto next_state;\n  return action;\n}';
        });
}
