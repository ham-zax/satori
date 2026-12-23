import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import {
    MAX_INDEXED_SOURCE_FILE_BYTES,
    classifyFilePathByPolicy,
    isIndexableFileByPolicy,
    INDEX_FILE_ADMISSION_VERSION,
    isIndexableFileByPolicySync,
    isIndexableFileObservationByPolicy,
    isIndexableFileObservationByPolicySync,
    isObservableFileByPolicy,
} from './index-policy';
import { ALL_TEXT_INDEX_MARKER, DEFAULT_SUPPORTED_EXTENSIONS } from './defaults';

test('explicitly supported source extensions respect the searchable per-file byte budget', async () => {
    const probe = async () => Buffer.from('export const value = 1;');

    assert.equal(
        await isIndexableFileObservationByPolicy(
            'src/value.ts',
            MAX_INDEXED_SOURCE_FILE_BYTES,
            ['.ts'],
            probe,
        ),
        true,
    );
    assert.equal(
        await isIndexableFileObservationByPolicy(
            'src/generated.ts',
            MAX_INDEXED_SOURCE_FILE_BYTES + 1,
            ['.ts'],
            probe,
        ),
        false,
    );
});

test('extensionless scripts with a recognized shebang are admitted by every profile', async () => {
    const script = Buffer.from('#!/usr/bin/env python3\nprint("hi")\n');
    const plain = Buffer.from('just some notes\n');
    assert.equal(await isIndexableFileObservationByPolicy('bin/deploy', script.length, ['.ts'], async () => script), true);
    assert.equal(await isIndexableFileObservationByPolicy('bin/notes', plain.length, ['.ts'], async () => plain), false);
    const unknown = Buffer.from('#!/usr/bin/env tclsh\n');
    assert.equal(await isIndexableFileObservationByPolicy('bin/tk', unknown.length, ['.ts'], async () => unknown), false);
    assert.equal(await isIndexableFileObservationByPolicy('cgi/report.cgi', script.length, ['.ts'], async () => script), true);
    const binary = Buffer.concat([Buffer.from('#!/bin/sh\n'), Buffer.from([0, 1, 2, 0xff])]);
    assert.equal(await isIndexableFileObservationByPolicy('bin/installer', binary.length, ['.ts'], async () => binary), false);
});

test('UTF-8 probes distinguish a split code point from invalid bytes and a truncated file', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-utf8-probe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [file, header, extensions] of [
        ['script', '#!/usr/bin/env python3\n#', ['.ts']],
        ['notes.unknown', '', [ALL_TEXT_INDEX_MARKER]],
    ] as const) {
        const absolute = path.join(root, file);
        const check = async (bytes: Buffer, expected: boolean) => {
            fs.writeFileSync(absolute, bytes);
            const args = [file, absolute, bytes.length, extensions] as const;
            assert.equal(isIndexableFileByPolicySync(...args), expected, file);
            assert.equal(await isIndexableFileByPolicy(...args), expected, file);
            assert.equal(await isObservableFileByPolicy(...args), expected, file);
        };
        for (const start of [8190, 8191, 8192]) {
            await check(Buffer.from((header.padEnd(start, 'a') + 'é').padEnd(8252, 'b')), true);
        }
        const prefix = Buffer.from(header.padEnd(8191, 'a'));
        await check(Buffer.concat([prefix, Buffer.from([0xc3])]), false);
        await check(Buffer.concat([prefix, Buffer.from([0xff, 0x61])]), false);
        await check(Buffer.concat([prefix, Buffer.from([0, 0x61])]), false);
    }
});

test('path-only policy rejects only files whose observation cannot admit them', async () => {
    const fixtures = [
        { filePath: 'known.ts', extensions: ['.ts'], decision: 'unsure' },
        { filePath: 'excluded.py', extensions: ['.ts'], decision: 'reject' },
        { filePath: 'unknown.cgi', extensions: ['.ts'], decision: 'unsure' },
        { filePath: 'script', extensions: ['.ts'], decision: 'unsure' },
        { filePath: 'Makefile', extensions: ['.ts'], decision: 'unsure' },
        { filePath: 'go.mod', extensions: DEFAULT_SUPPORTED_EXTENSIONS, decision: 'unsure' },
        { filePath: 'Cargo.toml', extensions: ['.ts'], decision: 'unsure' },
        { filePath: 'excluded.py', extensions: [ALL_TEXT_INDEX_MARKER], decision: 'unsure' },
        { filePath: 'asset.js', extensions: ['.js'], decision: 'unsure' },
        { filePath: 'third_party/parser.c', extensions: ['.c'], decision: 'unsure' },
    ];
    for (const fixture of fixtures) {
        assert.equal(classifyFilePathByPolicy(fixture.filePath, fixture.extensions), fixture.decision, fixture.filePath);
        if (fixture.decision === 'reject') {
            for (const content of ['plain text\n', '#!/usr/bin/env python3\nprint(1)\n']) {
                const bytes = Buffer.from(content);
                assert.equal(await isIndexableFileObservationByPolicy(
                    fixture.filePath, bytes.length, fixture.extensions, async () => bytes,
                ), false);
            }
        }
    }
});

// The promise-based probe that the synchronous probe replaced.
async function referenceIsIndexableFileByPolicy(
    relativePath: string,
    absolutePath: string,
    size: number,
    supportedExtensions: readonly string[],
): Promise<boolean> {
    let handle: fsp.FileHandle | undefined;
    try {
        return await isIndexableFileObservationByPolicy(relativePath, size, supportedExtensions, async () => {
            handle ??= await fsp.open(absolutePath, 'r');
            const buffer = Buffer.alloc(Math.min(size, 8192));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return buffer.subarray(0, bytesRead);
        });
    } finally {
        await handle?.close();
    }
}

async function outcome(run: () => Promise<boolean>): Promise<boolean | string> {
    try {
        return await run();
    } catch (error) {
        return `error:${(error as NodeJS.ErrnoException).code}`;
    }
}

test('the synchronous file probe admits exactly what the promise probe admits', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'satori-policy-probe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fixtures: Record<string, string | Buffer> = {
        'bin/deploy': '#!/usr/bin/env python3\nprint("hi")\n',
        'bin/notes': 'just some notes\n',
        'bin/tk': '#!/usr/bin/env tclsh\n',
        'icons/fake.png': '#!/usr/bin/env python3\nprint("png")\n',
        'icons/real.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
        'docs/empty.txt': '',
        'docs/readme.unknown': 'plain text\n',
        'docs/binary.unknown': Buffer.from([0x61, 0x00, 0x62]),
        'web/bundle.min.js': `var a=${'1+'.repeat(40_000)}1;`,
        'src/value.ts': 'export const value = 1;\n',
    };
    for (const [relativePath, content] of Object.entries(fixtures)) {
        fs.mkdirSync(path.join(root, path.dirname(relativePath)), { recursive: true });
        fs.writeFileSync(path.join(root, relativePath), content);
    }
    const cases = [...Object.keys(fixtures), 'bin/missing'];
    const profiles = [['.ts', '.js'], [...DEFAULT_SUPPORTED_EXTENSIONS], [ALL_TEXT_INDEX_MARKER]];
    for (const supportedExtensions of profiles) {
        for (const relativePath of cases) {
            const absolutePath = path.join(root, relativePath);
            const size = fixtures[relativePath] === undefined ? 16 : fs.statSync(absolutePath).size;
            assert.deepEqual(
                await outcome(() => isIndexableFileByPolicy(relativePath, absolutePath, size, supportedExtensions)),
                await outcome(() => referenceIsIndexableFileByPolicy(relativePath, absolutePath, size, supportedExtensions)),
                `${relativePath} with ${supportedExtensions.slice(0, 2).join(',')}`,
            );
            assert.deepEqual(
                await outcome(async () => isIndexableFileByPolicySync(relativePath, absolutePath, size, supportedExtensions)),
                await outcome(() => referenceIsIndexableFileByPolicy(relativePath, absolutePath, size, supportedExtensions)),
                `sync ${relativePath} with ${supportedExtensions.slice(0, 2).join(',')}`,
            );
        }
    }
});

test('content-determined .cls policy rejects VB6 (including BOM) and admits Apex, ObjectScript UDL, empty .cls, and non-registry doc extensions', async () => {
    const cases: Array<{ relativePath: string; content: string; expected: boolean }> = [
        {
            relativePath: 'vb6/Customer.cls',
            content: 'VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1\nEND\nAttribute VB_Name = "Customer"\n',
            expected: false,
        },
        {
            relativePath: 'vb6/BomBegin.cls',
            content: '\uFEFFBEGIN\n  MultiUse = -1\nEND\n',
            expected: false,
        },
        {
            relativePath: 'vb6/BomVersion.cls',
            content: '\uFEFFVERSION 1.0 CLASS\n',
            expected: false,
        },
        {
            relativePath: 'classes/AccountService.cls',
            content: 'public with sharing class AccountService {\n    public static void run() {}\n}\n',
            expected: true,
        },
        {
            relativePath: 'Demo/Widget.cls',
            content: 'Class Demo.Widget Extends %RegisteredObject {\n  Method Run() As %Status {\n    Quit $$$OK\n  }\n}\n',
            expected: true,
        },
        {
            relativePath: 'classes/Empty.cls',
            content: '',
            expected: true,
        },
        {
            relativePath: 'docs/notes.txt',
            content: 'plain text notes\n',
            expected: true,
        },
    ];

    for (const { relativePath, content, expected } of cases) {
        const buffer = Buffer.from(content, 'utf8');
        let syncProbed = false;
        let asyncProbed = false;
        const syncResult = isIndexableFileObservationByPolicySync(
            relativePath,
            buffer.length,
            DEFAULT_SUPPORTED_EXTENSIONS,
            () => {
                syncProbed = true;
                return buffer;
            },
        );
        const asyncResult = await isIndexableFileObservationByPolicy(
            relativePath,
            buffer.length,
            DEFAULT_SUPPORTED_EXTENSIONS,
            async () => {
                asyncProbed = true;
                return buffer;
            },
        );

        assert.equal(syncResult, expected, `sync ${relativePath}`);
        assert.equal(asyncResult, expected, `async ${relativePath}`);
        if (relativePath === 'docs/notes.txt') {
            assert.equal(syncProbed, false, 'non-ambiguous .txt should not probe disk (sync)');
            assert.equal(asyncProbed, false, 'non-ambiguous .txt should not probe disk (async)');
        }
    }

    const throwingSync = isIndexableFileObservationByPolicySync(
        'vb6/Missing.cls',
        32,
        DEFAULT_SUPPORTED_EXTENSIONS,
        () => {
            throw new Error('ENOENT');
        },
    );
    const throwingAsync = await isIndexableFileObservationByPolicy(
        'vb6/Missing.cls',
        32,
        DEFAULT_SUPPORTED_EXTENSIONS,
        async () => {
            throw new Error('ENOENT');
        },
    );
    assert.equal(throwingSync, false);
    assert.equal(throwingAsync, false);
    assert.equal(INDEX_FILE_ADMISSION_VERSION, 'index-file-admission-v6-large-generated-sources');
});

test('large generated source files are rejected while small, unmarked, or non-source files stay indexed', async () => {
    const minBytes = 256 * 1024;
    const sized = (header: string, bytes: number) =>
        header + 'x'.repeat(bytes - Buffer.byteLength(header));
    const cases = [
        {
            name: 'tree-sitter header',
            relativePath: 'third_party/tree-sitter-go/parser.c',
            content: sized('/* Automatically @generated by tree-sitter v0.25.8 */\n', minBytes),
            expected: false,
        },
        {
            name: 'Go header',
            relativePath: 'internal/api.pb.go',
            content: sized('// Code generated by protoc-gen-go. DO NOT EDIT.\n', minBytes),
            expected: false,
        },
        {
            name: 'AUTO-GENERATED header',
            relativePath: 'third_party/languages/go/go_stdlib_data.c',
            content: sized('  // AUTO-GENERATED by scripts/gen-go-stdlib.go - DO NOT EDIT\n', minBytes),
            expected: false,
        },
        {
            name: 'just under size limit',
            relativePath: 'src/parser.c',
            content: sized('/* @generated */\n', minBytes - 1),
            expected: true,
        },
        {
            name: 'marker in string literal',
            relativePath: 'src/parser.c',
            content: sized('const char *banner = "@generated DO NOT EDIT";\n', minBytes),
            expected: true,
        },
        {
            name: 'marker in code',
            relativePath: 'src/parser.c',
            content: sized('int generated = 1; /* DO NOT EDIT */\n', minBytes),
            expected: true,
        },
        {
            name: 'marker after first 1024 bytes',
            relativePath: 'src/parser.c',
            content: sized(`// ${'x'.repeat(1024)}\n// @generated\n`, minBytes),
            expected: true,
        },
        {
            name: 'json extension',
            relativePath: 'data/large.json',
            content: sized('// @generated\n', minBytes),
            expected: true,
        },
        {
            name: 'markdown extension',
            relativePath: 'docs/large.md',
            content: sized('# @generated\n', minBytes),
            expected: true,
        },
    ];

    for (const fixture of cases) {
        const buffer = Buffer.from(fixture.content, 'latin1');
        const syncResult = isIndexableFileObservationByPolicySync(
            fixture.relativePath,
            buffer.length,
            DEFAULT_SUPPORTED_EXTENSIONS,
            () => buffer,
        );
        const asyncResult = await isIndexableFileObservationByPolicy(
            fixture.relativePath,
            buffer.length,
            DEFAULT_SUPPORTED_EXTENSIONS,
            async () => buffer,
        );
        assert.equal(syncResult, fixture.expected, `sync ${fixture.name}`);
        assert.equal(asyncResult, fixture.expected, `async ${fixture.name}`);
        assert.equal(syncResult, asyncResult, `sync/async agreement ${fixture.name}`);
    }
});
