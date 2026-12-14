function decodeCString(body: string): string {
    return body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_, escape: string) => {
        if (escape[0] === 'x') return String.fromCharCode(parseInt(escape.slice(1), 16));
        if (/^[0-7]/.test(escape)) return String.fromCharCode(parseInt(escape, 8));
        return ({ n: '\n', t: '\t', r: '\r', '0': '\0', a: '\x07', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[escape] ?? escape;
    });
}

/** Parses CBM_GRAMMAR_CASES into {name, path, src}; adjacent literals concatenate. */
export function parseGrammarCases(source: string) {
    const start = source.indexOf('CBM_GRAMMAR_CASES[] = {');
    if (start < 0) throw new Error('CBM_GRAMMAR_CASES table not found');
    const tokens: string[] = [];
    const pattern = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"((?:[^"\\]|\\.)*)"|[{},]|[A-Za-z_0-9]+|\S/g;
    pattern.lastIndex = source.indexOf('{', start);
    let depth = 0;
    for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
        const token = match[0];
        if (token.startsWith('/*') || token.startsWith('//')) continue;
        if (token === '{') depth++;
        if (token === '}') depth--;
        if (match[1] !== undefined && tokens.length > 0 && tokens[tokens.length - 1].startsWith('"')) {
            tokens[tokens.length - 1] += match[1];
        } else {
            tokens.push(match[1] !== undefined ? `"${match[1]}` : token);
        }
        if (depth === 0) break;
    }
    const cases = [];
    for (let index = 1; index < tokens.length; index++) {
        if (tokens[index] !== '{' || !tokens[index + 1]?.startsWith('"')) continue;
        const fields = [tokens[index + 1], tokens[index + 3], tokens[index + 5], tokens[index + 7]];
        if (tokens[index + 2] !== ',' || !fields[2]?.startsWith('"') || !fields[3]?.startsWith('"')) continue;
        const [name, , file, src] = fields.map((field) => decodeCString(field.slice(1)));
        const language = fields[1].replace(/^CBM_LANG_/, '');
        const minimum = Number(tokens[index + 9]);
        const last = tokens.indexOf('}', index + 12);
        if (!fields[1].startsWith('CBM_LANG_') || tokens[index + 11] !== '{' || last < 0 || !Number.isInteger(minimum)) {
            throw new Error('Unsupported grammar fixture ' + name);
        }
        const expected = tokens.slice(index + 12, last).filter(token => token.startsWith('"'))
            .map(token => decodeCString(token.slice(1)));
        cases.push({ name, language, path: file, src, minimum, expected });
    }
    if (cases.length < 50) throw new Error(`parsed only ${cases.length} grammar cases`);
    return cases;
}
