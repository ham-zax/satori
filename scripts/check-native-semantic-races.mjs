#!/usr/bin/env node
// Runs the native semantic engine under ThreadSanitizer. Its workers share
// tables built by vendored CBM code, so one lazily written field is a data race
// that ordinary tests can pass. Real source rarely reaches such fields: each
// input here makes every worker resolve the same cross-file definitions first,
// with the definitions added last and out of order.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CBM_SRC_DIR, COMPILE_UNITS, INCLUDE_DIRS } from './semantic-engine-build-config.mjs';

const run = promisify(execFile);
const RACE_EXIT = 66;
const RUNS = 3;
const CONTROL_RUNS = 10;
const DEFINITIONS = 24;
const CALLERS = 40;
const SANITIZE = ['-std=c11', '-D_GNU_SOURCE', '-O1', '-g1', '-w', '-fsanitize=thread', '-pthread'];
const FOUNDATION = '../cbm-extractor/src/foundation/';
const EXTRA_UNITS = [FOUNDATION + 'sha256.c', FOUNDATION + 'secure_random.c', '../../packages/core/native/semantic-engine.c'];

const shuffled = Array.from({ length: DEFINITIONS }, (_, i) => (i * 7 + 5) % DEFINITIONS);
const callers = render => Array.from({ length: CALLERS }, (_, i) => render(i, i % DEFINITIONS, (i * 5 + 1) % DEFINITIONS));
const definitions = render => shuffled.map(render);

export const RACE_INPUTS = {
    go: {
        auxiliary: [['manifest', 'go.mod', 'module example.com/race\n\ngo 1.22\n']],
        sources: [
            ...callers((i, a, b) => [`cmd/c${i}/main.go`, `package main
import ("example.com/race/p${a}"; other "example.com/race/p${b}")
type Local${i} struct { p${a}.Shared }
func use(p p${a}.Pinger) int { return p.Ping() }
func main() { s := p${a}.New(); s.Ping(); other.New().Ping(); l := Local${i}{}; l.Ping(); use(s) }
`]),
            ...definitions(k => [`p${k}/shared.go`, `package p${k}
type Pinger interface { Ping() int }
type Base struct{}
func (b *Base) Ping() int { return ${k} }
type Shared struct { Base }
func New() *Shared { return &Shared{} }
`]),
        ],
    },
    java: {
        auxiliary: [['manifest', 'pom.xml', '<project />']],
        sources: [
            ...callers((i, a, b) => [`src/client/C${i}.java`, `package client;
import tk.p${a}.Shared; import tk.p${b}.Other;
class C${i} extends Shared { Shared field = new Shared();
  int run() { return Shared.ping() + Other.pong() + field.inst() + this.inst(); } }
`]),
            ...definitions(k => [`src/tk/p${k}/Shared.java`, `package tk.p${k};
public class Shared extends Other implements Runnable { public static int ping() { return ${k}; } public int inst() { return ping(); } public void run() {} }
`]),
            ...definitions(k => [`src/tk/p${k}/Other.java`, `package tk.p${k};
public class Other { public static int pong() { return ${k}; } }
`]),
        ],
    },
    csharp: {
        auxiliary: [['manifest', 'race.csproj', '<Project Sdk="Microsoft.NET.Sdk" />']],
        sources: [
            ...callers((i, a, b) => [`Client/C${i}.cs`, `using Tk.P${a}; using O = Tk.P${b}.Other;
namespace Client { class C${i} : Shared { Shared field = new Shared();
  int Run() { return Shared.Ping() + O.Pong() + field.Inst() + this.Inst() + field.Ext(); } } }
`]),
            ...definitions(k => [`Tk/P${k}/Shared.cs`, `namespace Tk.P${k} { public interface IInst { int Inst(); }
public class Shared : Other, IInst { public static int Ping() { return ${k}; } public int Inst() { return Ping(); } }
public static class Extensions { public static int Ext(this Shared s) { return s.Inst(); } } }
`]),
            ...definitions(k => [`Tk/P${k}/Other.cs`, `namespace Tk.P${k} { public class Other { public static int Pong() { return ${k}; } } }
`]),
        ],
    },
    cpp: {
        auxiliary: [],
        sources: [
            ...callers((i, a, b) => [`client/c${i}.cpp`, `#include "../tk/shared${a}.h"
#include "../tk/shared${b}.h"
struct C${i} : p${a}::Shared { int go() { return inst(); } };
int run${i}() { p${a}::Shared s; C${i} c; return p${a}::ping() + p${b}::ping() + s.inst() + c.go() + p${a}::twice<int>(1); }
`]),
            ...definitions(k => [`tk/shared${k}.h`, `namespace p${k} { inline int ping() { return ${k}; }
struct Base { int inst() { return ping(); } }; struct Shared : Base { virtual int over() { return 1; } };
template <typename T> T twice(T x) { return x + x; } }
`]),
        ],
    },
    rust: {
        auxiliary: [['manifest', 'Cargo.toml', '[package]\nname = "race"\nversion = "0.1.0"\nedition = "2021"\n']],
        sources: [
            ...callers((i, a, b) => [`src/c${i}.rs`, `use crate::p${a}::{ping, Pinger, Shared};
use crate::p${b} as other;
pub fn run() -> i32 { let s = Shared::new(); ping() + other::ping() + s.inst() + s.pinger() }
`]),
            ...definitions(k => [`src/p${k}.rs`, `pub struct Shared;
pub trait Pinger { fn pinger(&self) -> i32; }
impl Shared { pub fn new() -> Shared { Shared } pub fn inst(&self) -> i32 { ping() } }
impl Pinger for Shared { fn pinger(&self) -> i32 { ping() } }
pub fn ping() -> i32 { ${k} }
`]),
            ['src/lib.rs', [...shuffled.map(k => `pub mod p${k};`), ...callers(i => `pub mod c${i};`)].join('\n') + '\n'],
        ],
    },
    kotlin: {
        auxiliary: [['manifest', 'build.gradle.kts', 'plugins { kotlin("jvm") }\n']],
        sources: [
            ...callers((i, a, b) => [`src/client/C${i}.kt`, `package client

import tk.p${a}.Shared
import tk.p${a}.ping
import tk.p${b}.Other

class C${i} : Shared() {
    val field = Shared()
    fun run(): Int {
        val other = Other()
        ping()
        other.pong()
        field.inst()
        return inst()
    }
}
`]),
            ...definitions(k => [`src/tk/p${k}/Shared.kt`, `package tk.p${k}

fun ping(): Int { return ${k} }

open class Other {
    fun pong(): Int { return ping() }
}

open class Shared : Other() {
    fun inst(): Int { return pong() }
}
`]),
        ],
    },
    php: {
        auxiliary: [['manifest', 'composer.json', '{"autoload":{"psr-4":{"Tk\\\\":"src/Tk/","Client\\\\":"src/Client/"}}}']],
        sources: [
            ...callers((i, a, b) => [`src/Client/C${i}.php`, `<?php
namespace Client;
use Tk\\P${a}\\Shared; use Tk\\P${b}\\Other; use function Tk\\P${a}\\ping;
class C${i} extends Shared { public function run(): int { $s = new Shared(); return ping() + Other::pong() + $s->inst() + $this->inst(); } }
`]),
            ...definitions(k => [`src/Tk/P${k}/Shared.php`, `<?php
namespace Tk\\P${k};
function ping(): int { return ${k}; }
class Shared extends Other { public function inst(): int { return ping(); } }
`]),
            ...definitions(k => [`src/Tk/P${k}/Other.php`, `<?php
namespace Tk\\P${k};
class Other { public static function pong(): int { return ${k}; } }
`]),
        ],
    },
};

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const field = text => { const bytes = Buffer.from(text); return Buffer.concat([u32(bytes.length), bytes]); };

/** The stdin frame of packages/core/native/semantic-engine.c for inline sources. */
export function encodeRequest(language, { auxiliary, sources }) {
    return Buffer.concat([field(language), u32(auxiliary.length), ...auxiliary.flat().map(field),
        u32(sources.length), ...sources.flat().map(field)]);
}

async function compile(compiler, directory) {
    const flags = [...SANITIZE, '-DSATORI_NATIVE', ...INCLUDE_DIRS.map(dir => '-I' + dir), '-I../cbm-extractor/src'];
    const units = [...COMPILE_UNITS, ...EXTRA_UNITS];
    const objects = units.map((_, index) => path.join(directory, index + '.o'));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, os.availableParallelism()) }, async () => {
        for (let index = next++; index < units.length; index = next++) {
            await run(compiler, [...flags, '-c', units[index], '-o', objects[index]], { cwd: CBM_SRC_DIR });
        }
    }));
    const executable = path.join(directory, 'semantic');
    await run(compiler, ['-fsanitize=thread', '-pthread', ...objects, '-lm', '-o', executable]);
    return executable;
}

function sanitized(executable, input) {
    // Older ThreadSanitizer runtimes abort under high-entropy ASLR.
    const result = spawnSync('setarch', ['-R', executable], {
        input, maxBuffer: 256 * 1024 * 1024, timeout: 120_000, killSignal: 'SIGKILL',
        env: { ...process.env, TSAN_OPTIONS: `halt_on_error=0 exitcode=${RACE_EXIT}` },
    });
    if (result.error) throw result.error;
    return result;
}

/** A clean result means nothing if this toolchain cannot detect a race. */
function assertDetectorWorks(compiler, directory) {
    const source = path.join(directory, 'control.c');
    const executable = path.join(directory, 'control');
    fs.writeFileSync(source, `#include <pthread.h>
static int shared; static void *add(void *arg) { for (int i = 0; i < 1000; i++) shared++; return arg; }
int main(void) { pthread_t t; if (pthread_create(&t, 0, add, 0)) return 1; add(0); pthread_join(t, 0); return 0; }
`);
    execFileSync(compiler, [...SANITIZE, source, '-o', executable]);
    // Two simultaneous accesses can hide a race from one run, so a miss is retried.
    for (let attempt = 0; attempt < CONTROL_RUNS; attempt++) {
        if (sanitized(executable, '').status === RACE_EXIT) return;
    }
    throw new Error('ThreadSanitizer did not report the control race');
}

export async function main() {
    if (process.platform !== 'linux') throw new Error('The native semantic engine is Linux only');
    const compiler = process.env.CC || 'gcc';
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-semantic-races-'));
    try {
        assertDetectorWorks(compiler, directory);
        const executable = await compile(compiler, directory);
        const failures = [];
        for (const [language, project] of Object.entries(RACE_INPUTS)) {
            const input = encodeRequest(language, project);
            let rows = 0;
            for (let attempt = 0; attempt < RUNS; attempt++) {
                const { status, signal, stdout, stderr } = sanitized(executable, input);
                if (status !== 0) {
                    failures.push(language);
                    console.error(`${language}: ${status === RACE_EXIT ? 'data race' : 'failed with ' + (signal ?? status)}\n`
                        + stderr.toString().slice(0, 6000));
                    break;
                }
                rows = stdout.readUInt32LE(4);
                // Unresolved input would leave the shared tables unread.
                if (rows < CALLERS) {
                    failures.push(language);
                    console.error(`${language}: only ${rows} relationships; the input no longer exercises shared state`);
                    break;
                }
            }
            console.log(`${language}: ${project.sources.length} files, ${rows} relationships`);
        }
        if (failures.length) throw new Error('Native semantic race check failed: ' + failures.join(', '));
        console.log(`No data races in ${RUNS} runs per language`);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
