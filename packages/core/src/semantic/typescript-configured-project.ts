import { createHash } from 'node:crypto';
import path from 'node:path';
import { TextDecoder } from 'node:util';

import * as ts from './typescript-api';
import { serverFS } from './typescript-api';
import { TypeScriptProgramSession } from './typescript-program-session';
import { readTypeScriptFileBytes, TypeScriptReadLimitError, TYPESCRIPT_METADATA_FILE_BYTES } from './typescript-bounded-reader';
import type { TypeScriptFsBoundary } from './typescript-fs-boundary';

export interface TypeScriptConfiguredProjectIdentity {
    readonly compilerVersion: string;
    readonly configPath: string;
    readonly compilerOptionsHash: string;
    readonly rootFilesHash: string;
    readonly projectReferencesHash: string;
    readonly projectHash: string;
}

export interface TypeScriptConfiguredProject {
    readonly configPath: string;
    /** Config and metadata paths read by the compiler, including missing candidates. */
    readonly configFiles: readonly string[];
    readonly fileNames: readonly string[];
    readonly options: ts.CompilerOptions;
    readonly projectReferences?: readonly ts.ProjectReference[];
    readonly errors: readonly ts.Diagnostic[];
    readonly identity: TypeScriptConfiguredProjectIdentity;
}

export interface TypeScriptDefinitionInfo {
    readonly fileName: string;
    readonly name: string;
    readonly kind: string;
    readonly span: { readonly start: number; readonly end: number };
    readonly isAlias: boolean;
    readonly unresolvedAlias: boolean;
}

export interface TypeScriptSemanticWalkMeasurement {
    readonly fileName: string;
    readonly callCount: number;
    readonly resolvedSignatureCount: number;
    readonly durationMs: number;
}

export interface TypeScriptSourceBudget {
    readonly maxFileBytes: number;
    readonly maxProjectBytes: number;
}

export class TypeScriptSourceBudgetTracker {
    private readonly admittedBytesByFile = new Map<string, number>();
    private totalBytes = 0;
    private failureMessage?: string;

    constructor(private readonly budget: TypeScriptSourceBudget) {}

    get maxFileBytes(): number { return this.budget.maxFileBytes; }
    get maxProjectBytes(): number { return this.budget.maxProjectBytes; }

    admit(fileName: string, bytes: number): boolean {
        if (this.failureMessage) return false;
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
            this.failureMessage = `TypeScript semantic source '${fileName}' has an invalid byte size.`;
            return false;
        }
        if (bytes > this.budget.maxFileBytes) {
            this.failureMessage = `TypeScript semantic source '${fileName}' is ${bytes} bytes, exceeding the ${this.budget.maxFileBytes} byte per-file budget.`;
            return false;
        }
        const previous = this.admittedBytesByFile.get(fileName) ?? 0;
        const nextTotal = this.totalBytes - previous + bytes;
        if (nextTotal > this.budget.maxProjectBytes) {
            this.failureMessage = `TypeScript semantic project source bytes would reach ${nextTotal}, exceeding the ${this.budget.maxProjectBytes} byte project budget while admitting '${fileName}'.`;
            return false;
        }
        this.admittedBytesByFile.set(fileName, bytes);
        this.totalBytes = nextTotal;
        return true;
    }

    getFailureMessage(): string | undefined {
        return this.failureMessage;
    }

    forget(fileName: string): void {
        this.totalBytes -= this.admittedBytesByFile.get(fileName) ?? 0;
        this.admittedBytesByFile.delete(fileName);
    }

    reset(): void {
        this.admittedBytesByFile.clear();
        this.totalBytes = 0;
        this.failureMessage = undefined;
    }
}

function hash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizedPath(filePath: string): string {
    return path.resolve(filePath).replace(/\\/g, '/');
}

const SINGLE_PATH_COMPILER_OPTIONS = new Set([
    'baseUrl',
    'declarationDir',
    'outDir',
    'outFile',
    'pathsBasePath',
    'project',
    'rootDir',
    'tsBuildInfoFile',
]);

const OPTIONAL_ABSOLUTE_PATH_COMPILER_OPTIONS = new Set([
    'mapRoot',
    'sourceRoot',
]);

const PATH_ARRAY_COMPILER_OPTIONS = new Set([
    'rootDirs',
    'typeRoots',
]);

/**
 * Returns a root-relative POSIX path when `filePath` is inside `rootPath`
 * (or `.` for `rootPath` itself), and otherwise keeps the normalized absolute
 * path so files outside the root never collide across different folders.
 */
export function rootRelativeOrAbsolutePath(rootPath: string | undefined, filePath: string): string {
    const normalized = normalizedPath(filePath);
    if (!rootPath) return normalized;
    const normalizedRoot = normalizedPath(rootPath);
    if (normalized === normalizedRoot) return '.';
    const relative = path.relative(normalizedRoot, normalized).replace(/\\/g, '/');
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return relative;
    }
    return normalized;
}

export function normalizeCompilerOptionsIdentity(
    options: ts.CompilerOptions,
    rootPath?: string,
): Record<string, unknown> {
    const rawOptions = options as Record<string, unknown>;
    const pathsBase = typeof rawOptions.pathsBasePath === 'string' && rawOptions.pathsBasePath.length > 0
        ? normalizedPath(rawOptions.pathsBasePath)
        : typeof rawOptions.baseUrl === 'string' && rawOptions.baseUrl.length > 0
            ? normalizedPath(rawOptions.baseUrl)
            : typeof rawOptions.configFilePath === 'string' && rawOptions.configFilePath.length > 0
                ? path.dirname(normalizedPath(rawOptions.configFilePath))
                : undefined;
    const entries = Object.entries(options)
        .filter(([key]) => key !== 'configFilePath')
        .sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(entries.map(([key, value]) => {
        if (typeof value === 'string' && value.length > 0) {
            if (SINGLE_PATH_COMPILER_OPTIONS.has(key) || (OPTIONAL_ABSOLUTE_PATH_COMPILER_OPTIONS.has(key) && path.isAbsolute(value))) {
                return [key, rootRelativeOrAbsolutePath(rootPath, value)];
            }
            return [key, value];
        }
        if (Array.isArray(value)) {
            if (PATH_ARRAY_COMPILER_OPTIONS.has(key)) {
                return [key, value.map((entry) => (
                    typeof entry === 'string' && entry.length > 0 && path.isAbsolute(entry)
                        ? rootRelativeOrAbsolutePath(rootPath, entry)
                        : entry
                ))];
            }
            return [key, [...value]];
        }
        if (value && typeof value === 'object') {
            const record = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
            if (key === 'paths') {
                return [key, Object.fromEntries(record.map(([pattern, targets]) => [
                    pattern,
                    Array.isArray(targets)
                        ? targets.map((entry) => {
                            if (typeof entry !== 'string' || entry.length === 0) return entry;
                            if (path.isAbsolute(entry)) return rootRelativeOrAbsolutePath(rootPath, entry);
                            if (rootPath && pathsBase) {
                                const resolved = normalizedPath(path.resolve(pathsBase, entry));
                                if (rootRelativeOrAbsolutePath(rootPath, resolved) === resolved) return resolved;
                            }
                            return entry;
                        })
                        : targets,
                ]))];
            }
            return [key, Object.fromEntries(record)];
        }
        return [key, value];
    }));
}

function normalizedReferences(
    references: readonly ts.ProjectReference[] | undefined,
    rootPath?: string,
): readonly Record<string, unknown>[] {
    return (references ?? [])
        .map((reference) => ({
            path: rootRelativeOrAbsolutePath(rootPath, reference.path),
            circular: reference.circular ?? false,
        }))
        .sort((left, right) => String(left.path).localeCompare(String(right.path)));
}

function diagnosticText(diagnostic: ts.Diagnostic): string {
    return diagnostic.text;
}

/** A tsconfig/jsconfig that cannot be read or parsed as JSON; callers may skip that config. */
export class TypeScriptConfigReadError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TypeScriptConfigReadError';
    }
}

const MAX_TYPESCRIPT_CONFIG_BYTES = TYPESCRIPT_METADATA_FILE_BYTES;
const MAX_TYPESCRIPT_CONFIG_READS = 64;

type ConfigProbe = 'fileExists' | 'directoryExists' | 'getAccessibleEntries' | 'realpath' | 'stat' | 'isAllowedPath' | 'isInsideRepoRoot';
type ConfigProof = {
    project: TypeScriptConfiguredProject;
    probes: [ConfigProbe, string, string | undefined][];
    reads: Map<string, string | undefined>;
};

/** One compiler per discovery. Retain parsed data only, never a compiler across calls. */
export class TypeScriptConfigBatch {
    private api?: InstanceType<typeof ts.API>;
    private read?: (file: string) => string | undefined;
    private probes: ConfigProof['probes'] = [];
    readonly verified = new Map<string, ConfigProof>();

    constructor(
        private readonly boundary: TypeScriptFsBoundary,
        private readonly previous?: ReadonlyMap<string, ConfigProof>,
    ) {}

    lookup(file: string, read: (file: string) => string | undefined): TypeScriptConfiguredProject | undefined {
        const proof = this.previous?.get(file);
        if (!proof || proof.probes.some(([kind, name, value]) => JSON.stringify(this.boundary[kind](name)) !== value)) return;
        for (const [name, digest] of proof.reads) {
            const content = read(name);
            if ((content === undefined ? undefined : hash(content)) !== digest) return;
        }
        this.verified.set(file, proof);
        return proof.project;
    }

    begin(read: (file: string) => string | undefined): InstanceType<typeof ts.API> {
        this.read = read;
        this.probes = [];
        // Replay the actual resolver answers, including negative probes and
        // filtered directory listings. A config's stat alone misses new members.
        const observe = <T>(kind: ConfigProbe, name: string, value: T): T => {
            this.probes.push([kind, name, JSON.stringify(value)]);
            return value;
        };
        const boundary = this.boundary;
        return this.api ??= new ts.API({ runExternalCode: false, fs: {
            writeFile: serverFS.noop, removeFile: serverFS.noop,
            readFile: file => observe('isAllowedPath', file, boundary.isAllowedPath(file)) ? this.read!(file) : undefined,
            fileExists: file => observe('fileExists', file, boundary.fileExists(file)),
            directoryExists: dir => observe('directoryExists', dir, boundary.directoryExists(dir)),
            getAccessibleEntries: dir => observe('getAccessibleEntries', dir, boundary.getAccessibleEntries(dir)),
            realpath: file => observe('realpath', file, boundary.realpath(file)),
            stat: file => observe('stat', file, boundary.stat(file)),
        } });
    }

    remember(project: TypeScriptConfiguredProject, reads: Map<string, string | undefined>, rawFiles: readonly string[]): void {
        if (project.errors.length || rawFiles.length !== project.fileNames.length) return;
        for (const name of rawFiles) this.probes.push(['isAllowedPath', name, 'true']);
        for (const ref of project.projectReferences ?? []) this.probes.push(['isInsideRepoRoot', ref.path, 'true']);
        this.verified.set(project.configPath, {
            project, probes: this.probes,
            reads: new Map([...reads].map(([name, text]) => [name, text === undefined ? undefined : hash(text)])),
        });
    }

    close(): void { this.api?.close(); }
}

export function loadTypeScriptConfiguredProject(
    configPath: string,
    options?: {
        readonly boundary?: TypeScriptFsBoundary;
        readonly batch?: TypeScriptConfigBatch;
        readonly rootPath?: string;
    },
): TypeScriptConfiguredProject {
    const boundary = options?.boundary;
    const absoluteConfigPath = normalizedPath(configPath);
    if (boundary && !boundary.isInsideRepoRoot(absoluteConfigPath)) {
        throw new TypeScriptConfigReadError(`TypeScript config '${absoluteConfigPath}' resolves outside the repository boundary.`);
    }
    let reads = 0;
    let readFailure: string | undefined;
    const configReads = new Map<string, string | undefined>();
    // Bound all config/metadata reads through TypeScript's own resolver. The total
    // read budget also bounds extends depth without copying compiler resolution rules.
    const readFile = (fileName: string): string | undefined => {
        if (readFailure) return undefined;
        if (boundary && !boundary.isAllowedPath(fileName)) return undefined;
        if (configReads.has(fileName)) return configReads.get(fileName);
        if (++reads > MAX_TYPESCRIPT_CONFIG_READS) {
            readFailure = `TypeScript config read budget exceeded ${MAX_TYPESCRIPT_CONFIG_READS} files.`;
            return undefined;
        }
        try {
            const content = readTypeScriptFileBytes(fileName, MAX_TYPESCRIPT_CONFIG_BYTES, boundary);
            // Match the compiler's UTF-8 and UTF-16 BOM support.
            const encoding = content[0] === 0xff && content[1] === 0xfe ? 'utf-16le'
                : content[0] === 0xfe && content[1] === 0xff ? 'utf-16be' : 'utf-8';
            const text = new TextDecoder(encoding).decode(content);
            configReads.set(fileName, text);
            return text;
        } catch (error) {
            if (error instanceof TypeScriptReadLimitError) {
                readFailure = `TypeScript config '${fileName}' exceeds the ${MAX_TYPESCRIPT_CONFIG_BYTES} byte budget.`;
            }
            configReads.set(fileName, undefined);
            return undefined;
        }
    };
    if (options?.batch) {
        const cached = options.batch.lookup(absoluteConfigPath, readFile);
        if (cached && !readFailure) return cached;
        configReads.clear();
        reads = 0;
        readFailure = undefined;
    }
    readFile(absoluteConfigPath);
    if (readFailure) throw new TypeScriptConfigReadError(readFailure);
    const api = options?.batch?.begin(readFile) ?? new ts.API({
        runExternalCode: false,
        fs: boundary
            ? boundary.createConfigFileSystemCallbacks(readFile)
            : {
                directoryExists: serverFS.useOS, fileExists: serverFS.useOS,
                getAccessibleEntries: serverFS.useOS, realpath: serverFS.useOS,
                stat: serverFS.useOS, writeFile: serverFS.noop, removeFile: serverFS.noop,
                readFile,
            },
    });
    try {
        const configRead = api.readConfigFile(absoluteConfigPath);
        if (readFailure) throw new TypeScriptConfigReadError(readFailure);
        if (configRead.error) {
            throw new TypeScriptConfigReadError(`Unable to read TypeScript config '${absoluteConfigPath}': ${diagnosticText(configRead.error)}`);
        }
        const parsed = api.parseConfigFile(absoluteConfigPath);
        if (readFailure) throw new TypeScriptConfigReadError(readFailure);
        // TypeScript owns cycle detection; callers already skip configs with this error type.
        const cycle = parsed.errors.find(error => error.code === 18000);
        if (cycle) throw new TypeScriptConfigReadError(diagnosticText(cycle));

        const rawFileNames = parsed.fileNames.map(normalizedPath);
        const fileNames = (boundary
            ? rawFileNames.filter((file) => boundary.isAllowedPath(file))
            : rawFileNames
        ).sort();
        const projectReferences = boundary && parsed.projectReferences
            ? parsed.projectReferences.filter((reference) => boundary.isInsideRepoRoot(reference.path))
            : parsed.projectReferences;
        const compilerOptions = {
            ...parsed.options,
            noEmit: true,
        };
        const identityRoot = options?.rootPath ? normalizedPath(options.rootPath) : undefined;
        const configFiles = [...configReads.keys()].map(normalizedPath).sort();
        const configFilesIdentity = configFiles
            .map((file) => rootRelativeOrAbsolutePath(identityRoot, file))
            .sort();
        const optionsIdentity = normalizeCompilerOptionsIdentity(compilerOptions, identityRoot);
        const rootFilesIdentity = fileNames
            .map((file) => rootRelativeOrAbsolutePath(identityRoot, file))
            .sort();
        const referenceIdentity = normalizedReferences(projectReferences, identityRoot);
        const identityInput = {
            compilerVersion: ts.version,
            configPath: rootRelativeOrAbsolutePath(identityRoot, absoluteConfigPath),
            configFiles: configFilesIdentity,
            compilerOptions: optionsIdentity,
            rootFiles: rootFilesIdentity,
            projectReferences: referenceIdentity,
        };

        const project: TypeScriptConfiguredProject = {
            configPath: absoluteConfigPath,
            configFiles,
            fileNames,
            options: compilerOptions,
            ...(projectReferences ? { projectReferences } : {}),
            errors: parsed.errors,
            identity: {
                compilerVersion: ts.version,
                configPath: absoluteConfigPath,
                compilerOptionsHash: hash(optionsIdentity),
                rootFilesHash: hash(rootFilesIdentity),
                projectReferencesHash: hash(referenceIdentity),
                projectHash: hash(identityInput),
            },
        };
        if (parsed.projectReferences?.length === projectReferences?.length) {
            options?.batch?.remember(project, configReads, rawFileNames);
        }
        return project;
    } finally { if (!options?.batch) api.close(); }
}

export class TypeScriptLanguageServiceSession {
    private project: TypeScriptConfiguredProject;
    private session: TypeScriptProgramSession;
    private readonly sourceBudget?: TypeScriptSourceBudgetTracker;
    private readonly boundary?: TypeScriptFsBoundary;

    constructor(
        configPath: string,
        resourceBudget?: TypeScriptSourceBudget,
        /** A parsed project whose witness the caller already verified. */
        project?: TypeScriptConfiguredProject,
        boundary?: TypeScriptFsBoundary,
    ) {
        this.boundary = boundary;
        this.project = project ?? loadTypeScriptConfiguredProject(configPath, { boundary });
        this.sourceBudget = resourceBudget ? new TypeScriptSourceBudgetTracker(resourceBudget) : undefined;
        this.session = this.createSession();
    }

    get identity(): TypeScriptConfiguredProjectIdentity { return this.project.identity; }
    get configuredFiles(): readonly string[] { return this.project.fileNames; }
    get projectReferences(): readonly ts.ProjectReference[] { return this.project.projectReferences ?? []; }
    get options(): ts.CompilerOptions { return this.project.options; }
    getApi(): InstanceType<typeof ts.API> { return this.session.getApi(); }
    getProgram(): ts.Program { return this.session.getProgram(); }
    getResourceLimitFailure(): string | undefined { return this.session.getResourceLimitFailure(); }
    resolveModuleName(containingFile: string, specifier: string, mode: ts.ResolutionMode): string | undefined {
        return this.session.resolveModuleName(containingFile, specifier, mode);
    }

    getDefinitionAtPosition(fileName: string, position: number): readonly TypeScriptDefinitionInfo[] {
        const program = this.getProgram();
        const source = program.getSourceFile(normalizedPath(fileName));
        if (!source) return [];
        if (!Number.isSafeInteger(position) || position < 0 || position > source.text.length) return [];
        const touching = ts.getTouchingPropertyName(source, position);
        if (!ts.isIdentifier(touching) && !ts.isPrivateIdentifier(touching) && !ts.isStringLiteral(touching)) return [];
        const checker = program.getProject().checker;
        const symbol = checker.getSymbolAtPosition(source.fileName, position);
        if (!symbol) return [];
        const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
        const aliased = isAlias ? checker.getAliasedSymbol(symbol) : undefined;
        const unresolvedAlias = aliased !== undefined && checker.isUnknownSymbol(aliased);
        const target = aliased !== undefined && !unresolvedAlias ? aliased : symbol;
        return target.declarations.flatMap(handle => {
            const declaration = handle.resolve();
            if (!declaration) return [];
            const declarationSource = declaration.getSourceFile();
            const spanNode = ts.getNameOfDeclaration(declaration) ?? declaration;
            return [{
                fileName: normalizedPath(declarationSource.fileName),
                name: target.name,
                kind: ts.formatSyntaxKind(declaration.kind),
                span: { start: spanNode.getStart(declarationSource), end: spanNode.end },
                isAlias,
                unresolvedAlias,
            }];
        });
    }

    updateFile(fileName: string, source: string): void { this.session.updateFile(fileName, source); }
    invalidateFile(fileName: string): void { this.session.invalidateFile(fileName); }
    clearFileOverride(fileName: string): void { this.session.clearFileOverride(fileName); }

    refreshConfiguration(): boolean {
        const next = loadTypeScriptConfiguredProject(this.project.configPath, { boundary: this.boundary });
        if (next.identity.projectHash === this.project.identity.projectHash) return false;
        this.session.dispose();
        this.project = next;
        this.sourceBudget?.reset();
        this.session = this.createSession();
        return true;
    }

    measureSemanticWalk(fileName: string): TypeScriptSemanticWalkMeasurement {
        const absoluteFileName = normalizedPath(fileName);
        const program = this.getProgram();
        const sourceFile = program.getSourceFile(absoluteFileName);
        if (!sourceFile) throw new Error(`TypeScript source '${absoluteFileName}' is not in the configured program.`);
        const checker = program.getProject().checker;
        const startedAt = performance.now();
        let callCount = 0;
        let resolvedSignatureCount = 0;
        const visit = (node: ts.Node): void => {
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                callCount++;
                if (!checker.isUnknownSignature(checker.getResolvedSignature(node))) resolvedSignatureCount++;
            }
            node.forEachChild(visit);
        };
        visit(sourceFile);
        return { fileName: absoluteFileName, callCount, resolvedSignatureCount, durationMs: performance.now() - startedAt };
    }

    dispose(): void { this.session.dispose(); }

    private createSession(): TypeScriptProgramSession {
        return new TypeScriptProgramSession(path.dirname(this.project.configPath), this.project.fileNames,
            this.project.options, this.sourceBudget, this.project.projectReferences, undefined, this.boundary);
    }
}
