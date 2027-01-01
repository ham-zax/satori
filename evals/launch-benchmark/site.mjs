// Writes latest.json into the marked blocks of the website. Edit the wording here, not between the markers.
import fs from 'node:fs';
import path from 'node:path';

const SITE = path.resolve(import.meta.dirname, '../../satori-landing');
const NAMES = { react: 'React', polars: 'Polars', flatbuffers: 'FlatBuffers', gin: 'Gin', flask: 'Flask', trufflehog: 'TruffleHog', satori: 'Satori' };
const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const thousands = (value) => `${Math.round(value / 1000)}k`;
const percent = ({ passed, runs }) => Math.round((passed / runs) * 100);
const count = (value, noun) => `${value} ${noun}${value === 1 ? '' : 's'}`;

function replaceBlock(text, name, content) {
    const pattern = new RegExp(`(<!-- bench:${name} -->)[\\s\\S]*?(<!-- /bench:${name} -->)`);
    if (!pattern.test(text)) throw new Error(`Missing bench:${name} markers`);
    return text.replace(pattern, (_, open, close) => `${open}\n${content}\n${close}`);
}

function baselineNote(result) {
    const baseline = result.nativeBaseline;
    if (!baseline) return '';
    return `We tested native tools on ${baseline.date} (${escape(baseline.agent)}) and Satori on ${result.date} (${escape(result.agent)}). `;
}

export function raceHtml({ typical }) {
    const lane = (arm, label) => {
        const run = typical[arm];
        const marks = run.tools.map((tool) => `<i${/read|outline/.test(tool) ? ' class="is-open"' : ''}></i>`).join('');
        return `          <div class="lane is-${arm}" data-seconds="${run.seconds}">
            <div class="lane-head"><b>${label}</b><span class="lane-time">${run.seconds} s</span></div>
            <div class="lane-steps" aria-hidden="true">${marks}</div>
            <p class="lane-foot">${count(run.tools.length, 'step')}, ${thousands(run.inputTokens)} tokens read, ${run.pass ? 'right answer' : 'wrong answer'}</p>
          </div>`;
    };
    return `        <figure class="race" data-race aria-label="One benchmark question answered with and without Satori">
          <p class="race-q">Same AI, same question about ${NAMES[typical.repo]}&rsquo;s code <strong>&ldquo;${escape(typical.question[0].toUpperCase() + typical.question.slice(1))}?&rdquo;</strong></p>
${lane('native', 'Without Satori')}
${lane('satori', 'With Satori')}
          <figcaption class="race-foot">
            <span>Real runs, sped up. <a href="#proof">All results</a></span>
            <button class="copy-btn" type="button" data-race-replay hidden>Replay</button>
          </figcaption>
        </figure>`;
}

export function tableHtml(result) {
    const row = (label, summary, arm, name) => {
        const s = summary[arm];
        const strong = (text) => arm === 'satori' ? `<strong>${text}</strong>` : text;
        return `              <tr><td>${label}</td><td>${strong(name)}</td><td>${strong(`${s.passed}/${s.runs}`)}</td><td>${strong(s.toolCalls)}</td><td>${strong(Math.round(s.inputTokens).toLocaleString('en-US'))}</td><td>${strong(`${s.seconds.toFixed(1)} s`)}</td></tr>`;
    };
    const rows = [['Less-known code (8 questions)', result.groups.unfamiliar], ['Famous projects (9 questions)', result.groups.famous], ['All 17 questions', result.all]]
        .flatMap(([label, summary]) => [row(label, summary, 'native', 'Without Satori'), row(label, summary, 'satori', 'With Satori')]);
    const model = `<code>${escape(result.model.split('/').at(-1))}</code>`;
    const setup = result.nativeBaseline
        ? `${baselineNote(result)}Both runs used ${model}. Native tools ran on ${escape(result.nativeBaseline.host)}. Satori ${result.satoriVersion} ran on ${escape(result.host)}. Differences in Pi version and machine load can affect timing.`
        : `Satori ${result.satoriVersion}, ${result.date}. ${result.agent} with ${model}, on ${escape(result.host)}.`;
    return `        <p>
          ${setup}
          ${result.errors ? `${count(result.errors, 'run')} ended in a provider error and counted as wrong.` : 'No run ended in a provider error.'}
        </p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Questions</th><th>Setup</th><th>Right answers</th><th>Tool calls</th><th>Input tokens</th><th>Time</th></tr></thead>
            <tbody>
${rows.join('\n')}
            </tbody>
          </table>
        </div>`;
}

export function updateSite(result, proofHtml) {
    const home = path.join(SITE, 'index.html');
    const docs = path.join(SITE, 'docs/index.html');
    let page = replaceBlock(fs.readFileSync(home, 'utf8'), 'race', raceHtml(result));
    page = replaceBlock(page, 'proof', (proofHtml ?? defaultProof)(result));
    fs.writeFileSync(home, page);
    fs.writeFileSync(docs, replaceBlock(fs.readFileSync(docs, 'utf8'), 'table', tableHtml(result)));
}

/** "4.3x fewer" from half again upwards, a percentage below that, and "more" when Satori does worse. */
export function comparison(satori, native, [better, worse]) {
    const [small, large, word] = satori <= native ? [satori, native, better] : [native, satori, worse];
    const ratio = large / small;
    if (ratio >= 1.5) return { value: `${ratio.toFixed(1).replace(/\.0$/, '')}\u00d7`, word };
    const percentage = Math.round((satori <= native ? 1 - small / large : ratio - 1) * 100);
    return percentage ? { value: `${percentage}%`, word } : { value: '0%', word: 'difference' };
}

/** The same comparisons every launch, for the less-known code closest to a visitor's own project. The famous group follows in words. */
export function defaultProof(result) {
    const { unfamiliar: { satori, native }, famous } = result.groups;
    const card = (field, words, unit, format) => {
        const { value, word } = comparison(satori[field], native[field], words);
        const longest = Math.max(satori[field], native[field]);
        const bar = (arm, label, amount) => `
            <div class="bar is-${arm}"><dt>${label}</dt><dd><i style="--size:${(amount / longest).toFixed(3)}"></i><b>${format(amount)}</b></dd></div>`;
        return `          <li data-reveal>
            <p class="gain"><strong data-count>${value}</strong> ${word}</p>
            <p class="gain-what">${unit}</p>
            <dl>${bar('native', 'Without', native[field])}${bar('satori', 'With Satori', satori[field])}
            </dl>
          </li>`;
    };
    const seconds = (value) => `${Math.round(value)} s`;
    return `        <ul class="gains" role="list">
${card('toolCalls', ['fewer steps', 'more steps'], 'Searches and files opened before it answers.', String)}
${card('inputTokens', ['less reading', 'more reading'], 'Counted in tokens, the unit AI usage is measured in.', thousands)}
${card('seconds', ['faster', 'slower'], 'From your question to a checked answer.', seconds)}
        </ul>
        <p class="proof-note">
          ${result.nativeBaseline ? 'Compared with an earlier native benchmark. ' : ''}Right answers: ${satori.passed} of ${satori.runs} with Satori, ${native.passed} of ${native.runs} without. These are typical (median) runs on code the AI is unlikely to know by heart.
          On famous projects like React, which it partly remembers, it took ${count(famous.satori.toolCalls, 'step')} and ${seconds(famous.satori.seconds)} with Satori, ${count(famous.native.toolCalls, 'step')} and ${seconds(famous.native.seconds)} without.
          <a href="docs/index.html#benchmarks">Every number and how we test</a>
        </p>`;
}
