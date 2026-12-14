import type { CapabilityStatus, LanguageCapabilityDeclaration } from './types';

const NONE: CapabilityStatus = 'none';
const DECLARED: CapabilityStatus = 'declared';
const PRODUCTION_READY: CapabilityStatus = 'production_ready';

type DeclarationInput = Omit<LanguageCapabilityDeclaration, 'fixtures'> & {
    readonly fixtures?: LanguageCapabilityDeclaration['fixtures'];
};

function declaration(input: DeclarationInput): LanguageCapabilityDeclaration {
    return {
        ...input,
        fixtures: input.fixtures ?? {},
    };
}

function fullNavigationLanguage(input: {
    readonly languageId: string;
    readonly aliases: readonly string[];
    readonly extensions: readonly string[];
    readonly typeReceiverAware?: boolean;
}): LanguageCapabilityDeclaration {
    return declaration({
        languageId: input.languageId,
        aliases: input.aliases,
        extensions: input.extensions,
        searchEligibility: PRODUCTION_READY,
        parserCapability: PRODUCTION_READY,
        symbolExtractionCapability: PRODUCTION_READY,
        ownerExtractionCapability: PRODUCTION_READY,
        callsCapability: PRODUCTION_READY,
        typeReceiverAwareCapability: input.typeReceiverAware ? PRODUCTION_READY : NONE,
        testReferenceCapability: PRODUCTION_READY,
        publicClaim: input.typeReceiverAware ? 'type_receiver_aware' : 'calls_v0',
    });
}

function parserDeclaredSearchOnlyLanguage(input: {
    readonly languageId: string;
    readonly aliases?: readonly string[];
    readonly extensions: readonly string[];
    readonly filenames?: readonly string[];
}): LanguageCapabilityDeclaration {
    return declaration({
        languageId: input.languageId,
        aliases: input.aliases ?? [],
        extensions: input.extensions,
        ...(input.filenames ? { filenames: input.filenames } : {}),
        searchEligibility: PRODUCTION_READY,
        parserCapability: DECLARED,
        symbolExtractionCapability: NONE,
        ownerExtractionCapability: NONE,
        callsCapability: NONE,
        typeReceiverAwareCapability: NONE,
        testReferenceCapability: NONE,
        publicClaim: 'search_only',
    });
}

function directCallsSymbolLanguage(input: {
    readonly languageId: string;
    readonly aliases: readonly string[];
    readonly extensions: readonly string[];
    readonly typeReceiverAware?: boolean;
    readonly fixtures: Required<Pick<LanguageCapabilityDeclaration['fixtures'], 'navigation' | 'symbols' | 'ownerMetadata' | 'fileOutline' | 'readFileOpenSymbol' | 'calls'>>;
}): LanguageCapabilityDeclaration {
    return declaration({
        ...input,
        searchEligibility: PRODUCTION_READY,
        parserCapability: PRODUCTION_READY,
        symbolExtractionCapability: PRODUCTION_READY,
        ownerExtractionCapability: PRODUCTION_READY,
        callsCapability: PRODUCTION_READY,
        typeReceiverAwareCapability: input.typeReceiverAware ? PRODUCTION_READY : NONE,
        testReferenceCapability: NONE,
        publicClaim: input.typeReceiverAware ? 'type_receiver_aware' : 'calls_v0',
    });
}

function searchOnlyLanguage(input: {
    readonly languageId: string;
    readonly aliases: readonly string[];
    readonly extensions: readonly string[];
    readonly filenames?: readonly string[];
}): LanguageCapabilityDeclaration {
    return declaration({
        ...input,
        searchEligibility: PRODUCTION_READY,
        parserCapability: NONE,
        symbolExtractionCapability: NONE,
        ownerExtractionCapability: NONE,
        callsCapability: NONE,
        typeReceiverAwareCapability: NONE,
        testReferenceCapability: NONE,
        publicClaim: 'search_only',
    });
}

const CMM_DERIVED_SEARCH_ONLY_DECLARATIONS: readonly LanguageCapabilityDeclaration[] = [
    parserDeclaredSearchOnlyLanguage({ languageId: 'ada', extensions: ['.adb', '.ads'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'agda', extensions: ['.agda'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'apex', extensions: ['.cls', '.trigger'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'assembly', extensions: ['.s'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'astro', extensions: ['.astro'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'awk', extensions: ['.awk'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'bash', aliases: ['sh'], extensions: ['.bash', '.sh'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'beancount', extensions: ['.beancount'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'bibtex', extensions: ['.bib'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'bicep', extensions: ['.bicep'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'bitbake', extensions: ['.bb', '.bbappend', '.bbclass', '.inc'] }),
    // Keep `.c` routed through the C++ analyzer until C has separate Satori-native parser proof.
    parserDeclaredSearchOnlyLanguage({ languageId: 'c', extensions: [] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cairo', extensions: ['.cairo'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'capnp', extensions: ['.capnp'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cfml', extensions: ['.cfm'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cfscript', extensions: ['.cfc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'clojure', extensions: ['.clj', '.cljc', '.cljs'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cmake', extensions: ['.cmake'], filenames: ['CMakeLists.txt'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cobol', extensions: ['.cbl', '.cob'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'commonlisp', aliases: ['common-lisp'], extensions: ['.cl', '.lisp', '.lsp'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'crystal', extensions: ['.cr'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'css', extensions: ['.css'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'csv', extensions: ['.csv'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'cuda', extensions: ['.cu', '.cuh'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'dart', extensions: ['.dart'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'devicetree', extensions: ['.dts', '.dtsi', '.overlay'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'diff', extensions: ['.diff', '.patch'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'dlang', aliases: ['d'], extensions: ['.d'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'dockerfile', extensions: ['.dockerfile'], filenames: ['Dockerfile', 'Containerfile'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'dotenv', extensions: ['.env'], filenames: ['.env', '.env.local'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'elixir', extensions: ['.ex', '.exs'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'elm', extensions: ['.elm'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'emacslisp', aliases: ['elisp', 'emacs-lisp'], extensions: ['.el'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'erlang', extensions: ['.erl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'fennel', extensions: ['.fnl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'fish', extensions: ['.fish'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'form', extensions: ['.frm', '.prc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'fortran', extensions: ['.f03', '.f08', '.f90', '.f95'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'fsharp', aliases: ['f#'], extensions: ['.fs', '.fsi', '.fsx'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'func', extensions: ['.fc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gdscript', extensions: ['.gd'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gitattributes', extensions: [], filenames: ['.gitattributes'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gleam', extensions: ['.gleam'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'glsl', extensions: ['.comp', '.frag', '.geom', '.glsl', '.tesc', '.tese', '.vert'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gn', extensions: ['.gn', '.gni'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gomod', extensions: [], filenames: ['go.mod'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gotemplate', extensions: ['.gotmpl', '.tmpl', '.tpl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'graphql', extensions: ['.gql', '.graphql'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'groovy', extensions: ['.gradle', '.groovy'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'hare', extensions: ['.ha'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'haskell', extensions: ['.hs'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'hcl', extensions: ['.hcl', '.tf', '.tfvars', '.tofu'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'hlsl', extensions: ['.fx', '.hlsl', '.hlsli'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'html', extensions: ['.htm', '.html'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'hyprlang', extensions: ['.hl'], filenames: ['hyprland.conf'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'ini', extensions: ['.cfg', '.conf', '.ini'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'ispc', extensions: ['.ispc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'janet', extensions: ['.janet'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'jinja2', extensions: ['.j2', '.jinja', '.jinja2'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'json', extensions: ['.json'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'json5', extensions: ['.json5'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'jsonnet', extensions: ['.jsonnet', '.libsonnet'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'julia', extensions: ['.jl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'kconfig', extensions: [], filenames: ['Kconfig'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'kdl', extensions: ['.kdl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'kotlin', aliases: ['kt'], extensions: ['.kt', '.kts'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'kustomize', extensions: [], filenames: ['Kustomization', 'kustomization.yaml', 'kustomization.yml'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'lean', extensions: ['.lean'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'linkerscript', aliases: ['linker-script'], extensions: ['.ld', '.lds'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'liquid', extensions: ['.liquid'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'llvm_ir', aliases: ['llvm-ir'], extensions: ['.ll'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'lua', extensions: ['.lua'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'luau', extensions: ['.luau'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'magma', extensions: ['.mag', '.magma'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'makefile', extensions: ['.mk'], filenames: ['GNUmakefile', 'Makefile', 'makefile'] }),
    // `.m` defaults to MATLAB like codebase-memory-mcp; detectLanguageId upgrades it to Objective-C or Magma by content.
    parserDeclaredSearchOnlyLanguage({ languageId: 'matlab', extensions: ['.m', '.matlab', '.mlx'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'mermaid', extensions: ['.mermaid', '.mmd'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'meson', extensions: ['.meson'], filenames: ['meson.build', 'meson.options', 'meson_options.txt'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'move', extensions: ['.move'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'nasm', extensions: ['.nasm'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'nickel', extensions: ['.ncl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'nix', extensions: ['.nix'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'ocaml', extensions: ['.ml', '.mli'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'odin', extensions: ['.odin'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'pascal', extensions: ['.dpr', '.lpr', '.pas'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'perl', extensions: ['.pl', '.pm'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'php', extensions: ['.php'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'pine', extensions: ['.pine'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'pkl', extensions: ['.pkl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'po', extensions: ['.po', '.pot'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'pony', extensions: ['.pony'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'powershell', aliases: ['ps'], extensions: ['.ps1', '.psd1', '.psm1'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'prisma', extensions: ['.prisma'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'properties', extensions: ['.properties'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'protobuf', extensions: ['.proto'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'puppet', extensions: ['.pp'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'purescript', extensions: ['.purs'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'qml', extensions: ['.qml'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'r', extensions: ['.r'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'racket', extensions: ['.rkt'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'regex', extensions: ['.re'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'requirements', extensions: [], filenames: ['requirements-dev.txt', 'requirements-test.txt', 'requirements.txt'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'rescript', extensions: ['.res', '.resi'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'ron', extensions: ['.ron'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'rst', aliases: ['restructuredtext'], extensions: ['.rst'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'ruby', aliases: ['rb'], extensions: ['.gemspec', '.rake', '.rb'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'scheme', extensions: ['.scm', '.ss'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'scss', extensions: ['.scss'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'slang', extensions: ['.slang'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'smali', extensions: ['.smali'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'smithy', extensions: ['.smithy'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'solidity', extensions: ['.sol'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'soql', extensions: ['.soql'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'sosl', extensions: ['.sosl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'sql', extensions: ['.sql'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'squirrel', extensions: ['.nut'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'sshconfig', aliases: ['ssh-config'], extensions: [], filenames: ['ssh_config', 'sshd_config'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'starlark', extensions: ['.bzl', '.star'], filenames: ['BUILD', 'BUILD.bazel', 'WORKSPACE', 'WORKSPACE.bazel'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'svelte', extensions: ['.svelte'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'sway', extensions: ['.sw'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'swift', extensions: ['.swift'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'tablegen', extensions: ['.td'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'tcl', extensions: ['.tcl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'teal', extensions: ['.tl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'templ', extensions: ['.templ'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'thrift', extensions: ['.thrift'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'tlaplus', aliases: ['tla+'], extensions: ['.tla'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'toml', extensions: ['.toml'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'typst', extensions: ['.typ'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'verilog', extensions: ['.sv', '.v'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'vhdl', extensions: ['.vhd', '.vhdl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'vimscript', aliases: ['vim'], extensions: ['.vim', '.vimrc'], filenames: ['.vimrc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'vue', extensions: ['.vue'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'wgsl', extensions: ['.wgsl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'wit', extensions: ['.wit'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'wolfram', extensions: ['.wl', '.wls'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'xml', extensions: ['.appxmanifest', '.axaml', '.csproj', '.fsproj', '.manifest', '.nuspec', '.plist', '.props', '.resx', '.runsettings', '.slnx', '.svg', '.targets', '.vbproj', '.xaml', '.xcprivacy', '.xml', '.xsd', '.xsl'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'yaml', extensions: ['.yaml', '.yml'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'zig', extensions: ['.zig'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'zsh', extensions: ['.zsh'], filenames: ['.zprofile', '.zshenv', '.zshrc'] }),
];

const CBM_SEARCH_ONLY_DECLARATIONS: readonly LanguageCapabilityDeclaration[] = [
    parserDeclaredSearchOnlyLanguage({ languageId: 'blade', extensions: ['.blade.php'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'gitignore', extensions: [], filenames: ['.gitignore'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'jsdoc', extensions: ['.jsdoc'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'kubernetes', aliases: ['k8s'], extensions: [] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'openapi', extensions: [], filenames: ['openapi.json', 'swagger.json'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'structured-text', extensions: ['.st'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'systemverilog', extensions: ['.svh'] }),
    parserDeclaredSearchOnlyLanguage({ languageId: 'visual-basic', aliases: ['vbnet'], extensions: ['.vb'] }),
    searchOnlyLanguage({ languageId: 'arkts', aliases: [], extensions: ['.ets'] }),
    searchOnlyLanguage({ languageId: 'chialisp', aliases: [], extensions: ['.clib', '.clinc', '.clsp'] }),
    searchOnlyLanguage({ languageId: 'mojo', aliases: [], extensions: ['.mojo'] }),
    searchOnlyLanguage({ languageId: 'objectscript-routine', aliases: [], extensions: ['.int', '.mac', '.rtn'] }),
    // `.cls` stays on `apex` for extension lookup; detectLanguageId disambiguates `.cls` by content.
    searchOnlyLanguage({ languageId: 'objectscript-udl', aliases: [], extensions: [] }),
    // CBM routes Razor through C# for @page route scanning only; see SATORI_EXTENSION_SPLITS.
    searchOnlyLanguage({ languageId: 'razor', aliases: [], extensions: ['.cshtml', '.razor'] }),
    searchOnlyLanguage({ languageId: 'plsql', aliases: [], extensions: ['.bdy', '.fnc', '.pck', '.pkb', '.pks', '.plb', '.pls', '.plsql', '.tpb', '.tps', '.trg'] }),
];

const SATORI_DECLARATIONS: readonly LanguageCapabilityDeclaration[] = [
    directCallsSymbolLanguage({
        languageId: 'cpp',
        aliases: ['c++'],
        extensions: ['.cpp', '.c', '.h', '.hpp', '.cc', '.ccm', '.cppm', '.cxx', '.hh', '.hxx', '.ixx'],
        fixtures: {
            navigation: [
                'fixtures/navigation/cpp-basic-symbols/expected_symbols.json',
                'fixtures/navigation/cpp-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/cbm-language-call-qualification.test.ts'],
        },
    }),
    directCallsSymbolLanguage({
        languageId: 'csharp',
        aliases: ['cs'],
        extensions: ['.cs'],
        fixtures: {
            navigation: [
                'fixtures/navigation/csharp-basic-symbols/expected_symbols.json',
                'fixtures/navigation/csharp-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/cbm-language-call-qualification.test.ts'],
        },
    }),
    declaration({
        languageId: 'go',
        aliases: [],
        extensions: ['.go'],
        searchEligibility: PRODUCTION_READY,
        parserCapability: PRODUCTION_READY,
        symbolExtractionCapability: PRODUCTION_READY,
        ownerExtractionCapability: PRODUCTION_READY,
        callsCapability: PRODUCTION_READY,
        typeReceiverAwareCapability: NONE,
        testReferenceCapability: PRODUCTION_READY,
        fixtures: {
            navigation: [
                'fixtures/navigation/go-basic-symbols/expected_symbols.json',
                'fixtures/navigation/go-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/go-call-qualification.test.ts'],
        },
        publicClaim: 'calls_v0',
    }),
    directCallsSymbolLanguage({
        languageId: 'java',
        aliases: [],
        extensions: ['.java'],
        typeReceiverAware: true,
        fixtures: {
            navigation: [
                'fixtures/navigation/java-basic-symbols/expected_symbols.json',
                'fixtures/navigation/java-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/cbm-language-call-qualification.test.ts'],
        },
    }),
    fullNavigationLanguage({
        languageId: 'javascript',
        aliases: ['js'],
        extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    }),
    searchOnlyLanguage({
        languageId: 'jupyter',
        aliases: ['ipynb'],
        extensions: ['.ipynb'],
    }),
    parserDeclaredSearchOnlyLanguage({
        languageId: 'justfile',
        aliases: ['just'],
        extensions: ['.just', '.justfile'],
        filenames: ['.justfile', 'Justfile', 'justfile'],
    }),
    parserDeclaredSearchOnlyLanguage({
        languageId: 'objective-c',
        aliases: ['objc', 'objectivec'],
        extensions: ['.mm'],
    }),
    fullNavigationLanguage({
        languageId: 'python',
        aliases: ['py'],
        extensions: ['.py'],
    }),
    directCallsSymbolLanguage({
        languageId: 'rust',
        aliases: ['rs'],
        extensions: ['.rs'],
        fixtures: {
            navigation: [
                'fixtures/navigation/rust-basic-symbols/expected_symbols.json',
                'fixtures/navigation/rust-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/cbm-language-call-qualification.test.ts'],
        },
    }),
    directCallsSymbolLanguage({
        languageId: 'scala',
        aliases: [],
        extensions: ['.sc', '.scala'],
        fixtures: {
            navigation: [
                'fixtures/navigation/scala-basic-symbols/expected_symbols.json',
                'fixtures/navigation/scala-basic-symbols/expected_tool_outputs.json',
            ],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/mcp/src/core/search-group-results.ownership.test.ts'],
            fileOutline: ['packages/mcp/src/tools/file_outline.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            calls: ['packages/core/src/relationships/contributions/syntactic.test.ts'],
        },
    }),
    parserDeclaredSearchOnlyLanguage({
        languageId: 'text',
        aliases: ['md', 'markdown'],
        extensions: ['.md', '.markdown', '.mdx'],
    }),
    fullNavigationLanguage({
        languageId: 'typescript',
        aliases: ['ts', 'tsx'],
        extensions: ['.ts', '.tsx', '.mts', '.cts'],
        typeReceiverAware: true,
    }),
];

// Languages whose symbols come from codebase-memory-mcp's own definition
// extractor (language-analysis/cbm-definition-adapter.ts). A language is listed
// only when the extractor manifest has its module and it passes the parity gate
// in CBM_PARITY_EVIDENCE_FILES (recall and precision >= 0.95, at least one matched
// definition, no extractor errors); capabilities.test.ts recomputes this list
// from that evidence and the manifest. Extended-pack modules ship in
// `@satori-code/core`. Without them those languages degrade to searchable text.
export const CBM_PARITY_EVIDENCE = 'docs/evidence/language-parity/2026-09-27.json';
export const CBM_PARITY_EVIDENCE_FILES = [CBM_PARITY_EVIDENCE, 'docs/evidence/language-parity/2026-10-01.json',
    'docs/evidence/language-parity/2026-12-14-survey.json'] as const;
const BUNDLED_SYMBOL_ADDITIONS = ['cobol', 'fortran', 'llvm_ir', 'objective-c', 'plsql', 'structured-text', 'vimscript', 'visual-basic', 'zsh'];
export const CBM_SYMBOL_LANGUAGE_IDS: readonly string[] = [
    ...BUNDLED_SYMBOL_ADDITIONS,
    'ada', 'agda', 'apex', 'arkts', 'assembly', 'awk', 'bash', 'cairo', 'capnp', 'cfml', 'cfscript',
    'chialisp', 'clojure', 'cmake', 'commonlisp', 'crystal', 'cuda', 'dart', 'dlang', 'elixir', 'elm',
    'emacslisp', 'erlang', 'fennel', 'fish', 'fsharp', 'func', 'gdscript', 'gleam', 'glsl', 'graphql',
    'groovy', 'hare', 'haskell', 'hcl', 'hlsl', 'ini', 'ispc', 'janet', 'julia', 'justfile', 'kconfig',
    'kotlin', 'lean', 'lua', 'luau', 'magma', 'makefile', 'matlab', 'mojo', 'move', 'ocaml', 'odin',
    'pascal', 'perl', 'php', 'pine', 'pony', 'powershell', 'prisma', 'protobuf', 'puppet',
    'purescript', 'qml', 'r', 'racket', 'rescript', 'ruby', 'scheme', 'slang', 'smali', 'smithy',
    'solidity', 'squirrel', 'starlark', 'sway', 'swift', 'tablegen', 'tcl', 'teal', 'templ', 'thrift',
    'tlaplus', 'toml', 'verilog', 'vhdl', 'wgsl', 'wit', 'wolfram', 'zig',
];
const CBM_SYMBOL_LANGUAGES: ReadonlySet<string> = new Set(CBM_SYMBOL_LANGUAGE_IDS);

function cbmSymbolLanguage(searchOnly: LanguageCapabilityDeclaration): LanguageCapabilityDeclaration {
    return declaration({
        ...searchOnly,
        // Symbols come from CBM's extractor; chunking stays bounded text, so the
        // parser is not claimed as an executable AST splitter.
        symbolExtractionCapability: PRODUCTION_READY,
        ownerExtractionCapability: PRODUCTION_READY,
        publicClaim: 'symbol_only',
        fixtures: {
            navigation: [BUNDLED_SYMBOL_ADDITIONS.includes(searchOnly.languageId) ? CBM_PARITY_EVIDENCE_FILES[2]
                : searchOnly.languageId === 'swift' ? CBM_PARITY_EVIDENCE_FILES[1] : CBM_PARITY_EVIDENCE],
            symbols: ['packages/core/src/language-analysis/service.test.ts'],
            ownerMetadata: ['packages/core/src/language-analysis/cbm-definition-adapter.test.ts'],
            fileOutline: ['packages/mcp/src/core/current-source-symbols.test.ts'],
            readFileOpenSymbol: ['packages/mcp/src/core/current-source-symbols.test.ts'],
        },
    });
}

// CBM-symbol languages whose calls the semantic engine also resolves (exact
// static bindings only; receiver dispatch abstains).
export const CBM_CALLS_LANGUAGE_IDS: readonly string[] = ['kotlin', 'php'];
const CBM_CALLS_LANGUAGES: ReadonlySet<string> = new Set(CBM_CALLS_LANGUAGE_IDS);

function cbmCallsLanguage(searchOnly: LanguageCapabilityDeclaration): LanguageCapabilityDeclaration {
    const symbols = cbmSymbolLanguage(searchOnly);
    return declaration({
        ...symbols,
        callsCapability: PRODUCTION_READY,
        publicClaim: 'calls_v0',
        fixtures: {
            ...symbols.fixtures,
            calls: ['packages/core/src/relationships/cbm-language-call-qualification.test.ts'],
        },
    });
}

const DECLARATIONS: readonly LanguageCapabilityDeclaration[] = [
    ...CMM_DERIVED_SEARCH_ONLY_DECLARATIONS,
    ...CBM_SEARCH_ONLY_DECLARATIONS,
    ...SATORI_DECLARATIONS,
].map((item) => {
    if (item.publicClaim !== 'search_only' || !CBM_SYMBOL_LANGUAGES.has(item.languageId)) return item;
    return CBM_CALLS_LANGUAGES.has(item.languageId) ? cbmCallsLanguage(item) : cbmSymbolLanguage(item);
}).sort((a, b) => a.languageId.localeCompare(b.languageId));

const DECLARATION_BY_KEY = new Map<string, LanguageCapabilityDeclaration>();

for (const item of DECLARATIONS) {
    DECLARATION_BY_KEY.set(item.languageId, item);
    for (const alias of item.aliases) {
        DECLARATION_BY_KEY.set(alias.toLowerCase(), item);
    }
}

export function getLanguageCapabilityDeclarations(): readonly LanguageCapabilityDeclaration[] {
    return DECLARATIONS;
}

export function getLanguageCapabilityDeclaration(language: string): LanguageCapabilityDeclaration | undefined {
    const key = String(language || '').trim().toLowerCase();
    if (!key) {
        return undefined;
    }
    return DECLARATION_BY_KEY.get(key);
}

export interface LanguageCapabilityTierCounts {
    readonly totalDeclarations: number;
    readonly recognizedRoutedLanguages: number;
    readonly parserCoveredLanguages: number;
    readonly symbolOnlyLanguages: number;
    readonly callGraphLanguages: number;
}

export function getLanguageCapabilityTierCounts(): LanguageCapabilityTierCounts {
    return {
        totalDeclarations: DECLARATIONS.length,
        recognizedRoutedLanguages: DECLARATIONS.filter((declaration) =>
            declaration.extensions.length > 0 || (declaration.filenames?.length || 0) > 0
        ).length,
        parserCoveredLanguages: DECLARATIONS.filter((declaration) => declaration.parserCapability !== NONE).length,
        symbolOnlyLanguages: DECLARATIONS.filter((declaration) => declaration.publicClaim === 'symbol_only').length,
        callGraphLanguages: DECLARATIONS.filter((declaration) => declaration.callsCapability === PRODUCTION_READY).length,
    };
}
