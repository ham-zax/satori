import test from 'node:test';
import assert from 'node:assert/strict';
import {
    detectLanguageId,
    isSearchableLanguageSource,
    pathDeterminedLanguageId,
    getLanguageCapabilityDeclaration,
    getLanguageCapabilityDeclarations,
    getLanguageAdapterByFilename,
    getLanguageIdFromExtension,
    getLanguageIdFromFilename,
    getSupportedExtensionsForCapability,
    getSupportedFilenamesForCapability,
    isLanguageCapabilitySupportedForExtension,
    isLanguageCapabilitySupportedForFilename,
    isLanguageCapabilitySupportedForLanguage,
} from './registry';

test('language registry is backed by canonical capability declarations', () => {
    const declarations = getLanguageCapabilityDeclarations();
    const languageIds = declarations.map((declaration) => declaration.languageId);

    assert.deepEqual([...languageIds].sort((a, b) => a.localeCompare(b)), languageIds);
    assert.equal(new Set(languageIds).size, languageIds.length);

    const typescript = getLanguageCapabilityDeclaration('typescript');
    assert.equal(typescript?.symbolExtractionCapability, 'production_ready');
    assert.equal(typescript?.ownerExtractionCapability, 'production_ready');
    assert.equal(typescript?.callsCapability, 'production_ready');

    const go = getLanguageCapabilityDeclaration('go');
    assert.equal(go?.searchEligibility, 'production_ready');
    assert.equal(go?.parserCapability, 'production_ready');
    assert.equal(go?.symbolExtractionCapability, 'production_ready');
    assert.equal(go?.ownerExtractionCapability, 'production_ready');
    assert.equal(go?.callsCapability, 'production_ready');
    assert.equal(go?.typeReceiverAwareCapability, 'none');
    assert.equal(go?.testReferenceCapability, 'production_ready');
    assert.equal(go?.publicClaim, 'calls_v0');
});

test('language registry routes modern module and systems extensions through qualified capability tiers', () => {
    assert.equal(getLanguageIdFromExtension('.mts'), 'typescript');
    assert.equal(getLanguageIdFromExtension('cts'), 'typescript');
    assert.equal(getLanguageIdFromExtension('.c'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.cc'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.cxx'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.hh'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.hxx'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.ixx'), 'cpp');
    assert.equal(getLanguageIdFromExtension('.kts'), 'kotlin');

    assert.equal(isLanguageCapabilitySupportedForExtension('.mts', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.mts', 'owner'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.c', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.c', 'astSplitter'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.c', 'owner'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.cc', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.cc', 'owner'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.kts', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.kts', 'owner'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.swift', 'owner'), true);
});

test('language capability tiers expose promoted calls without promoting unrelated graph surfaces', () => {
    for (const language of ['ruby', 'swift']) {
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'search'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'callGraphBuild'), false, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'callGraphQuery'), false, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'testLinks'), false, language);
    }
    for (const language of ['rust', 'java', 'csharp', 'cpp', 'scala', 'kotlin', 'php']) {
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'search'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'callGraphBuild'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'callGraphQuery'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'testLinks'), false, language);
    }
    for (const language of ['go', 'rust', 'java', 'csharp', 'cpp', 'scala']) {
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'symbols'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'owner'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'fileOutline'), true, language);
    }
    // PHP, Ruby, Kotlin, and Swift get symbols through CBM parity evidence (PHP and Kotlin also calls).
    for (const language of ['php', 'ruby', 'kotlin', 'swift']) {
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'symbols'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'owner'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'fileOutline'), true, language);
    }

    assert.equal(isLanguageCapabilitySupportedForLanguage('go', 'callGraphBuild'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('go', 'callGraphQuery'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('go', 'testLinks'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.go', 'callGraphBuild'), true);
    assert.equal(isLanguageCapabilitySupportedForExtension('.go', 'callGraphQuery'), true);
});

test('language registry exposes search-only frontend/style containers until extractors exist', () => {
    for (const extension of ['.vue', '.svelte', '.astro', '.css', '.scss']) {
        assert.equal(isLanguageCapabilitySupportedForExtension(extension, 'search'), true, extension);
        assert.equal(isLanguageCapabilitySupportedForExtension(extension, 'symbols'), false, extension);
        assert.equal(isLanguageCapabilitySupportedForExtension(extension, 'owner'), false, extension);
        assert.equal(isLanguageCapabilitySupportedForExtension(extension, 'fileOutline'), false, extension);
    }
});

test('declared parser catalog entries do not claim executable AST splitter support', () => {
    for (const language of ['zig', 'solidity', 'gleam', 'ruby', 'swift']) {
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'search'), true, language);
        assert.equal(isLanguageCapabilitySupportedForLanguage(language, 'astSplitter'), false, language);
    }
    // CBM-promoted languages outline through extracted symbols, not an AST splitter,
    // even where the semantic engine also resolves their calls.
    assert.equal(isLanguageCapabilitySupportedForLanguage('kotlin', 'astSplitter'), false);
    assert.equal(isLanguageCapabilitySupportedForLanguage('kotlin', 'fileOutline'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('swift', 'fileOutline'), true);

    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'astSplitter'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('go', 'astSplitter'), true);
});

test('language registry routes special filenames to their languages without call graphs', () => {
    // Makefile, CMake, and justfile are symbol-only through CBM parity evidence; Dockerfile stays search-only.
    const expected: Array<[string, string, boolean]> = [
        ['Dockerfile', 'dockerfile', false],
        ['services/api/Dockerfile', 'dockerfile', false],
        ['Makefile', 'makefile', true],
        ['CMakeLists.txt', 'cmake', true],
        ['justfile', 'justfile', true],
        ['Justfile', 'justfile', true],
    ];

    for (const [filename, language, owner] of expected) {
        assert.equal(getLanguageIdFromFilename(filename), language, filename);
        assert.equal(getLanguageAdapterByFilename(filename)?.id, language, filename);
        assert.equal(isLanguageCapabilitySupportedForFilename(filename, 'search'), true, filename);
        assert.equal(isLanguageCapabilitySupportedForFilename(filename, 'owner'), owner, filename);
        assert.equal(isLanguageCapabilitySupportedForFilename(filename, 'callGraphBuild'), false, filename);
    }
});

test('language registry routes Containerfile, Terraform variable files, and Kustomization', () => {
    assert.equal(getLanguageIdFromFilename('Containerfile'), 'dockerfile');
    assert.equal(getLanguageIdFromFilename('deploy/Containerfile'), 'dockerfile');
    assert.equal(getLanguageIdFromExtension('.tfvars'), 'hcl');
    assert.equal(getLanguageIdFromExtension('tofu'), 'hcl');
    assert.equal(getLanguageIdFromFilename('infra/prod.tfvars'), 'hcl');
    assert.equal(getLanguageIdFromFilename('infra/main.tofu'), 'hcl');
    assert.equal(getLanguageIdFromFilename('Kustomization'), 'kustomize');
    assert.equal(getLanguageIdFromFilename('deploy/Kustomization'), 'kustomize');

    assert.equal(pathDeterminedLanguageId('deploy/Containerfile'), 'dockerfile');
    assert.equal(pathDeterminedLanguageId('infra/prod.tfvars'), 'hcl');
    assert.equal(pathDeterminedLanguageId('infra/main.tofu'), 'hcl');
    assert.equal(pathDeterminedLanguageId('deploy/Kustomization'), 'kustomize');
    assert.equal(isSearchableLanguageSource('deploy/Containerfile', ''), true);
    assert.equal(isSearchableLanguageSource('infra/main.tofu', ''), true);
    assert.equal(isSearchableLanguageSource('deploy/Kustomization', ''), true);

    // The new routes inherit their language's existing tier; they add no navigation support.
    assert.equal(isLanguageCapabilitySupportedForFilename('Containerfile', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForFilename('Containerfile', 'symbols'), false);
    assert.equal(isLanguageCapabilitySupportedForFilename('Kustomization', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForFilename('Kustomization', 'symbols'), false);
    for (const extension of ['.tfvars', '.tofu']) {
        for (const capability of ['search', 'symbols', 'owner', 'fileOutline', 'callGraphBuild'] as const) {
            assert.equal(
                isLanguageCapabilitySupportedForExtension(extension, capability),
                isLanguageCapabilitySupportedForExtension('.hcl', capability),
                `${extension} ${capability}`,
            );
        }
    }
});

test('language registry exposes one canonical capability set', () => {
    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'symbols'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'callGraphBuild'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'callGraphQuery'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'fileOutline'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('typescript', 'testLinks'), true);

    assert.equal(isLanguageCapabilitySupportedForLanguage('vue', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('vue', 'symbols'), false);
});

test('language registry reports deterministic capability extension and filename sets', () => {
    assert.deepEqual(
        getSupportedExtensionsForCapability('owner').filter((extension) => ['.cts', '.mts', '.ts', '.tsx'].includes(extension)),
        ['.cts', '.mts', '.ts', '.tsx']
    );
    assert.ok(getSupportedExtensionsForCapability('search').includes('.vue'));
    assert.ok(!getSupportedExtensionsForCapability('owner').includes('.vue'));
    const searchableFilenames = getSupportedFilenamesForCapability('search');
    assert.deepEqual([...searchableFilenames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), searchableFilenames);
    for (const filename of [
        'CMakeLists.txt',
        'Dockerfile',
        'Justfile',
        'Kconfig',
        'Makefile',
        'go.mod',
        'justfile',
        'kustomization.yaml',
        'requirements.txt',
    ]) {
        assert.ok(searchableFilenames.includes(filename), filename);
    }
    assert.deepEqual(getSupportedFilenamesForCapability('owner'), [
        '.justfile', '.vimrc', '.zprofile', '.zshenv', '.zshrc', 'BUILD', 'BUILD.bazel', 'CMakeLists.txt',
        'GNUmakefile', 'Justfile', 'Kconfig', 'Makefile', 'WORKSPACE', 'WORKSPACE.bazel', 'justfile', 'makefile',
    ]);
    assert.ok(!getSupportedFilenamesForCapability('owner').includes('Dockerfile'));
});

test('content detection keeps filename and extension authoritative', async () => {
    assert.equal(detectLanguageId('src/app.py', '#!/usr/bin/env node\n'), 'python');
    assert.equal(detectLanguageId('Makefile', '#!/bin/bash\n'), 'makefile');
});

test('content detection routes extensionless scripts by shebang like codebase-memory-mcp', async () => {
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env python3.12\nprint(1)\n'), 'python');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/python3\n'), 'python');
    assert.equal(detectLanguageId('bin/tool', '#!/bin/sh\n'), 'bash');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env -S node --no-warnings\r\n'), 'javascript');
    assert.equal(detectLanguageId('bin/tool', '#!/bin/zsh\n'), 'zsh');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env ruby\n'), 'ruby');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env python-wrapper\n'), 'text');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env PYTHON=x python\n'), 'text');
    assert.equal(detectLanguageId('bin/tool', 'no shebang\n'), 'text');
    assert.equal(detectLanguageId('bin/tool', '#!/usr/bin/env python\n', 'unknown'), 'python');
    assert.equal(detectLanguageId('bin/tool', 'plain', 'unknown'), 'unknown');
});

test('content detection disambiguates .m between Objective-C, Magma, and MATLAB', async () => {
    assert.equal(detectLanguageId('App/View.m', '#import <UIKit/UIKit.h>\n@implementation View\n@end\n'), 'objective-c');
    assert.equal(detectLanguageId('alg/f.m', 'intrinsic Foo(x) -> RngIntElt\n  return x;\nend intrinsic;\n'), 'magma');
    assert.equal(detectLanguageId('alg/g.m', 'procedure Bar(x)\n  print x;\n'), 'magma');
    assert.equal(detectLanguageId('sci/solve.m', 'function y = solve(x)\n  y = x;\nend\n'), 'matlab');
    assert.equal(detectLanguageId('sci/empty.m', ''), 'matlab');
    assert.equal(detectLanguageId('App/View.mm', '@implementation View\n'), 'objective-c');
});

test('content detection disambiguates .cls between ObjectScript UDL, Salesforce Apex, and VB6', async () => {
    assert.equal(
        detectLanguageId('Demo/Widget.cls', 'Class Demo.Widget Extends %RegisteredObject {\n  Method Run() As %Status {\n    Quit $$$OK\n  }\n}\n'),
        'objectscript-udl',
    );
    assert.equal(detectLanguageId('Indented.cls', '  Class Demo.Widget {}'), 'objectscript-udl');
    assert.equal(detectLanguageId('Commented.cls', '/*\nVERSION 1.0 CLASS\n*/\npublic class Demo {}'), 'apex');
    assert.equal(detectLanguageId('AttrOnly.cls', 'Attribute VB_Name = "Demo"'), 'text');
    assert.equal(detectLanguageId('Simple.cls', 'Class Simple Extends %Persistent\n{\n}\n'), 'objectscript-udl');
    assert.equal(detectLanguageId('Foo.cls', 'Class Foo { ClassMethod Bar() As %String {} }\n'), 'objectscript-udl');
    assert.equal(detectLanguageId('Multi.cls', 'Class Multi Extends (%Persistent, %XML.Adaptor)\n{\n}\n'), 'objectscript-udl');
    assert.equal(detectLanguageId('Body.cls', 'Class Body\n{\nProperty Name As %String;\nParameter VER = 1;\nStorage Default\n{\n}\n}\n'), 'objectscript-udl');

    assert.equal(detectLanguageId('classes/AccountService.cls', 'public with sharing class AccountService {\n    public static void run() {}\n}\n'), 'apex');
    assert.equal(detectLanguageId('classes/MyBatch.cls', 'global class MyBatch {\n    global void execute() {}\n}\n'), 'apex');
    assert.equal(detectLanguageId('classes/Plain.cls', 'Class PlainNoUdlMarkers {\n    void run() {}\n}\n'), 'apex');
    assert.equal(
        detectLanguageId('classes/CommentedApex.cls', 'Class Demo {\n    // Property example As String\n    /* Method Foo() As %Status */\n    String note = \'Parameter X = 1\';\n    void run() {}\n}\n'),
        'apex',
    );
    assert.equal(
        detectLanguageId('classes/HeaderCommentApex.cls', '// Class Demo.Fake Extends %RegisteredObject\nClass Demo {\n    /* Extends %Persistent */\n    void run() {}\n}\n'),
        'apex',
    );

    const vb6 = 'VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1\nEND\nAttribute VB_Name = "Customer"\n';
    assert.equal(detectLanguageId('vb6/Customer.cls', vb6), 'text');
    assert.equal(detectLanguageId('vb6/Customer.cls', vb6, 'unknown'), 'unknown');
    assert.equal(detectLanguageId('vb6/AttrOnly.cls', 'Attribute VB_GlobalNameSpace = False\nAttribute VB_Creatable = True\n', 'unknown'), 'unknown');
    assert.equal(detectLanguageId('vb6/BeginOnly.cls', 'BEGIN\r\n  MultiUse = -1\r\nEND\r\n', 'unknown'), 'unknown');
    assert.equal(detectLanguageId('vb6/BomBegin.cls', '\uFEFFBEGIN\n  MultiUse = -1\nEND\n'), 'text');
    assert.equal(detectLanguageId('vb6/BomBegin.cls', '\uFEFFBEGIN\n  MultiUse = -1\nEND\n', 'unknown'), 'unknown');
    assert.equal(detectLanguageId('vb6/BomVersion.cls', '\uFEFFVERSION 1.0 CLASS\n'), 'text');
    assert.equal(detectLanguageId('vb6/BomVersion.cls', '\uFEFFVERSION 1.0 CLASS\n', 'unknown'), 'unknown');
    assert.equal(detectLanguageId('mypkg/Widget.cls', 'Class mypkg.Widget Extends %RegisteredObject {}\n'), 'objectscript-udl');
    assert.equal(detectLanguageId('My_Pkg/My_Widget.cls', 'Class My_Pkg.My_Widget {}\n'), 'objectscript-udl');

    assert.equal(isLanguageCapabilitySupportedForLanguage('objectscript-udl', 'search'), true);
    assert.equal(isLanguageCapabilitySupportedForLanguage('objectscript-udl', 'symbols'), false);
    assert.equal(isLanguageCapabilitySupportedForLanguage('objectscript-udl', 'fileOutline'), false);
});

test('path-determined language defers to content only for .m, .cls, and unrecognized files', async () => {
    assert.equal(pathDeterminedLanguageId('src/a.go'), 'go');
    assert.equal(pathDeterminedLanguageId('Makefile'), 'makefile');
    assert.equal(pathDeterminedLanguageId('triggers/Account.trigger'), 'apex');
    assert.equal(pathDeterminedLanguageId('Demo.cls'), undefined);
    assert.equal(pathDeterminedLanguageId('sci/solve.m'), undefined);
    assert.equal(pathDeterminedLanguageId('bin/tool'), undefined);
    assert.equal(isSearchableLanguageSource('bin/tool', '#!/usr/bin/env python\n'), true);
    assert.equal(isSearchableLanguageSource('bin/notes', 'notes\n'), false);
    assert.equal(isSearchableLanguageSource('src/a.go', ''), true);
    assert.equal(
        isSearchableLanguageSource('vb6/Customer.cls', 'VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1\nEND\nAttribute VB_Name = "Customer"\n'),
        false,
    );
    assert.equal(isSearchableLanguageSource('Demo/Widget.cls', 'Class Demo.Widget Extends %RegisteredObject {}\n'), true);
    assert.equal(isSearchableLanguageSource('classes/AccountService.cls', 'public with sharing class AccountService {}\n'), true);
});

test('CBM filename and compound suffix routes agree with source detection', () => {
    for (const [file, language] of [
        ['settings/.ssh/config', 'sshconfig'], ['views/card.blade.php', 'blade'], ['lib/card.php', 'php'], ['module.st', 'structured-text'],
        ['Widget.vb', 'visual-basic'], ['api/openapi.json', 'openapi'], ['api/config.json', 'json'],
        ['.gitignore', 'gitignore'], ['ports.svh', 'systemverilog'], ['notes.jsdoc', 'jsdoc'],
    ]) {
        assert.equal(getLanguageIdFromFilename(file), language, file);
        assert.equal(pathDeterminedLanguageId(file), language, file);
        assert.equal(detectLanguageId(file, ''), language, file);
    }
});
