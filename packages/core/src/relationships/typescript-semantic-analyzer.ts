import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as ts from '../semantic/typescript-api';
import { resolveTypeScriptLibDirectories, TypeScriptFsBoundary } from '../semantic/typescript-fs-boundary';
import { TypeScriptProgramSession } from '../semantic/typescript-program-session';
import { TypeScriptReferenceDeclarationCache, REFERENCE_DECLARATION_FORMAT, DEFAULT_REFERENCE_CACHE_ENTRIES, DEFAULT_REFERENCE_CACHE_BYTES, type TypeScriptReferenceDeclarationState, type DeclarationOrigin } from '../semantic/typescript-reference-cache';
import { type TypeScriptFsObservation, TypeScriptFsObservationRecorder, verifyTypeScriptFsObservation } from '../semantic/typescript-fs-observation';

import {
    compilerProviderIdForLanguage,
    TYPESCRIPT_COMPILER_PROVIDER_VERSION,
    analyzeTypeScriptProgram,
    type CompilerSemanticLanguage,
    type TypeScriptProjectEvidence,
    type TypeScriptSemanticTarget,
    type TypeScriptProgramSourceFile,
} from '../semantic/typescript-compiler-provider';
import {
    TypeScriptLanguageServiceSession,
    TypeScriptConfigBatch,
    TypeScriptSourceBudgetTracker,
    loadTypeScriptConfiguredProject,
    normalizeCompilerOptionsIdentity,
    rootRelativeOrAbsolutePath,
    TypeScriptConfigReadError,
    type TypeScriptConfiguredProject,
    type TypeScriptSourceBudget,
} from '../semantic/typescript-configured-project';
import type {
    ResolutionProjectAnalyzer,
    ResolutionProjectEvidence,
    ResolutionProjectInput,
    ResolutionProjectDiscoveryInput,
} from './resolution';
import { declarationSurfaces, remapTypeScriptCallers } from './typescript-body-delta';
import { buildTypeScriptResolutionClaims } from './typescript-resolution';
import type { TypeScriptResourceFailureRank, TypeScriptShardEvidence } from './typescript-resolution-shards';
import { perfTrace } from '../utils/perf-trace';
import { readTypeScriptFileBytes, TypeScriptReadLimitError, TYPESCRIPT_METADATA_FILE_BYTES } from '../semantic/typescript-bounded-reader';

const TYPESCRIPT_SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const JAVASCRIPT_SOURCE_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'] as const;

function normalizeCompilerLanguage(language: string): CompilerSemanticLanguage | undefined {
    const canonical = language.trim().toLowerCase();
    if (canonical === 'typescript') return 'typescript';
    if (canonical === 'javascript') return 'javascript';
    return undefined;
}
const ROOT_MODULE_CONTROL_FILES = [
    'package.json',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
] as const;
const DEFAULT_MAX_SESSIONS = 4;
const IMPORT_RESOLUTION_BATCH_SIZE = 256;
// Warm LanguageServices make back-to-back syncs cheap but hold hundreds of MB;
// release them once syncs stop.
const DEFAULT_SESSION_IDLE_RELEASE_MS = 2 * 60_000;
export const DEFAULT_MAX_TYPESCRIPT_SEMANTIC_SOURCE_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_TYPESCRIPT_SEMANTIC_PROJECT_BYTES = 64 * 1024 * 1024;

export type TypeScriptSemanticResourceBudget = TypeScriptSourceBudget;

const DEFAULT_TYPESCRIPT_SEMANTIC_RESOURCE_BUDGET: TypeScriptSemanticResourceBudget = Object.freeze({
    maxFileBytes: DEFAULT_MAX_TYPESCRIPT_SEMANTIC_SOURCE_FILE_BYTES,
    maxProjectBytes: DEFAULT_MAX_TYPESCRIPT_SEMANTIC_PROJECT_BYTES,
});

type ProjectMode = 'configured' | 'inferred';

interface ProgramSession {
    getApi(): InstanceType<typeof ts.API>;
    getProgram(): ts.Program;
    getResourceLimitFailure(): string | undefined;
    resolveModuleName(containingFile: string, specifier: string, mode: ts.ResolutionMode): string | undefined;
    updateFile(fileName: string, source: string): void;
    /** Makes the next Program re-read `fileName` from disk. */
    invalidateFile(fileName: string): void;
    dispose(): void;
}

interface ProjectPlan {
    readonly key: string;
    readonly mode: ProjectMode;
    readonly rootPath: string;
    readonly configPath?: string;
    /** The parsed config this plan was built from, reused by the language service. */
    readonly configuredProject?: TypeScriptConfiguredProject;
    readonly relativeFiles: readonly string[];
    readonly absoluteFiles: readonly string[];
    /** Compiler root files that the configured/inferred LanguageService can load. */
    readonly compilerRootFiles: readonly string[];
    readonly options: ts.CompilerOptions;
    readonly configErrors: readonly ts.Diagnostic[];
    readonly controlFiles: readonly string[];
    readonly environmentConfigId: string;
    readonly referencedProjectKeys: readonly string[];
    readonly referenceConfigPaths?: readonly string[];
    readonly referenceStates?: ReadonlyMap<string, TypeScriptReferenceDeclarationState>;
    readonly boundary: TypeScriptFsBoundary;
}

/**
 * Content-based witness of external (non-manifest) module resolution inputs
 * for one project. Verifying this witness detects missing, newly installed,
 * or changed `node_modules` / `typeRoots` packages across folders or installs.
 */
interface ExternalResolutionWitness {
    readonly files: readonly (readonly [path: string, hash: string])[];
    readonly directories: readonly (readonly [path: string, digest: string])[];
    readonly packages: readonly (readonly [path: string, digest: string])[];
}

interface ProjectSnapshot {
    readonly programFilesHash?: string;
    readonly surfaces?: ReadonlyMap<string, string>;
    readonly moduleTargets?: ReadonlyMap<string, ReadonlyMap<string, string | undefined>>;
    readonly environmentConfigId: string;
    readonly files: ReadonlySet<string>;
    readonly reverseDependencies: ReadonlyMap<string, ReadonlySet<string>>;
    readonly projectGlobalSourceFiles: ReadonlySet<string>;
    readonly referencedProjectKeys: ReadonlySet<string>;
    /** Effective reference authority; when false every project file is unavailable. */
    readonly referenceAuthorityReady?: boolean;
    /** Some import did not resolve, so an added file can change what it resolves to. */
    readonly unresolvedImports: boolean;
    readonly externalResolution?: ExternalResolutionWitness;
}

/**
 * What one analysis of a root leaves for the next delta. It is valid only as
 * the base of a delta from the exact registry it was computed for.
 */
// Only the current analysis can consume this handoff. Filesystem callbacks
// belong to the receiving worker and never cross the structured-clone boundary.
export type DiscoveredPlans = readonly Omit<ProjectPlan, 'boundary'>[];
export class TypeScriptShardsRequired extends Error {
    constructor(readonly plans?: DiscoveredPlans) { super(); }
}

interface RootResolutionState {
    readonly unsharded?: boolean;
    readonly registryDigest: string;
    readonly snapshots: ReadonlyMap<string, ProjectSnapshot>;
    readonly fileToProject: ReadonlyMap<string, string>;
}

const ROOT_RESOLUTION_STATE_FORMAT = 3;

interface CachedSession {
    readonly key: string;
    readonly environmentConfigId?: string;
    readonly prepared?: { root: string; projectHash: string; observation: TypeScriptFsObservation };
    readonly session: ProgramSession;
    lastUsed: number;
}

function normalizeAbsolute(filePath: string): string {
    return path.resolve(filePath).replace(/\\/g, '/');
}

function normalizeRelative(filePath: string): string {
    return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isWithinRoot(rootPath: string, absolutePath: string): boolean {
    const relative = path.relative(rootPath, absolutePath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function relativeInsideRoot(rootPath: string, absolutePath: string): string | undefined {
    if (!isWithinRoot(rootPath, absolutePath)) return undefined;
    const relative = normalizeRelative(path.relative(rootPath, absolutePath));
    return relative || undefined;
}

function stableHash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function registryDigest(registry: ResolutionProjectInput['registry']): string {
    return stableHash(registry.manifest.files.map((file) => `${normalizeRelative(file.path)}\0${file.hash}`).sort());
}

function serializeRootState(state: RootResolutionState): string {
    return JSON.stringify({
        format: ROOT_RESOLUTION_STATE_FORMAT,
        providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
        compilerVersion: ts.version,
        registryDigest: state.registryDigest,
        fileToProject: [...state.fileToProject],
        snapshots: [...state.snapshots].map(([key, snapshot]) => [key, {
            environmentConfigId: snapshot.environmentConfigId,
            files: [...snapshot.files],
            programFilesHash: snapshot.programFilesHash,
            surfaces: [...snapshot.surfaces ?? []].sort(([left], [right]) => left.localeCompare(right)),
            moduleTargets: [...snapshot.moduleTargets ?? []]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([file, targets]) => [file, [...targets].sort(([left], [right]) => left.localeCompare(right))]),
            reverseDependencies: [...snapshot.reverseDependencies].map(([target, dependents]) => [target, [...dependents]]),
            projectGlobalSourceFiles: [...snapshot.projectGlobalSourceFiles].sort(),
            referencedProjectKeys: [...snapshot.referencedProjectKeys],
            referenceAuthorityReady: snapshot.referenceAuthorityReady,
            unresolvedImports: snapshot.unresolvedImports,
            ...(snapshot.externalResolution ? { externalResolution: snapshot.externalResolution } : {}),
        }]),
    });
}

function rootStateBasePath(statePath: string): string {
    return statePath.replace(/\.json$/, '.base.json');
}

/**
 * The digest a state file starts with, without parsing megabytes of snapshots.
 * `parseRootState` still validates the file when it is used as a base.
 */
function savedRegistryDigest(statePath: string): string | undefined {
    let descriptor: number;
    try {
        descriptor = fs.openSync(statePath, 'r');
    } catch {
        return undefined;
    }
    try {
        const head = Buffer.alloc(16 * 1024);
        const length = fs.readSync(descriptor, head, 0, head.length, 0);
        return /"registryDigest":"([^"]+)"/.exec(head.toString('utf8', 0, length))?.[1];
    } finally {
        fs.closeSync(descriptor);
    }
}

/** Parses persisted state; anything unexpected yields undefined (a full analysis). */
function parseRootState(text: string): RootResolutionState | undefined {
    const strings = (value: unknown): string[] => {
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw new Error('shape');
        return value;
    };
    const pairs = (value: unknown): unknown[][] => {
        if (!Array.isArray(value) || !value.every((entry) => Array.isArray(entry) && entry.length === 2)) throw new Error('shape');
        return value;
    };
    const stringPairs = (value: unknown): [string, string][] => (
        pairs(value).map(([left, right]) => strings([left, right]) as [string, string])
    );
    const parseExternalResolution = (value: unknown): ExternalResolutionWitness | undefined => {
        if (value === undefined) return undefined;
        if (!value || typeof value !== 'object') throw new Error('shape');
        const raw = value as Record<string, unknown>;
        return {
            files: stringPairs(raw.files),
            directories: stringPairs(raw.directories),
            packages: stringPairs(raw.packages),
        };
    };
    try {
        const raw = JSON.parse(text) as Record<string, unknown>;
        if (
            raw.format !== ROOT_RESOLUTION_STATE_FORMAT
            || raw.providerVersion !== TYPESCRIPT_COMPILER_PROVIDER_VERSION
            || raw.compilerVersion !== ts.version
            || typeof raw.registryDigest !== 'string'
        ) {
            return undefined;
        }
        const fileToProject = new Map(pairs(raw.fileToProject).map(([file, key]) => strings([file, key]) as [string, string]));
        const snapshots = new Map<string, ProjectSnapshot>();
        for (const [key, value] of pairs(raw.snapshots)) {
            const snapshot = value as Record<string, unknown>;
            // Readiness is absent for projects another shard analyzes.
            if (
                typeof key !== 'string'
                || typeof snapshot.environmentConfigId !== 'string'
                || (snapshot.referenceAuthorityReady !== undefined && typeof snapshot.referenceAuthorityReady !== 'boolean')
                || typeof snapshot.unresolvedImports !== 'boolean'
            ) {
                return undefined;
            }
            const externalResolution = parseExternalResolution(snapshot.externalResolution);
            snapshots.set(key, {
                environmentConfigId: snapshot.environmentConfigId,
                files: new Set(strings(snapshot.files)),
                programFilesHash: typeof snapshot.programFilesHash === 'string' ? snapshot.programFilesHash : undefined,
                surfaces: new Map(pairs(snapshot.surfaces).map(([file, hash]) => [strings([file])[0], strings([hash])[0]])),
                moduleTargets: new Map(pairs(snapshot.moduleTargets).map(([file, targets]) => [
                    strings([file])[0], new Map(pairs(targets).map(([name, target]) => [
                        strings([name])[0], target === null ? undefined : strings([target])[0],
                    ])),
                ])),
                reverseDependencies: new Map(pairs(snapshot.reverseDependencies).map(([target, dependents]) => (
                    [strings([target])[0], new Set(strings(dependents))]
                ))),
                projectGlobalSourceFiles: new Set(strings(snapshot.projectGlobalSourceFiles)),
                referencedProjectKeys: new Set(strings(snapshot.referencedProjectKeys)),
                ...(snapshot.referenceAuthorityReady === undefined
                    ? {}
                    : { referenceAuthorityReady: snapshot.referenceAuthorityReady as boolean }),
                unresolvedImports: snapshot.unresolvedImports,
                ...(externalResolution ? { externalResolution } : {}),
            });
        }
        return { registryDigest: raw.registryDigest, snapshots, fileToProject };
    } catch {
        return undefined;
    }
}

function fileContentHash(
    filePath: string,
    limit = TYPESCRIPT_METADATA_FILE_BYTES,
    boundary?: TypeScriptFsBoundary,
): string {
    try {
        return createHash('sha256').update(readTypeScriptFileBytes(filePath, limit, boundary)).digest('hex');
    } catch (error) {
        if (error instanceof TypeScriptReadLimitError) throw error;
        return 'missing';
    }
}

function inferredCompilerOptions(): ts.CompilerOptions {
    return {
        allowJs: false,
        jsx: ts.JsxEmit.Preserve,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true,
        noLib: false,
        skipLibCheck: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
    };
}

function isCompilerSourcePath(language: CompilerSemanticLanguage, filePath: string): boolean {
    const lower = filePath.toLowerCase();
    const extensions = language === 'javascript' ? JAVASCRIPT_SOURCE_EXTENSIONS : TYPESCRIPT_SOURCE_EXTENSIONS;
    return extensions.some((extension) => lower.endsWith(extension));
}

function configuredProjectKey(
    rootPath: string,
    configPath: string,
    language: CompilerSemanticLanguage = 'typescript',
): string {
    const prefix = language === 'javascript' ? 'js:config:' : 'config:';
    return `${prefix}${rootRelativeOrAbsolutePath(rootPath, configPath)}`;
}

function inferredProjectKey(): string {
    return 'inferred:.';
}

function sessionCacheKey(rootPath: string, projectKey: string): string {
    return `${rootPath}\0${projectKey}`;
}

function potentialConfigPaths(rootPath: string, absoluteFile: string): string[] {
    const configs: string[] = [];
    let current = path.dirname(absoluteFile);
    const normalizedRoot = normalizeAbsolute(rootPath);
    while (isWithinRoot(normalizedRoot, current)) {
        for (const name of ['tsconfig.json', 'jsconfig.json']) {
            configs.push(normalizeAbsolute(path.join(current, name)));
        }
        if (normalizeAbsolute(current) === normalizedRoot) break;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return configs;
}

function candidateConfigPaths(
    rootPath: string,
    absoluteFile: string,
    existsCache?: Map<string, boolean>,
): string[] {
    return potentialConfigPaths(rootPath, absoluteFile).filter((candidate) => {
        if (!existsCache) return fs.existsSync(candidate);
        let exists = existsCache.get(candidate);
        if (exists === undefined) {
            exists = fs.existsSync(candidate);
            existsCache.set(candidate, exists);
        }
        return exists;
    });
}

function resolveConfigLike(candidate: string, boundary?: TypeScriptFsBoundary): string | undefined {
    const absolute = normalizeAbsolute(candidate);
    const candidates = [
        absolute,
        absolute.endsWith('.json') ? absolute : `${absolute}.json`,
        path.join(absolute, 'tsconfig.json'),
    ];
    return candidates.find((item) => {
        if (boundary) return boundary.isInsideRepoRoot(item) && boundary.fileExists(item);
        return fs.existsSync(item) && fs.statSync(item).isFile();
    });
}

function resolveProjectReferenceConfig(referencePath: string, boundary?: TypeScriptFsBoundary): string | undefined {
    return resolveConfigLike(referencePath, boundary);
}

function referenceConfigs(project: TypeScriptConfiguredProject, boundary?: TypeScriptFsBoundary): string[] {
    return (project.projectReferences ?? [])
        .map(reference => resolveProjectReferenceConfig(reference.path, boundary))
        .filter((value): value is string => value !== undefined);
}

function referenceDeclarationState(
    project: TypeScriptConfiguredProject,
    cache: TypeScriptReferenceDeclarationCache | undefined,
    resourceBudget: TypeScriptSourceBudget,
    boundary?: TypeScriptFsBoundary,
    retain?: (session: ProgramSession, observation: TypeScriptFsObservation) => void,
): TypeScriptReferenceDeclarationState {
    const references = referenceConfigs(project, boundary);
    // A saved proof is reusable only while every input that decided it still
    // holds: the compiler and provider that produced it, the config chain, the
    // ordered project membership and the admission budget. Source contents are
    // pinned by the observation's read digest, because an edit can add imports
    // and change which files a fresh computation reads and admits.
    const fingerprint = stableHash({
        format: REFERENCE_DECLARATION_FORMAT,
        providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
        compilerVersion: ts.version,
        configPath: normalizeAbsolute(project.configPath),
        chain: project.configFiles.map(file => [file, fileContentHash(file, TYPESCRIPT_METADATA_FILE_BYTES, boundary)]),
        files: project.fileNames,
        resourceBudget,
    });
    const cached = cache?.get(project.configPath, fingerprint, boundary);
    // Reference paths resolve on the filesystem and are not part of the
    // fingerprint: a referenced config can appear or disappear without
    // changing this project's config text. Always publish the current graph.
    if (cached) return { ...cached, references };
    if (!project.options.declaration && !project.options.composite) {
        const state = { outputs: [], references, unproven: true };
        cache?.set(project.configPath, fingerprint, state);
        return state;
    }
    // Every filesystem fact the computation reads is recorded, so a later hit
    // can prove that the same program would be built and admitted again.
    const observation = new TypeScriptFsObservationRecorder();
    const session = new TypeScriptProgramSession(path.dirname(project.configPath), project.fileNames,
        // getDeclarationEmit explicitly ignores noEmit. Keep analysis options so the
        // verified compiler snapshot can also serve this project's claims.
        project.options, new TypeScriptSourceBudgetTracker(resourceBudget), project.projectReferences,
        observation, boundary);
    let retained = false;
    try {
        const program = session.getProgram();
        let resourceFailure = session.getResourceLimitFailure();
        if (resourceFailure) return { outputs: [], references, unproven: true, resourceFailure };
        const emit = program.getDeclarationEmit(project.fileNames);
        const outputs: string[] = [];
        const origins: DeclarationOrigin[] = [];
        for (const [file, emitted] of emit.outputFiles) {
            if (!/\.d\.[cm]?ts$/.test(file)) continue;
            const output = normalizeAbsolute(file);
            outputs.push(output);
            if (emit.emitSkipped || !emitted.sourceFileName) continue;
            const source = program.getSourceFile(emitted.sourceFileName);
            if (!source || source.isDeclarationFile) continue;
            const functions = source.statements.flatMap(statement =>
                ts.isFunctionDeclaration(statement) && statement.name && statement.body ? [statement.name.text] : []);
            origins.push({ output, source: normalizeAbsolute(source.fileName), hash: stableHash(emitted.text), functions });
        }
        outputs.sort();
        resourceFailure = session.getResourceLimitFailure();
        if (resourceFailure) return { outputs: [], references, unproven: true, resourceFailure };
        const state = { outputs, origins, references, unproven: false };
        const captured = observation.capture();
        // Inputs may change while the compiler runs. Never retain a successful
        // computation unless its recorded answers still match the filesystem.
        if (captured && verifyTypeScriptFsObservation(captured, resourceBudget, boundary)) {
            cache?.set(project.configPath, fingerprint, state, captured);
            if (retain) {
                retain(session, captured);
                retained = true;
            }
        }
        return state;
    } finally { if (!retained) session.dispose(); }
}

function referenceStatesReady(
    configs: readonly string[],
    stateFor: (config: string) => TypeScriptReferenceDeclarationState,
): true | undefined {
    const visited = new Set<string>();
    const pending = [...configs];
    while (pending.length > 0) {
        const configPath = pending.pop()!;
        if (visited.has(configPath)) continue;
        visited.add(configPath);
        const state = stateFor(configPath);
        if (state.unproven) return undefined;
        for (const output of state.outputs) {
            try {
                if (!fs.statSync(output, { throwIfNoEntry: false })?.isFile()) return undefined;
            } catch { return undefined; }
        }
        pending.push(...state.references);
    }
    return true;
}

/**
 * Proves that the checker cannot report TS6305 ("Output file has not been built
 * from source file") for a configured project: every declaration output of
 * every referenced project exists on disk. Native diagnostics stay
 * authoritative, so this returns `undefined` whenever outputs alone cannot
 * prove readiness: a missing output, a reference without declaration emit, or
 * an unreadable config. A `true` result means no TS6305 is possible.
 */
export function referenceAuthorityReady(projectConfigPath: string, cache?: TypeScriptReferenceDeclarationCache): true | undefined {
    try {
        return referenceStatesReady(referenceConfigs(loadTypeScriptConfiguredProject(projectConfigPath)), config => (
            referenceDeclarationState(loadTypeScriptConfiguredProject(config), cache, DEFAULT_TYPESCRIPT_SEMANTIC_RESOURCE_BUDGET)
        ));
    } catch (error) {
        if (error instanceof TypeScriptConfigReadError || error instanceof TypeScriptReadLimitError) return undefined;
        throw error;
    }
}

function packageControlFiles(rootPath: string, sourceFiles: readonly string[]): string[] {
    const root = normalizeAbsolute(rootPath);
    const controls = new Set<string>();
    for (const sourceFile of sourceFiles) {
        let current = path.dirname(normalizeAbsolute(sourceFile));
        while (isWithinRoot(root, current)) {
            controls.add(normalizeAbsolute(path.join(current, 'package.json')));
            if (normalizeAbsolute(current) === root) break;
            const parent = path.dirname(current);
            if (parent === current) break;
            current = parent;
        }
        for (const configPath of potentialConfigPaths(root, sourceFile)) controls.add(configPath);
    }
    for (const name of ROOT_MODULE_CONTROL_FILES) {
        controls.add(normalizeAbsolute(path.join(root, name)));
    }
    return [...controls].sort();
}

function projectControlFiles(
    rootPath: string,
    project: TypeScriptConfiguredProject,
    sourceFiles: readonly string[],
    load: (config: string) => TypeScriptConfiguredProject | undefined,
    stateFor: (project: TypeScriptConfiguredProject) => TypeScriptReferenceDeclarationState,
    boundary?: TypeScriptFsBoundary,
    language: CompilerSemanticLanguage = 'typescript',
): { controls: string[]; referencedProjectKeys: string[] } {
    const controls = new Set([...packageControlFiles(rootPath, sourceFiles), ...project.configFiles]);
    const references = referenceConfigs(project, boundary);
    const pending = [...references];
    const visited = new Set<string>();
    while (pending.length > 0) {
        const config = pending.pop()!;
        if (visited.has(config)) continue;
        visited.add(config);
        controls.add(config);
        const referenced = load(config);
        if (!referenced) continue;
        for (const file of referenced.configFiles) controls.add(file);
        const state = stateFor(referenced);
        for (const output of state.outputs) controls.add(output);
        pending.push(...state.references);
    }
    return {
        controls: [...controls].filter(file => isWithinRoot(rootPath, file)).sort(),
        referencedProjectKeys: references.map((configPath) => configuredProjectKey(rootPath, configPath, language)).sort(),
    };
}

function controlIdentity(
    rootPath: string,
    controlFiles: readonly string[],
    boundary?: TypeScriptFsBoundary,
    hashCache?: Map<string, string>,
): readonly (readonly [string, string])[] {
    return controlFiles.map((absolutePath) => {
        let digest = hashCache?.get(absolutePath);
        if (digest === undefined) {
            digest = fileContentHash(absolutePath, TYPESCRIPT_METADATA_FILE_BYTES, boundary);
            hashCache?.set(absolutePath, digest);
        }
        return [
            rootRelativeOrAbsolutePath(rootPath, absolutePath),
            digest,
        ] as const;
    }).sort(([left], [right]) => left.localeCompare(right));
}

function projectSetEnvironmentConfigId(
    plans: readonly ProjectPlan[],
    resourceBudget: TypeScriptSemanticResourceBudget,
    language: CompilerSemanticLanguage = 'typescript',
): string {
    return `${language}:${ts.version}:project-set:${stableHash({
        providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
        resourceBudget,
        projects: plans
            .map((plan) => [plan.key, plan.environmentConfigId] as const)
            .sort(([left], [right]) => left.localeCompare(right)),
    })}`;
}

function compilerRootResourceFailure(
    plans: readonly ProjectPlan[],
    resourceBudget: TypeScriptSemanticResourceBudget,
): string | undefined {
    const seen = new Set<string>();
    let totalBytes = 0;
    for (const plan of plans) {
        for (const compilerRootFile of plan.compilerRootFiles) {
            const absoluteFile = normalizeAbsolute(compilerRootFile);
            if (seen.has(absoluteFile)) continue;
            seen.add(absoluteFile);
            let stat: fs.Stats;
            try {
                stat = fs.statSync(absoluteFile);
            } catch {
                continue;
            }
            if (!stat.isFile()) continue;
            if (stat.size > resourceBudget.maxFileBytes) {
                return `TypeScript semantic source '${absoluteFile}' is ${stat.size} bytes, exceeding the ${resourceBudget.maxFileBytes} byte per-file budget.`;
            }
            totalBytes += stat.size;
            if (totalBytes > resourceBudget.maxProjectBytes) {
                return `TypeScript semantic root source bytes reached ${totalBytes}, exceeding the ${resourceBudget.maxProjectBytes} byte project budget.`;
            }
        }
    }
    return undefined;
}

class InferredLanguageServiceSession extends TypeScriptProgramSession implements ProgramSession {
    constructor(
        rootPath: string,
        fileNames: readonly string[],
        options: ts.CompilerOptions,
        resourceBudget: TypeScriptSourceBudget,
        boundary?: TypeScriptFsBoundary,
    ) {
        super(rootPath, fileNames, options, new TypeScriptSourceBudgetTracker(resourceBudget), undefined, undefined, boundary);
    }
}

function sourceFileForProgram(program: ts.Program, absolutePath: string): ts.SourceFile | undefined {
    const normalized = normalizeAbsolute(absolutePath);
    const direct = program.getSourceFile(normalized);
    if (direct) return direct;
    // Match by filename string before fetching so external .d.ts files are never pulled over IPC.
    const match = program.getSourceFileNames().find((name) => normalizeAbsolute(name) === normalized);
    return match ? program.getSourceFile(match) : undefined;
}

function unionReverseDependencies(
    left: ReadonlyMap<string, ReadonlySet<string>> | undefined,
    right: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
    const combined = new Map<string, Set<string>>();
    for (const source of [left, right]) {
        if (!source) continue;
        for (const [target, dependents] of source) {
            const set = combined.get(target) ?? new Set<string>();
            for (const dependent of dependents) set.add(dependent);
            combined.set(target, set);
        }
    }
    return combined;
}

function transitiveDependents(
    starts: readonly string[],
    reverseDependencies: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
    const affected = new Set(starts);
    const queue = [...starts];
    while (queue.length > 0) {
        const current = queue.shift()!;
        for (const dependent of reverseDependencies.get(current) ?? []) {
            if (affected.has(dependent)) continue;
            affected.add(dependent);
            queue.push(dependent);
        }
    }
    return affected;
}

/**
 * `require()` argument literals. The native `SourceFile.imports` omits them for
 * TypeScript files, while the retired `preProcessFile(..., true, true)` scan
 * included them. A missing edge here leaves an importer stale after the
 * required target changes.
 */
function requireCallSpecifiers(sourceFile: ts.SourceFile): ts.StringLiteralLikeNode[] {
    const specifiers: ts.StringLiteralLikeNode[] = [];
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node)
            && node.arguments.length > 0
            && ts.isIdentifier(node.expression)
            && node.expression.text === 'require'
        ) {
            const argument = node.arguments[0];
            if (ts.isStringLiteralLikeNode(argument)) specifiers.push(argument);
        }
        node.forEachChild(visit);
    };
    visit(sourceFile);
    return specifiers;
}

/**
 * Import edges from this project's files, keyed by the imported file. Targets
 * include indexed files outside the project (a relative import into another
 * project's source), since a change there can change the importer's claims.
 */
function buildReverseDependencies(
    program: ts.Program,
    plan: ProjectPlan,
    manifestPaths: ReadonlySet<string>,
    session: ProgramSession,
    origins: ReadonlyMap<string, DeclarationOrigin>,
    moduleTargets: Map<string, Map<string, string | undefined>>,
    refresh?: ReadonlySet<string>,
    bareSpecifiers?: Set<string>,
): { reverse: Map<string, Set<string>>; unresolvedImports: boolean } {
    const relativeByAbsolute = new Map(
        plan.absoluteFiles.map((absolute, index) => [normalizeAbsolute(absolute), plan.relativeFiles[index]]),
    );
    const targetOf = (absolute: string): string | undefined => {
        const output = normalizeAbsolute(absolute);
        const normalized = origins.get(output)?.source ?? output;
        const own = relativeByAbsolute.get(normalized);
        if (own) return own;
        const relative = relativeInsideRoot(plan.rootPath, normalized);
        return relative && manifestPaths.has(relative) ? relative : undefined;
    };
    // Follow indexed dependencies through workspace barrels as well as the
    // caller's own files. Only this plan's owners publish module evidence.
    const owners = new Set(plan.relativeFiles);
    for (const file of program.getSourceFileNames()) {
        const absolute = normalizeAbsolute(file);
        const relative = targetOf(absolute);
        if (relative && !owners.has(relative)) relativeByAbsolute.set(absolute, relative);
    }
    const reverse = new Map<string, Set<string>>();
    const addEdge = (targetRelative: string, sourceRelative: string) => {
        const dependents = reverse.get(targetRelative) ?? new Set<string>();
        dependents.add(sourceRelative);
        reverse.set(targetRelative, dependents);
    };
    let unresolvedImports = false;
    const addImport = (sourceRelative: string, resolvedFileName: string | undefined): void => {
        if (!resolvedFileName) {
            unresolvedImports = true;
            return;
        }
        const targetRelative = targetOf(resolvedFileName);
        if (targetRelative) addEdge(targetRelative, sourceRelative);
    };
    const api = session.getApi();
    const pendingImports: {
        readonly fileName: string;
        readonly sourceRelative: string;
        readonly specifier: ts.StringLiteralLikeNode;
    }[] = [];
    const flushImports = (): void => {
        if (pendingImports.length === 0) return;
        const resolved = api.batch(...pendingImports.map(({ fileName, specifier }) =>
            program.getResolvedModuleFromModuleSpecifier.gen(specifier, fileName)));
        for (let index = 0; index < pendingImports.length; index += 1) {
            const { sourceRelative, specifier } = pendingImports[index];
            const file = resolved[index]?.resolvedFileName;
            addImport(sourceRelative, file);
            if (!specifier.text.startsWith('.')) bareSpecifiers?.add(specifier.text);
            if (!owners.has(sourceRelative) || specifier.text.startsWith('.')) continue;
            const targets = moduleTargets.get(sourceRelative) ?? new Map<string, string | undefined>();
            const target = file && targetOf(file);
            // One specifier can resolve differently in import and require modes.
            targets.set(specifier.text, targets.has(specifier.text) && targets.get(specifier.text) !== target
                ? undefined : target);
            moduleTargets.set(sourceRelative, targets);
        }
        pendingImports.length = 0;
    };
    for (const [sourceAbsolute, sourceRelative] of relativeByAbsolute) {
        if (refresh && !refresh.has(sourceRelative)) continue;
        const sourceFile = sourceFileForProgram(program, sourceAbsolute);
        if (!sourceFile) continue;
        const required = requireCallSpecifiers(sourceFile);
        const requiredSpecifiers = new Set<ts.Node>(required);
        const specifiers = new Set<ts.Node>(sourceFile.imports);
        for (const requiredLiteral of required) specifiers.add(requiredLiteral);
        for (const imported of specifiers) {
            if (!ts.isStringLiteralLikeNode(imported)) continue;
            if (requiredSpecifiers.has(imported)) {
                flushImports();
                if (!imported.text.startsWith('.')) bareSpecifiers?.add(imported.text);
                // A bare require() may need the session's resolver because the
                // program's resolved-module table only includes import sites.
                const mode = program.getModeForUsageLocation(sourceFile.fileName, imported);
                const resolved = program.getResolvedModule(sourceFile.fileName, imported.text, mode)?.resolvedFileName
                    ?? session.resolveModuleName(sourceFile.fileName, imported.text, mode as ts.ResolutionMode);
                addImport(sourceRelative, resolved);
            } else {
                pendingImports.push({ fileName: sourceFile.fileName, sourceRelative, specifier: imported });
                if (pendingImports.length === IMPORT_RESOLUTION_BATCH_SIZE) flushImports();
            }
        }
        for (const directive of sourceFile.typeReferenceDirectives) {
            if (directive.fileName) bareSpecifiers?.add(directive.fileName);
        }
        // Serialized reverse edges record imports before path references.
        if (sourceFile.referencedFiles.length > 0) flushImports();
        for (const referenced of sourceFile.referencedFiles) {
            const targetAbsolute = normalizeAbsolute(path.resolve(path.dirname(sourceAbsolute), referenced.fileName));
            if (!sourceFileForProgram(program, targetAbsolute)) unresolvedImports = true;
            const targetRelative = targetOf(targetAbsolute);
            if (targetRelative) addEdge(targetRelative, sourceRelative);
        }
    }
    flushImports();
    return { reverse, unresolvedImports };
}

function sourceCanAffectProjectGlobals(sourceFile: ts.SourceFile): boolean {
    if (sourceFile.isDeclarationFile || !ts.isExternalModule(sourceFile)) return true;

    if (
        sourceFile.typeReferenceDirectives.length > 0
        || sourceFile.libReferenceDirectives.length > 0
    ) {
        return true;
    }

    let hasGlobalAugmentation = false;
    const visit = (node: ts.Node): void => {
        if (hasGlobalAugmentation) return;
        if (
            ts.isModuleDeclaration(node)
            && (
                (ts.isIdentifier(node.name) && node.name.text === 'global')
                || ts.isStringLiteral(node.name)
            )
        ) {
            hasGlobalAugmentation = true;
            return;
        }
        node.forEachChild(visit);
    };
    visit(sourceFile);
    return hasGlobalAugmentation;
}

/** Files in the Program, this project's or other indexed ones, that can declare globals. */
function projectGlobalSourceFiles(
    program: ts.Program,
    plan: ProjectPlan,
    manifestPaths: ReadonlySet<string>,
    refresh?: ReadonlySet<string>,
): Set<string> {
    const globalFiles = new Set<string>();
    for (let index = 0; index < plan.absoluteFiles.length; index += 1) {
        if (refresh && !refresh.has(plan.relativeFiles[index])) continue;
        const sourceFile = sourceFileForProgram(program, plan.absoluteFiles[index]);
        if (sourceFile && sourceCanAffectProjectGlobals(sourceFile)) {
            globalFiles.add(plan.relativeFiles[index]);
        }
    }
    for (const fileName of program.getSourceFileNames()) {
        const relative = relativeInsideRoot(plan.rootPath, normalizeAbsolute(fileName));
        if (!relative || (refresh && !refresh.has(relative)) || globalFiles.has(relative) || !manifestPaths.has(relative)) continue;
        const sourceFile = program.getSourceFile(fileName);
        if (sourceFile && sourceCanAffectProjectGlobals(sourceFile)) globalFiles.add(relative);
    }
    return globalFiles;
}

function normalizeDiagnosticText(rootPath: string, text: string): string {
    const normalizedRoot = normalizeAbsolute(rootPath);
    const posixText = text.replace(/\\/g, '/');
    const escaped = normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = `(?:^|(?<=['"\\s,(;=]))`;
    return posixText
        .replace(new RegExp(`${prefix}${escaped}/`, 'g'), '')
        .replace(new RegExp(`${prefix}${escaped}(?=$|['"\\s,;\\)\\]])`, 'g'), '.');
}

function diagnosticIdentity(errors: readonly ts.Diagnostic[], rootPath: string): readonly (readonly [number, string])[] {
    return errors
        .map((error) => [error.code, normalizeDiagnosticText(rootPath, error.text)] as const)
        .sort((left, right) => left[0] - right[0] || left[1].localeCompare(right[1]));
}

function isBuiltInTypeScriptLibFile(absolutePath: string, libDirectories: readonly string[]): string | undefined {
    const normalized = normalizeAbsolute(absolutePath);
    for (const dir of libDirectories) {
        const normalizedDir = normalizeAbsolute(dir);
        if (normalized.startsWith(`${normalizedDir}/`)) {
            return `ts-lib:${normalized.slice(normalizedDir.length + 1)}`;
        }
    }
    return undefined;
}

function programFileIdentity(rootPath: string, absolutePath: string, libDirectories: readonly string[]): string {
    return isBuiltInTypeScriptLibFile(absolutePath, libDirectories) ?? rootRelativeOrAbsolutePath(rootPath, absolutePath);
}

function externalFileHash(
    absolutePath: string,
    maxFileBytes: number,
    boundary: TypeScriptFsBoundary,
    hashCache: Map<string, string>,
): string {
    const cached = hashCache.get(absolutePath);
    if (cached !== undefined) return cached;
    let digest: string;
    try {
        digest = createHash('sha256').update(readTypeScriptFileBytes(absolutePath, maxFileBytes, boundary)).digest('hex');
    } catch (error) {
        digest = error instanceof TypeScriptReadLimitError ? 'oversized' : 'missing';
    }
    hashCache.set(absolutePath, digest);
    return digest;
}

function directoryStateDigest(
    rootPath: string,
    dirIdentity: string,
    boundary: TypeScriptFsBoundary,
    dirCache: Map<string, string>,
): string {
    const absoluteDir = path.isAbsolute(dirIdentity)
        ? normalizeAbsolute(dirIdentity)
        : normalizeAbsolute(path.join(rootPath, dirIdentity));
    const cached = dirCache.get(absoluteDir);
    if (cached !== undefined) return cached;
    if (!boundary.directoryExists(absoluteDir)) {
        dirCache.set(absoluteDir, 'missing');
        return 'missing';
    }
    const entries = boundary.getAccessibleEntries(absoluteDir);
    const items: string[] = [];
    for (const file of entries.files) items.push(`f:${file}`);
    for (const dir of entries.directories) {
        items.push(`d:${dir}`);
        if (dir.startsWith('@')) {
            const scoped = boundary.getAccessibleEntries(path.join(absoluteDir, dir));
            for (const childFile of scoped.files) items.push(`f:${dir}/${childFile}`);
            for (const childDir of scoped.directories) items.push(`d:${dir}/${childDir}`);
        }
    }
    items.sort();
    const digest = stableHash(items);
    dirCache.set(absoluteDir, digest);
    return digest;
}

function packageStateDigest(
    rootPath: string,
    pkgIdentity: string,
    boundary: TypeScriptFsBoundary,
    hashCache: Map<string, string>,
    pkgCache: Map<string, string>,
    maxFileBytes: number,
): string {
    const absoluteDir = path.isAbsolute(pkgIdentity)
        ? normalizeAbsolute(pkgIdentity)
        : normalizeAbsolute(path.join(rootPath, pkgIdentity));
    const cached = pkgCache.get(absoluteDir);
    if (cached !== undefined) return cached;
    if (!boundary.directoryExists(absoluteDir)) {
        pkgCache.set(absoluteDir, 'missing');
        return 'missing';
    }
    const entries = boundary.getAccessibleEntries(absoluteDir);
    const items = [
        ...entries.files.map((file) => `f:${file}`),
        ...entries.directories.map((dir) => `d:${dir}`),
    ].sort();
    const pkgJsonHash = externalFileHash(
        normalizeAbsolute(path.join(absoluteDir, 'package.json')),
        Math.min(maxFileBytes, TYPESCRIPT_METADATA_FILE_BYTES),
        boundary,
        hashCache,
    );
    const digest = stableHash([pkgJsonHash, items]);
    pkgCache.set(absoluteDir, digest);
    return digest;
}

function externalSearchDirectories(rootPath: string, plan: ProjectPlan): {
    readonly nodeModulesDirs: readonly string[];
    readonly allDirs: readonly string[];
} {
    const root = normalizeAbsolute(rootPath);
    const nmDirs = new Set<string>();
    const dirs = new Set<string>();
    const addAncestors = (startDir: string): void => {
        let current = normalizeAbsolute(startDir);
        while (isWithinRoot(root, current)) {
            const candidate = normalizeAbsolute(path.join(current, 'node_modules'));
            const identity = rootRelativeOrAbsolutePath(root, candidate);
            nmDirs.add(identity);
            dirs.add(identity);
            if (current === root) break;
            const parent = path.dirname(current);
            if (parent === current) break;
            current = parent;
        }
    };
    if (plan.configPath) addAncestors(path.dirname(plan.configPath));
    for (const file of plan.absoluteFiles) addAncestors(path.dirname(file));
    for (const typeRoot of plan.options.typeRoots ?? []) {
        if (typeof typeRoot === 'string' && typeRoot.length > 0 && isWithinRoot(root, typeRoot)) {
            dirs.add(rootRelativeOrAbsolutePath(root, typeRoot));
        }
    }
    return {
        nodeModulesDirs: [...nmDirs].sort(),
        allDirs: [...dirs].sort(),
    };
}

function enclosingNodeModulesPackageJson(rootPath: string, absoluteFile: string): string | undefined {
    const normalized = normalizeAbsolute(absoluteFile);
    if (!isWithinRoot(rootPath, normalized)) return undefined;
    const marker = '/node_modules/';
    const index = normalized.lastIndexOf(marker);
    if (index === -1) return undefined;
    const rest = normalized.slice(index + marker.length).split('/');
    if (rest.length === 0 || !rest[0]) return undefined;
    const pkgParts = rest[0].startsWith('@') && rest.length >= 2 ? [rest[0], rest[1]] : [rest[0]];
    const pkgJson = `${normalized.slice(0, index + marker.length)}${pkgParts.join('/')}/package.json`;
    return isWithinRoot(rootPath, pkgJson) ? pkgJson : undefined;
}

function bareSpecifierPackageCandidates(specifier: string): readonly string[] {
    if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) return [];
    const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) return [];
    const candidates = new Set<string>();
    if (parts[0].startsWith('@')) {
        if (parts.length < 2) return [];
        const pkg = `${parts[0]}/${parts[1]}`;
        candidates.add(pkg);
        candidates.add(`@types/${parts[0].slice(1)}__${parts[1]}`);
        if (parts.length >= 3) candidates.add(`${pkg}/${parts[2]}`);
    } else {
        const pkg = parts[0];
        candidates.add(pkg);
        candidates.add(`@types/${pkg}`);
        if (parts.length >= 2) candidates.add(`${pkg}/${parts[1]}`);
    }
    return [...candidates];
}

function probeBarePackages(
    rootPath: string,
    nodeModulesDirs: readonly string[],
    bareSpecifiers: ReadonlySet<string>,
    boundary: TypeScriptFsBoundary,
    hashCache: Map<string, string>,
    pkgCache: Map<string, string>,
    maxFileBytes: number,
): Map<string, string> {
    const probed = new Map<string, string>();
    for (const nmDir of nodeModulesDirs) {
        const absNm = normalizeAbsolute(path.join(rootPath, nmDir));
        if (!boundary.directoryExists(absNm)) continue;
        for (const specifier of bareSpecifiers) {
            for (const candidate of bareSpecifierPackageCandidates(specifier)) {
                const pkgIdentity = `${nmDir}/${candidate}`;
                if (probed.has(pkgIdentity)) continue;
                const digest = packageStateDigest(rootPath, pkgIdentity, boundary, hashCache, pkgCache, maxFileBytes);
                if (digest !== 'missing') probed.set(pkgIdentity, digest);
            }
        }
    }
    return probed;
}

function collectExternalResolution(
    rootPath: string,
    plan: ProjectPlan,
    loadedFiles: readonly string[],
    manifestPaths: ReadonlySet<string>,
    bareSpecifiers: ReadonlySet<string>,
    boundary: TypeScriptFsBoundary,
    libDirectories: readonly string[],
    hashCache: Map<string, string>,
    dirCache: Map<string, string>,
    pkgCache: Map<string, string>,
    maxFileBytes: number,
): ExternalResolutionWitness {
    const filePaths = new Set<string>();
    for (const file of loadedFiles) {
        if (isBuiltInTypeScriptLibFile(file, libDirectories)) continue;
        const relative = relativeInsideRoot(rootPath, file);
        if (relative !== undefined && manifestPaths.has(relative)) continue;
        filePaths.add(file);
        const pkgJson = enclosingNodeModulesPackageJson(rootPath, file);
        if (pkgJson) filePaths.add(pkgJson);
    }
    const files = [...filePaths]
        .map((absolute) => [
            rootRelativeOrAbsolutePath(rootPath, absolute),
            externalFileHash(absolute, maxFileBytes, boundary, hashCache),
        ] as const)
        .sort(([left], [right]) => left.localeCompare(right));

    const { nodeModulesDirs, allDirs } = externalSearchDirectories(rootPath, plan);
    const directories = allDirs
        .map((dirIdentity) => [
            dirIdentity,
            directoryStateDigest(rootPath, dirIdentity, boundary, dirCache),
        ] as const)
        .sort(([left], [right]) => left.localeCompare(right));

    const probed = probeBarePackages(rootPath, nodeModulesDirs, bareSpecifiers, boundary, hashCache, pkgCache, maxFileBytes);
    const packages = [...probed.entries()].sort(([left], [right]) => left.localeCompare(right));

    return { files, directories, packages };
}

function verifyExternalResolution(
    rootPath: string,
    witness: ExternalResolutionWitness,
    boundary: TypeScriptFsBoundary,
    hashCache: Map<string, string>,
    dirCache: Map<string, string>,
    pkgCache: Map<string, string>,
    maxFileBytes: number,
): boolean {
    for (const [dirIdentity, expectedDigest] of witness.directories) {
        if (directoryStateDigest(rootPath, dirIdentity, boundary, dirCache) !== expectedDigest) {
            return false;
        }
    }
    for (const [pkgIdentity, expectedDigest] of witness.packages) {
        if (packageStateDigest(rootPath, pkgIdentity, boundary, hashCache, pkgCache, maxFileBytes) !== expectedDigest) {
            return false;
        }
    }
    for (const [fileIdentity, expectedHash] of witness.files) {
        const absolute = path.isAbsolute(fileIdentity)
            ? normalizeAbsolute(fileIdentity)
            : normalizeAbsolute(path.join(rootPath, fileIdentity));
        if (externalFileHash(absolute, maxFileBytes, boundary, hashCache) !== expectedHash) {
            return false;
        }
    }
    return true;
}


export interface TypeScriptSemanticAnalyzerOptions {
    /**
     * Where each root's last state is kept, so a delta in a new process (the
     * sync worker is one per operation) does not re-analyze every file.
     */
    readonly stateDirectory?: string;
    /**
     * Optional directory for reading validated declaration proofs without
     * enabling full root-state persistence on ephemeral project workers.
     */
    readonly referenceCacheDirectory?: string;
    /** Prevent concurrent ephemeral project workers from rewriting the shared cache. */
    readonly referenceCacheReadOnly?: boolean;
    /**
     * Analyze only the projects this shard owns; other shards analyze the rest
     * and their evidence is merged (see typescript-resolution-shards).
     */
    readonly shard?: Readonly<{ index: number; count: number }>;
    /** A full-index job owns one intact project, including its import closure. */
    readonly projectKey?: string;
}

/**
 * Largest projects first, each to the least-loaded shard. Deterministic for a
 * given plan set, so every shard derives the same assignment.
 */
function assignProjectShards(plans: readonly ProjectPlan[], count: number): Map<string, number> {
    const loads = new Array<number>(count).fill(0);
    const owner = new Map<string, number>();
    const bySize = [...plans].sort((left, right) => (
        right.relativeFiles.length - left.relativeFiles.length || left.key.localeCompare(right.key)
    ));
    for (const plan of bySize) {
        let target = 0;
        for (let index = 1; index < count; index += 1) {
            if (loads[index] < loads[target]) target = index;
        }
        owner.set(plan.key, target);
        loads[target] += plan.relativeFiles.length;
    }
    return owner;
}

/**
 * Per-discovery-pass caches. One pass is either one `discoverPlans` call or
 * one batched multi-language control discovery, so a config shared by the
 * typescript and javascript passes is parsed, stat-probed, and indexed once.
 */
interface DiscoverPlansSharedState {
    readonly configCache: Map<string, TypeScriptConfiguredProject>;
    readonly unreadableConfigs: Set<string>;
    readonly configExistsCache: Map<string, boolean>;
    readonly fileNameSets: Map<string, ReadonlySet<string>>;
}

interface DiscoverPlansOptions {
    /**
     * Control discovery only needs each plan's control files. The expensive
     * `environmentConfigId` inputs (control content hashes over every control
     * path) are discarded by control-only callers, so they are skipped; the
     * returned control file lists are identical either way. Skipping
     * `controlIdentity` hashing also intentionally omits its 1 MiB
     * `TYPESCRIPT_METADATA_FILE_BYTES` bound (and the
     * `TypeScriptReadLimitError` it raises) during control-list discovery:
     * downstream synchronizer hashing streams oversized control files such
     * as >1 MiB lockfiles unbounded, while full `analyzeProjects` discovery
     * keeps the bounded check.
     */
    readonly controlsOnly?: boolean;
    readonly shared?: DiscoverPlansSharedState;
}

function newDiscoverPlansSharedState(): DiscoverPlansSharedState {
    return {
        configCache: new Map(),
        unreadableConfigs: new Set(),
        configExistsCache: new Map(),
        fileNameSets: new Map(),
    };
}

export class TypeScriptSemanticProjectAnalyzer implements ResolutionProjectAnalyzer {
    private readonly sessions = new Map<string, CachedSession>();
    private readonly referenceDeclarations: TypeScriptReferenceDeclarationCache;
    private readonly rootStates = new Map<string, RootResolutionState>();
    private parsedConfigs?: { root: string; projects: TypeScriptConfigBatch['verified'] };
    private useCounter = 0;
    private activeAnalyses = 0;
    private projectFailureRank: TypeScriptResourceFailureRank = [0, 0];
    private idleReleaseTimer?: ReturnType<typeof setTimeout>;

    constructor(
        private readonly maxSessions: number = DEFAULT_MAX_SESSIONS,
        private readonly resourceBudget: TypeScriptSemanticResourceBudget =
            DEFAULT_TYPESCRIPT_SEMANTIC_RESOURCE_BUDGET,
        private readonly idleReleaseMs: number = DEFAULT_SESSION_IDLE_RELEASE_MS,
        private readonly options: TypeScriptSemanticAnalyzerOptions = {},
    ) {
        if (!Number.isInteger(maxSessions) || maxSessions < 1) {
            throw new Error('TypeScript semantic session cache bound must be a positive integer.');
        }
        if (
            !Number.isSafeInteger(resourceBudget.maxFileBytes)
            || resourceBudget.maxFileBytes <= 0
            || !Number.isSafeInteger(resourceBudget.maxProjectBytes)
            || resourceBudget.maxProjectBytes <= 0
        ) {
            throw new Error('TypeScript semantic resource budgets must be positive safe integers.');
        }
        this.referenceDeclarations = new TypeScriptReferenceDeclarationCache(
            DEFAULT_REFERENCE_CACHE_ENTRIES,
            DEFAULT_REFERENCE_CACHE_BYTES,
            {
                stateDirectory: this.options.referenceCacheDirectory ?? this.options.stateDirectory,
                readOnly: this.options.referenceCacheReadOnly,
                resourceBudget: this.resourceBudget,
            },
        );
    }

    supportsLanguage(language: string): boolean {
        return normalizeCompilerLanguage(language) !== undefined;
    }

    getProviderMetadata(language: string) {
        const canonical = normalizeCompilerLanguage(language);
        if (!canonical) return undefined;
        return {
            providerId: compilerProviderIdForLanguage(canonical),
            providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
        };
    }

    async getSourceControlFiles(input: {
        readonly rootPath: string;
        readonly language: string;
        readonly sourceFiles: readonly string[];
    }): Promise<readonly string[]> {
        const language = normalizeCompilerLanguage(input.language);
        if (!language) return [];
        const plans = this.discoverPlans(input.rootPath, input.sourceFiles.map(normalizeRelative), language, { controlsOnly: true });
        return [...new Set(plans.flatMap((plan) => plan.controlFiles))].sort();
    }

    /**
     * Batched control discovery for several languages over one root. The
     * per-language config parses are shared (each tsconfig/jsconfig is loaded
     * once) and the result is keyed by the language strings given.
     */
    async getSourceControlFilesForLanguages(input: {
        readonly rootPath: string;
        readonly requests: readonly {
            readonly language: string;
            readonly sourceFiles: readonly string[];
        }[];
    }): Promise<ReadonlyMap<string, readonly string[]>> {
        const shared = newDiscoverPlansSharedState();
        const result = new Map<string, readonly string[]>();
        for (const request of input.requests) {
            const language = normalizeCompilerLanguage(request.language);
            if (!language) {
                result.set(request.language, []);
                continue;
            }
            const plans = this.discoverPlans(
                input.rootPath,
                request.sourceFiles.map(normalizeRelative),
                language,
                { controlsOnly: true, shared },
            );
            result.set(request.language, [...new Set(plans.flatMap((plan) => plan.controlFiles))].sort());
        }
        return result;
    }

    getOwnedSourceFiles(
        input: Pick<ResolutionProjectInput, 'rootPath' | 'language' | 'registry'>,
    ): ReadonlySet<string> | undefined {
        const { rootPath, language, registry: { manifest } } = input;
        return this.discoverOwnedSourceFiles({ rootPath, language, manifest });
    }

    discoverOwnedSourceFiles(input: ResolutionProjectDiscoveryInput): ReadonlySet<string> | undefined {
        const language = normalizeCompilerLanguage(input.language);
        if (language !== 'javascript') return undefined;
        const jsFiles = input.manifest.files
            .filter((file) => file.language === 'javascript' && isCompilerSourcePath('javascript', file.path))
            .map((file) => normalizeRelative(file.path))
            .sort();
        if (jsFiles.length === 0) return new Set();
        const plans = this.discoverPlans(input.rootPath, jsFiles, 'javascript');
        return new Set(plans.flatMap((plan) => plan.relativeFiles));
    }

    async analyze(input: ResolutionProjectInput): Promise<ResolutionProjectEvidence> {
        return (await this.analyzeShard(input)).evidence;
    }

    /** Discovery does not construct a compiler Program. Preserve legacy failure order. */
    getProjectJobs(input: ResolutionProjectDiscoveryInput, shardCount: number): readonly { key: string; shardIndex: number }[] {
        const language = normalizeCompilerLanguage(input.language) ?? 'typescript';
        const files = input.manifest.files
            .filter((file) => file.language === language && isCompilerSourcePath(language, file.path))
            .map((file) => normalizeRelative(file.path)).sort();
        const plans = this.discoverPlans(input.rootPath, files, language);
        const owners = assignProjectShards(plans, shardCount);
        return plans.map((plan) => ({ key: plan.key, shardIndex: owners.get(plan.key)! }))
            .sort((left, right) => left.shardIndex - right.shardIndex);
    }

    exportRootState(rootPath: string, language: string = 'typescript'): string | undefined {
        const canonical = normalizeCompilerLanguage(language) ?? 'typescript';
        const root = normalizeAbsolute(rootPath);
        const state = this.rootStates.get(this.rootStateMapKey(root, canonical));
        return state ? serializeRootState(state) : undefined;
    }

    getProjectFailureRank(): TypeScriptResourceFailureRank {
        return this.projectFailureRank;
    }

    /** Seed the existing delta owner with compact snapshots, never compiler objects. */
    importProjectStates(rootPath: string, states: readonly string[], language: string = 'typescript'): void {
        const canonical = normalizeCompilerLanguage(language) ?? 'typescript';
        const root = normalizeAbsolute(rootPath);
        let merged: RootResolutionState | undefined;
        const snapshots = new Map<string, ProjectSnapshot>();
        for (const text of states) {
            const state = parseRootState(text);
            if (!state || (merged && state.registryDigest !== merged.registryDigest)) {
                throw new Error('Inconsistent TypeScript project job state.');
            }
            merged = state;
            for (const [key, snapshot] of state.snapshots) {
                if (!snapshots.has(key) || snapshot.referenceAuthorityReady !== undefined) snapshots.set(key, snapshot);
            }
        }
        if (!merged) return;
        const state = { ...merged, snapshots };
        this.rootStates.set(this.rootStateMapKey(root, canonical), state);
        this.persistRootState(root, state, canonical);
    }

    /** `analyze`, plus where a resource-limit failure was met, for merging shards. */
    async analyzeShard(
        input: ResolutionProjectInput,
        options?: { readonly unsharded?: boolean; readonly plans?: DiscoveredPlans },
    ): Promise<TypeScriptShardEvidence> {
        clearTimeout(this.idleReleaseTimer);
        this.activeAnalyses += 1;
        this.projectFailureRank = [0, 0];
        try {
            return await this.analyzeProjects(input, options);
        } finally {
            this.activeAnalyses -= 1;
            this.scheduleIdleRelease();
        }
    }

    private scheduleIdleRelease(): void {
        if (this.activeAnalyses > 0 || this.idleReleaseMs <= 0
            || this.sessions.size === 0 && this.referenceDeclarations.size === 0 && !this.parsedConfigs) return;
        clearTimeout(this.idleReleaseTimer);
        this.idleReleaseTimer = setTimeout(() => {
            if (this.activeAnalyses === 0) this.clearSessionState();
        }, this.idleReleaseMs);
        this.idleReleaseTimer.unref?.();
    }

    private async analyzeProjects(
        input: ResolutionProjectInput,
        options?: { readonly unsharded?: boolean; readonly plans?: DiscoveredPlans },
    ): Promise<TypeScriptShardEvidence> {
        const language = normalizeCompilerLanguage(input.language);
        if (!language) {
            throw new Error(`Unsupported resolution language '${input.language}'.`);
        }
        const providerId = compilerProviderIdForLanguage(language);
        const rootPath = normalizeAbsolute(input.rootPath);
        const typeScriptFiles = input.registry.manifest.files
            .filter((file) => file.language === language && isCompilerSourcePath(language, file.path))
            .map((file) => normalizeRelative(file.path))
            .sort();

        if (typeScriptFiles.length === 0) {
            return { evidence: {
                language,
                providerId,
                providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                environmentConfigId: `${language}:${ts.version}:empty`,
                claimsByFile: new Map(),
                affectedSourceFiles: new Set(),
                ...(language === 'javascript' ? { ownedSourceFiles: new Set<string>() } : {}),
                sourceControlFiles: [],
                coverage: {
                    language,
                    providerId,
                    providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                    environmentConfigId: `${language}:${ts.version}:empty`,
                    status: 'complete',
                    sourceFileCount: 0,
                    analyzedSourceFileCount: 0,
                },
            } };
        }

        let plans: ProjectPlan[] = [];
        let discoveryFailure: string | undefined;
        try {
            if (options?.plans) {
                const boundary = new TypeScriptFsBoundary(rootPath);
                plans = options.plans.map(plan => ({ ...plan, boundary }));
            } else {
                plans = this.discoverPlans(rootPath, typeScriptFiles, language);
            }
        } catch (error) {
            if (!(error instanceof TypeScriptReadLimitError)) throw error;
            discoveryFailure = `TypeScript semantic metadata is ${error.bytes} bytes, exceeding the ${TYPESCRIPT_METADATA_FILE_BYTES} byte per-file budget.`;
        }
        // A single changed control or shared import can invalidate every plan.
        // Hand the delta back before either compiler pass can evict its own sessions.
        if (options?.unsharded && this.options.shard && plans.length > this.maxSessions) {
            // A native Program cannot move to the worker that owns another shard.
            const owners = assignProjectShards(plans, this.options.shard.count);
            for (const plan of plans) {
                const cacheKey = sessionCacheKey(rootPath, plan.key);
                if (owners.get(plan.key) !== this.options.shard.index && this.sessions.get(cacheKey)?.prepared) {
                    this.releaseSession(cacheKey);
                }
            }
            // Diagnostics can carry compiler objects. Rediscover errored configs locally.
            const transferable = plans.every(plan => !plan.configErrors.length)
                ? plans.map(({ boundary: _boundary, ...plan }) => plan) : undefined;
            throw new TypeScriptShardsRequired(transferable);
        }
        if (language === 'javascript' && !discoveryFailure && plans.length === 0) {
            const previousState = input.changedFiles
                ? this.previousRootState(rootPath, input.previousRegistry, language, options?.unsharded === true)
                : undefined;
            const manifestPaths = new Set(input.registry.manifest.files.map((file) => normalizeRelative(file.path)));
            const formerOwnedFiles = new Set<string>();
            if (previousState) {
                for (const file of previousState.fileToProject.keys()) {
                    if (manifestPaths.has(file)) formerOwnedFiles.add(file);
                }
            }
            const emptyState: RootResolutionState = {
                unsharded: options?.unsharded,
                registryDigest: registryDigest(input.registry),
                snapshots: new Map(),
                fileToProject: new Map(),
            };
            this.rootStates.set(this.rootStateMapKey(rootPath, language), emptyState);
            this.persistRootState(rootPath, emptyState, language, options?.unsharded === true, input.previousRegistry);
            return { evidence: {
                language,
                providerId,
                providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                environmentConfigId: `${language}:${ts.version}:empty`,
                claimsByFile: new Map(),
                affectedSourceFiles: formerOwnedFiles,
                ownedSourceFiles: new Set(),
                sourceControlFiles: [],
                coverage: {
                    language,
                    providerId,
                    providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                    environmentConfigId: `${language}:${ts.version}:empty`,
                    status: 'complete',
                    sourceFileCount: 0,
                    analyzedSourceFileCount: 0,
                },
            } };
        }
        const shard = options?.unsharded ? undefined : this.options.shard;
        const shardOwner = shard ? assignProjectShards(plans, shard.count) : undefined;
        const owns = (plan: ProjectPlan) => !options?.unsharded && this.options.projectKey !== undefined
            ? plan.key === this.options.projectKey
            : !shard || shardOwner!.get(plan.key) === shard.index;
        const planIndex = new Map(plans.map((plan, index) => [plan.key, index]));
        const currentFileToProject = new Map<string, string>();
        for (const plan of plans) {
            for (const file of plan.relativeFiles) currentFileToProject.set(file, plan.key);
        }
        const ownedByAllPlans = new Set(currentFileToProject.keys());
        const sourceControlFiles = [...new Set(plans.flatMap((plan) => plan.controlFiles))].sort();
        const evidenceEnvironmentConfigId = projectSetEnvironmentConfigId(plans, this.resourceBudget, language);
        const resourceLimitEvidence = (
            failureMessage: string,
            resourceFailure: TypeScriptResourceFailureRank,
        ): TypeScriptShardEvidence => {
            this.clearSessionState();
            const failedFiles = language === 'javascript' && ownedByAllPlans.size > 0
                ? ownedByAllPlans
                : new Set(typeScriptFiles);
            return { resourceFailure, evidence: {
                language,
                providerId,
                providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                environmentConfigId: evidenceEnvironmentConfigId,
                claimsByFile: new Map(),
                affectedSourceFiles: failedFiles,
                ...(language === 'javascript' ? { ownedSourceFiles: failedFiles } : {}),
                sourceControlFiles,
                coverage: {
                    language,
                    providerId,
                    providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                    environmentConfigId: evidenceEnvironmentConfigId,
                    status: 'unavailable',
                    sourceFileCount: failedFiles.size,
                    analyzedSourceFileCount: 0,
                    failureReason: 'resource_limit',
                    failureMessage,
                },
            } };
        };
        const rootResourceFailure = discoveryFailure ?? plans.flatMap(plan => [...(plan.referenceStates?.values() ?? [])])
            .find(state => state.resourceFailure)?.resourceFailure
            ?? compilerRootResourceFailure(plans, this.resourceBudget);
        if (rootResourceFailure) {
            return resourceLimitEvidence(rootResourceFailure, [0, 0]);
        }

        const changedFiles = input.changedFiles
            ? new Set([...input.changedFiles].map(normalizeRelative))
            : undefined;
        const previousState = changedFiles
            ? this.previousRootState(rootPath, input.previousRegistry, language, options?.unsharded === true)
            : undefined;
        const manifestPaths = new Set(input.registry.manifest.files.map((file) => normalizeRelative(file.path)));
        const previousManifestPaths = new Set(
            input.previousRegistry?.manifest.files.map((file) => normalizeRelative(file.path)) ?? [],
        );
        const filesAdded = changedFiles !== undefined
            && [...changedFiles].some((file) => !previousManifestPaths.has(file));
        const affectedByProject = new Map<string, Set<string>>();
        const currentSnapshots = new Map<string, ProjectSnapshot>();
        const projectReferenceAuthorityReady = new Map<string, boolean>();
        const projectEnvironmentChanged = new Set<string>();
        const moduleTargetsByFile = new Map<string, Map<string, string | undefined>>();
        const originsByProject = new Map<string, Map<string, DeclarationOrigin>>();
        const claimsByFile = new Map<string, readonly import('./resolution').ResolutionClaim[]>();

        const externalHashCache = new Map<string, string>();
        const externalDirCache = new Map<string, string>();
        const externalPkgCache = new Map<string, string>();
        const libDirectories = resolveTypeScriptLibDirectories();

        // Without a validated base, a warm session may hold files that changed
        // since it last analyzed; start this root's sessions fresh.
        if (!previousState) {
            for (const plan of plans) this.releaseSession(sessionCacheKey(rootPath, plan.key));
        }

        for (const plan of plans) {
            const previous = previousState?.snapshots.get(plan.key);
            const externalChanged = previous?.referenceAuthorityReady !== undefined
                && (!previous.externalResolution
                    || !verifyExternalResolution(
                        rootPath,
                        previous.externalResolution,
                        plan.boundary,
                        externalHashCache,
                        externalDirCache,
                        externalPkgCache,
                        this.resourceBudget.maxFileBytes,
                    ));
            if (
                !previous
                || previous.environmentConfigId !== plan.environmentConfigId
                || previous.files.size !== plan.relativeFiles.length
                || plan.relativeFiles.some((file) => !previous.files.has(file))
                || externalChanged
            ) {
                projectEnvironmentChanged.add(plan.key);
            }
        }

        // A referenced project's configuration, membership, or outputs can change
        // how dependents resolve it (and whether they are ready) without a changed
        // import. Rebuild those dependents whole. A source edit alone reaches
        // dependents only through their Programs, which see the referenced
        // outputs, or through the import edges below.
        const referenceInvalidated = new Set(projectEnvironmentChanged);
        let expanded = true;
        while (expanded) {
            expanded = false;
            for (const plan of plans) {
                if (referenceInvalidated.has(plan.key)) continue;
                if (plan.referencedProjectKeys.some((key) => referenceInvalidated.has(key))) {
                    referenceInvalidated.add(plan.key);
                    expanded = true;
                }
            }
        }

        for (const plan of plans) {
            const currentFiles = new Set(plan.relativeFiles);
            if (!owns(plan)) {
                // Another shard analyzes this project; keep only what reference
                // propagation needs next time.
                currentSnapshots.set(plan.key, {
                    environmentConfigId: plan.environmentConfigId,
                    files: currentFiles,
                    reverseDependencies: new Map(),
                    projectGlobalSourceFiles: new Set(),
                    referencedProjectKeys: new Set(plan.referencedProjectKeys),
                    unresolvedImports: false,
                });
                continue;
            }
            this.projectFailureRank = [1, planIndex.get(plan.key)!];
            // A snapshot without readiness was kept for another shard's project.
            const kept = previousState?.snapshots.get(plan.key);
            const previous = kept?.referenceAuthorityReady === undefined ? undefined : kept;
            const environmentChanged = referenceInvalidated.has(plan.key);

            // Changed files the previous analysis of this project depended on:
            // its own, and indexed files elsewhere that it imported or took globals from.
            const directlyChanged = new Set<string>();
            if (changedFiles) {
                for (const changed of changedFiles) {
                    if (
                        currentFileToProject.get(changed) === plan.key
                        || previousState?.fileToProject.get(changed) === plan.key
                        || previous?.reverseDependencies.has(changed)
                        || previous?.projectGlobalSourceFiles.has(changed)
                    ) {
                        directlyChanged.add(changed);
                    }
                }
            }

            const cacheKey = sessionCacheKey(rootPath, plan.key);
            if (environmentChanged) {
                this.releaseSession(cacheKey);
            }
            const existingSession = this.sessions.get(cacheKey);
            if (changedFiles && existingSession?.environmentConfigId === plan.environmentConfigId) {
                for (const changed of changedFiles) {
                    if (!currentFiles.has(changed)) {
                        existingSession.session.invalidateFile(normalizeAbsolute(path.join(rootPath, changed)));
                    }
                }
            }

            // Nothing this project's claims depend on changed: keep its snapshot
            // and skip its Program. An added file can satisfy an import that did
            // not resolve before, which the snapshot cannot rule out.
            if (
                changedFiles
                && previous?.referenceAuthorityReady !== undefined
                && !environmentChanged
                && directlyChanged.size === 0
                && !(filesAdded && previous.unresolvedImports)
            ) {
                currentSnapshots.set(plan.key, previous);
                projectReferenceAuthorityReady.set(plan.key, previous.referenceAuthorityReady);
                affectedByProject.set(plan.key, new Set());
                continue;
            }

            const session = this.getOrCreateSession(plan);
            const refreshFiles = !existingSession || existingSession.environmentConfigId !== plan.environmentConfigId
                ? []
                : changedFiles
                    ? plan.relativeFiles.filter(file => changedFiles.has(file))
                    : [...plan.relativeFiles];
            for (const relativeFile of refreshFiles) {
                const absoluteFile = normalizeAbsolute(path.join(rootPath, relativeFile));
                if (fs.existsSync(absoluteFile)) {
                    session.invalidateFile(absoluteFile);
                }
            }
            const updateResourceFailure = session.getResourceLimitFailure();
            if (updateResourceFailure) {
                return resourceLimitEvidence(updateResourceFailure, [1, planIndex.get(plan.key)!]);
            }

            const programStartedAt = performance.now();
            const program = session.getProgram();
            perfTrace('typescript.program', performance.now() - programStartedAt, { project: plan.key, files: plan.relativeFiles.length });
            const programResourceFailure = session.getResourceLimitFailure();
            if (programResourceFailure) {
                return resourceLimitEvidence(programResourceFailure, [1, planIndex.get(plan.key)!]);
            }
            let referenceReady = true;
            if (plan.referencedProjectKeys.length > 0) {
                const referenceStartedAt = performance.now();
                const proven = referenceStatesReady(
                    plan.referenceConfigPaths ?? [],
                    config => plan.referenceStates?.get(config) ?? { outputs: [], references: [], unproven: true },
                );
                referenceReady = proven
                    ?? !program.getSemanticDiagnostics().some((diagnostic) => diagnostic.code === 6305);
                perfTrace('typescript.reference_authority', performance.now() - referenceStartedAt, {
                    project: plan.key,
                    decision: proven === undefined ? 'diagnostics' : 'outputs',
                    ready: referenceReady,
                });
                const diagnosticResourceFailure = session.getResourceLimitFailure();
                if (diagnosticResourceFailure) {
                    return resourceLimitEvidence(diagnosticResourceFailure, [1, planIndex.get(plan.key)!]);
                }
            }
            projectReferenceAuthorityReady.set(plan.key, referenceReady);
            const origins = new Map<string, DeclarationOrigin>();
            const conflicts = new Set<string>();
            const controls = new Set(plan.controlFiles);
            for (const state of plan.referenceStates?.values() ?? []) {
                for (const origin of state.origins ?? []) {
                    const relative = relativeInsideRoot(rootPath, origin.output);
                    if (!relative || !controls.has(relative)) continue;
                    if (origins.has(origin.output)) conflicts.add(origin.output);
                    origins.set(origin.output, origin);
                }
            }
            // A stale declaration must never identify a current implementation.
            const unverifiedSources = new Set<string>();
            const loaded = new Set(program.getSourceFileNames().map(normalizeAbsolute));
            for (const [output, origin] of origins) {
                if (!loaded.has(output)) {
                    origins.delete(output);
                    continue;
                }
                const declaration = program.getSourceFile(output);
                if (conflicts.has(output) || !declaration || stableHash(declaration.text) !== origin.hash) {
                    origins.delete(output);
                    const source = relativeInsideRoot(rootPath, origin.source);
                    if (source && manifestPaths.has(source)) unverifiedSources.add(source);
                }
            }
            originsByProject.set(plan.key, origins);
            // A new program member or declaration redirect can change the resolution
            // of an unchanged import. Only reuse edges with identical membership.
            const loadedIdentities = [...loaded]
                .map((file) => programFileIdentity(rootPath, file, libDirectories))
                .sort();
            const normalizedOrigins = [...origins]
                .map(([output, origin]) => [
                    rootRelativeOrAbsolutePath(rootPath, output),
                    {
                        output: rootRelativeOrAbsolutePath(rootPath, origin.output),
                        source: rootRelativeOrAbsolutePath(rootPath, origin.source),
                        hash: origin.hash,
                        functions: origin.functions,
                    },
                ] as const)
                .sort(([left], [right]) => left.localeCompare(right));
            const programFilesHash = stableHash([loadedIdentities, normalizedOrigins, [...unverifiedSources].sort()]);
            const base = language === 'typescript' && previous && !environmentChanged && changedFiles && !filesAdded
                && referenceReady && previous.referenceAuthorityReady && !unverifiedSources.size
                && previous.programFilesHash === programFilesHash
                && [...changedFiles].every(file => {
                    if (!currentFiles.has(file) || previous.projectGlobalSourceFiles.has(file)) return false;
                    const source = sourceFileForProgram(program, path.join(rootPath, file));
                    return source && !sourceCanAffectProjectGlobals(source);
                })
                ? previous : undefined;
            const refresh = base ? changedFiles : undefined;
            const targets = new Map<string, Map<string, string | undefined>>();
            const bareSpecifiers = new Set<string>();
            const dependencies = buildReverseDependencies(program, plan, manifestPaths, session, origins, targets, refresh, bareSpecifiers);
            const currentProjectGlobalFiles = projectGlobalSourceFiles(program, plan, manifestPaths, refresh);
            if (base && refresh) {
                for (const [target, sources] of base.reverseDependencies) {
                    for (const source of sources) {
                        if (refresh.has(source)) continue;
                        const edges = dependencies.reverse.get(target) ?? new Set<string>();
                        edges.add(source);
                        dependencies.reverse.set(target, edges);
                    }
                }
                for (const file of base.projectGlobalSourceFiles) if (!refresh.has(file)) currentProjectGlobalFiles.add(file);
                for (const [file, bindings] of base.moduleTargets ?? []) if (!refresh.has(file)) targets.set(file, new Map(bindings));
                // A removed unresolved import may cause extra work on a later addition, never a missed edge.
                dependencies.unresolvedImports ||= base.unresolvedImports;
            }
            for (const [file, bindings] of targets) moduleTargetsByFile.set(file, bindings);
            const surfaces = new Map(base?.surfaces);
            if (language === 'typescript' && referenceReady && !plan.configErrors.length) {
                const candidates = new Map<string, string>();
                for (const [index, file] of plan.relativeFiles.entries()) {
                    if (refresh && !refresh.has(file)) continue;
                    surfaces.delete(file);
                    if (!currentProjectGlobalFiles.has(file)) candidates.set(plan.absoluteFiles[index], file);
                }
                for (const [file, hash] of declarationSurfaces(program, candidates)) surfaces.set(file, hash);
            }
            // A source edit can restore a previously stale output even when
            // that output supplied no usable reverse edge in the last snapshot.
            for (const source of unverifiedSources) currentProjectGlobalFiles.add(source);
            let externalResolution: ExternalResolutionWitness;
            if (base?.externalResolution && refresh) {
                const { nodeModulesDirs } = externalSearchDirectories(rootPath, plan);
                const mergedPackages = new Map(base.externalResolution.packages);
                for (const [pkg, digest] of probeBarePackages(
                    rootPath,
                    nodeModulesDirs,
                    bareSpecifiers,
                    plan.boundary,
                    externalHashCache,
                    externalPkgCache,
                    this.resourceBudget.maxFileBytes,
                )) {
                    mergedPackages.set(pkg, digest);
                }
                externalResolution = {
                    files: base.externalResolution.files,
                    directories: base.externalResolution.directories,
                    packages: [...mergedPackages.entries()].sort(([left], [right]) => left.localeCompare(right)),
                };
            } else {
                externalResolution = collectExternalResolution(
                    rootPath,
                    plan,
                    [...loaded],
                    manifestPaths,
                    bareSpecifiers,
                    plan.boundary,
                    libDirectories,
                    externalHashCache,
                    externalDirCache,
                    externalPkgCache,
                    this.resourceBudget.maxFileBytes,
                );
            }
            currentSnapshots.set(plan.key, {
                environmentConfigId: plan.environmentConfigId,
                files: currentFiles,
                reverseDependencies: dependencies.reverse,
                programFilesHash, surfaces, moduleTargets: targets,
                projectGlobalSourceFiles: currentProjectGlobalFiles,
                referencedProjectKeys: new Set(plan.referencedProjectKeys),
                unresolvedImports: dependencies.unresolvedImports,
                externalResolution,
            });
            if (changedFiles) {
                for (const changed of changedFiles) {
                    if (dependencies.reverse.has(changed) || currentProjectGlobalFiles.has(changed)) {
                        directlyChanged.add(changed);
                    }
                }
            }

            let affected: Set<string>;
            if (!changedFiles || !previous || environmentChanged) {
                affected = new Set(plan.relativeFiles);
            } else if ([...directlyChanged].some((file) => (
                currentProjectGlobalFiles.has(file)
                || previous.projectGlobalSourceFiles.has(file)
            ))) {
                affected = new Set(plan.relativeFiles);
            } else {
                const [file] = directlyChanged;
                const remapped = base && directlyChanged.size === 1 && base.referenceAuthorityReady && referenceReady
                    && surfaces.has(file) && surfaces.get(file) === base.surfaces?.get(file)
                    ? remapTypeScriptCallers(input, file, currentFiles, plan.environmentConfigId) : undefined;
                if (remapped) {
                    for (const [owner, claims] of remapped) claimsByFile.set(owner, claims);
                    affectedByProject.set(plan.key, new Set([file]));
                    continue;
                }
                const dependents = transitiveDependents(
                    [...directlyChanged],
                    unionReverseDependencies(previous.reverseDependencies, dependencies.reverse),
                );
                affected = new Set([...dependents].filter((file) => currentFiles.has(file)));
            }
            affectedByProject.set(plan.key, affected);
        }

        // Readiness decides whether every file of a project is available, so a
        // change in it affects the whole project, not only the changed files.
        for (const plan of plans) {
            const snapshot = currentSnapshots.get(plan.key);
            if (!snapshot || !owns(plan)) continue;
            const ready = projectReferenceAuthorityReady.get(plan.key) ?? true;
            const previousReady = previousState?.snapshots.get(plan.key)?.referenceAuthorityReady;
            if (previousReady !== undefined && previousReady !== ready) {
                affectedByProject.set(plan.key, new Set(plan.relativeFiles));
            }
            currentSnapshots.set(plan.key, { ...snapshot, referenceAuthorityReady: ready });
        }

        const unavailableSourceFiles = new Set<string>();
        let ownedSourceFileCount = 0;
        for (const plan of plans) {
            if (!owns(plan)) continue;
            ownedSourceFileCount += plan.relativeFiles.length;
            if (plan.configErrors.length > 0 || projectReferenceAuthorityReady.get(plan.key) === false) {
                for (const file of plan.relativeFiles) unavailableSourceFiles.add(file);
            }
        }

        const manifestByPath = new Map(input.registry.manifest.files.map((file) => [file.path, file]));
        const affectedSourceFiles = new Set(claimsByFile.keys());
        if (previousState) {
            for (const file of previousState.fileToProject.keys()) {
                if (!currentFileToProject.has(file) && manifestByPath.has(file)) {
                    affectedSourceFiles.add(file);
                }
            }
        }

        for (const plan of plans) {
            if (!owns(plan)) continue;
            const affected = affectedByProject.get(plan.key) ?? new Set<string>();
            this.projectFailureRank = [2, planIndex.get(plan.key)!];
            for (const file of affected) {
                if (manifestByPath.has(file)) affectedSourceFiles.add(file);
            }
            if (affected.size === 0) continue;

            const cacheKey = sessionCacheKey(rootPath, plan.key);
            const session = this.sessions.get(cacheKey)?.session;
            if (!session) {
                // The session may have been evicted while processing a large multi-project repo.
                this.getOrCreateSession(plan);
            }
            const activeSession = this.sessions.get(cacheKey)!.session;
            const activeResourceFailure = activeSession.getResourceLimitFailure();
            if (activeResourceFailure) {
                return resourceLimitEvidence(activeResourceFailure, [2, planIndex.get(plan.key)!]);
            }
            const program = activeSession.getProgram();
            const activeProgramResourceFailure = activeSession.getResourceLimitFailure();
            if (activeProgramResourceFailure) {
                return resourceLimitEvidence(activeProgramResourceFailure, [2, planIndex.get(plan.key)!]);
            }

            if (plan.configErrors.length > 0 || projectReferenceAuthorityReady.get(plan.key) === false) {
                for (const file of affected) {
                    if (manifestByPath.has(file)) claimsByFile.set(file, []);
                }
                continue;
            }

            const programSources: TypeScriptProgramSourceFile[] = [];
            for (let index = 0; index < plan.relativeFiles.length; index += 1) {
                const relativeFile = plan.relativeFiles[index];
                const sourceFile = sourceFileForProgram(program, plan.absoluteFiles[index]);
                if (!sourceFile) continue;
                programSources.push({ projectPath: relativeFile, sourceFile });
            }
            const declarationTargets = new Map<string, Map<string, TypeScriptSemanticTarget>>();
            const own = new Set(plan.relativeFiles);
            for (const fileName of program.getSourceFileNames()) {
                const absolute = normalizeAbsolute(fileName);
                const origin = originsByProject.get(plan.key)?.get(absolute);
                const relative = relativeInsideRoot(rootPath, origin?.source ?? absolute);
                if (!relative || own.has(relative) || !manifestPaths.has(relative)) continue;
                if (!origin) {
                    const sourceFile = program.getSourceFile(fileName);
                    if (sourceFile && !sourceFile.isDeclarationFile) programSources.push({ projectPath: relative, sourceFile });
                    continue;
                }
                const targets = new Map<string, TypeScriptSemanticTarget>();
                const symbols = input.registry.symbolsByFile.get(relative) ?? [];
                for (const name of new Set(origin.functions)) {
                    const matches = symbols.filter(symbol => symbol.kind === 'function' && symbol.name === name
                        && symbol.parentQualifiedNamePath.length === 0);
                    if (matches.length !== 1) continue;
                    const { startLine, endLine, startByte, endByte, startColumn, endColumn } = matches[0].span;
                    if (startByte === undefined || endByte === undefined || startColumn === undefined || endColumn === undefined) continue;
                    targets.set(name, { file: relative, name, kind: 'function',
                        span: { startLine, endLine, startByte, endByte, startColumn, endColumn } });
                }
                if (targets.size) declarationTargets.set(absolute, targets);
            }
            const claimsStartedAt = performance.now();
            const evidence = analyzeTypeScriptProgram(program, programSources, {
                api: activeSession.getApi(),
                declarationTargets,
                sourceFiles: new Set([...affected].filter((file) => manifestByPath.has(file))),
                language,
            });
            this.assertEvidenceSourcesCurrent(input, evidence, affected);
            const projectClaims = buildTypeScriptResolutionClaims({
                registry: input.registry,
                environmentConfigId: plan.environmentConfigId,
                providerId: evidence.providerId,
                providerVersion: evidence.providerVersion,
                occurrencesByFile: evidence.occurrencesByFile,
                sourceFiles: affected,
                language,
            });
            perfTrace('typescript.claims', performance.now() - claimsStartedAt, { project: plan.key, files: affected.size });
            for (const file of affected) {
                if (!manifestByPath.has(file)) continue;
                claimsByFile.set(file, projectClaims.get(file) ?? []);
            }
        }

        const state: RootResolutionState = {
            unsharded: options?.unsharded,
            registryDigest: registryDigest(input.registry),
            snapshots: currentSnapshots,
            fileToProject: currentFileToProject,
        };
        this.rootStates.set(this.rootStateMapKey(rootPath, language), state);
        this.persistRootState(rootPath, state, language, options?.unsharded === true, input.previousRegistry);

        // Unsharded, every TypeScript file belongs to one of the plans; for JavaScript,
        // only files inside explicitly JS-enabled configured projects are owned here.
        const ownedSourceFiles = language === 'javascript'
            ? new Set(plans.filter(owns).flatMap((plan) => plan.relativeFiles))
            : undefined;
        const sourceFileCount = language === 'javascript'
            ? ownedSourceFileCount
            : shard || (!options?.unsharded && this.options.projectKey !== undefined)
                ? ownedSourceFileCount
                : typeScriptFiles.length;
        return { evidence: {
            language,
            providerId,
            providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
            environmentConfigId: evidenceEnvironmentConfigId,
            claimsByFile,
            moduleTargetsByFile,
            affectedSourceFiles,
            ...(ownedSourceFiles ? { ownedSourceFiles } : {}),
            sourceControlFiles,
            coverage: {
                language,
                providerId,
                providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                environmentConfigId: evidenceEnvironmentConfigId,
                status: unavailableSourceFiles.size === 0
                    ? 'complete'
                    : unavailableSourceFiles.size === sourceFileCount
                        ? 'unavailable'
                        : 'degraded',
                sourceFileCount,
                analyzedSourceFileCount: Math.max(
                    0,
                    sourceFileCount - unavailableSourceFiles.size,
                ),
            },
        } };
    }

    getSessionStats(): { readonly active: number; readonly max: number; readonly keys: readonly string[] } {
        return {
            active: this.sessions.size,
            max: this.maxSessions,
            keys: [...this.sessions.keys()].sort(),
        };
    }

    async dispose(): Promise<void> {
        clearTimeout(this.idleReleaseTimer);
        this.clearSessionState();
    }

    private clearSessionState(): void {
        for (const cached of this.sessions.values()) this.disposeCachedSession(cached);
        this.sessions.clear();
        this.parsedConfigs = undefined;
        this.rootStates.clear();
        this.referenceDeclarations.clear();
    }

    /**
     * Native disposal can fail after the client closes. Every caller keeps its
     * maps consistent, so one failure must not skip the remaining disposals or
     * leave a disposed session cached, and the idle timer must not throw.
     */
    private disposeCachedSession(cached: CachedSession): void {
        try {
            cached.session.dispose();
        } catch (error) {
            console.warn(
                `[TypeScriptResolution] Failed to dispose the session for ${cached.key}: `
                + `${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    /**
     * The state of the analysis that produced `previousRegistry`, from memory
     * or disk. A state from any other registry (a failed publication, an older
     * index) is not a valid delta base and yields a full analysis.
     */
    private rootStateMapKey(rootPath: string, language: CompilerSemanticLanguage): string {
        return language === 'typescript' ? rootPath : `${language}\0${rootPath}`;
    }

    private previousRootState(
        rootPath: string,
        previousRegistry: ResolutionProjectInput['previousRegistry'],
        language: CompilerSemanticLanguage = 'typescript',
        unsharded = false,
    ): RootResolutionState | undefined {
        if (!previousRegistry) return undefined;
        const digest = registryDigest(previousRegistry);
        const inMemory = this.rootStates.get(this.rootStateMapKey(rootPath, language));
        if (inMemory?.registryDigest === digest && (!unsharded || !this.options.shard || inMemory.unsharded)) return inMemory;
        if (!this.options.stateDirectory) return inMemory?.registryDigest === digest ? inMemory : undefined;
        if (unsharded && this.options.shard) {
            const snapshots = new Map<string, ProjectSnapshot>();
            let merged: RootResolutionState | undefined;
            const loadCandidate = (candidate: RootResolutionState | undefined) => {
                if (!candidate || candidate.registryDigest !== digest) return;
                merged = candidate;
                for (const [key, snapshot] of candidate.snapshots) {
                    if (!snapshots.has(key) || snapshot.referenceAuthorityReady !== undefined) {
                        snapshots.set(key, snapshot);
                    }
                }
            };
            loadCandidate(inMemory);
            for (let index = 0; index < this.options.shard.count; index += 1) {
                // Missing shard state falls back to rebuilding only that shard's projects.
                loadCandidate(this.readRootState(
                    this.rootStatePath(rootPath, language, { index, count: this.options.shard.count }), digest,
                ));
            }
            return merged ? { ...merged, snapshots } : undefined;
        }
        return this.readRootState(this.rootStatePath(rootPath, language), digest);
    }

    /** The saved state for `digest`: the newest analysis, or the base it started from. */
    private readRootState(statePath: string, digest: string): RootResolutionState | undefined {
        for (const candidate of [statePath, rootStateBasePath(statePath)]) {
            try {
                const state = parseRootState(fs.readFileSync(candidate, 'utf8'));
                if (state?.registryDigest === digest) return state;
            } catch {
                // An absent file is the same as one for another registry.
            }
        }
        return undefined;
    }

    /**
     * Best effort: a missing or unreadable state only costs a full analysis.
     * This runs before publication, which can still be abandoned, so the state
     * of `previousRegistry` stays readable until a later analysis builds on another.
     */
    private persistRootState(
        rootPath: string,
        state: RootResolutionState,
        language: CompilerSemanticLanguage = 'typescript',
        unsharded = false,
        previousRegistry?: ResolutionProjectInput['previousRegistry'],
    ): void {
        if (!this.options.stateDirectory) return;
        const targets = unsharded && this.options.shard
            ? Array.from({ length: this.options.shard.count }, (_, index) =>
                this.rootStatePath(rootPath, language, { index, count: this.options.shard!.count }),
            )
            : [this.rootStatePath(rootPath, language)];
        const serialized = serializeRootState(state);
        const baseDigest = previousRegistry && registryDigest(previousRegistry);
        try {
            fs.mkdirSync(this.options.stateDirectory, { recursive: true });
            if (baseDigest !== undefined && baseDigest !== state.registryDigest) {
                for (const target of targets) {
                    if (savedRegistryDigest(target) === baseDigest) fs.renameSync(target, rootStateBasePath(target));
                }
            }
            // All shard paths point at one immutable state until individually
            // replaced by a sharded run. Link from our private file, never a rival writer.
            const source = `${targets[0]}.${process.pid}.${randomUUID()}.tmp`;
            try {
                fs.writeFileSync(source, serialized);
                for (const target of targets.slice(1)) {
                    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
                    try {
                        fs.linkSync(source, temporary);
                        fs.renameSync(temporary, target);
                    } finally {
                        fs.rmSync(temporary, { force: true });
                    }
                }
                fs.renameSync(source, targets[0]);
            } catch (error) {
                fs.rmSync(source, { force: true });
                throw error;
            }
        } catch (error) {
            console.warn(`[TypeScriptResolution] Could not persist resolution state for '${rootPath}': ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private rootStatePath(
        rootPath: string,
        language: CompilerSemanticLanguage = 'typescript',
        shardOverride?: Readonly<{ index: number; count: number }>,
    ): string {
        const shard = shardOverride ?? this.options.shard;
        const langSuffix = language === 'typescript' ? '' : `.${language}`;
        const suffix = shard ? `.shard-${shard.index}-of-${shard.count}` : '';
        return path.join(this.options.stateDirectory!, `${createHash('sha256').update(rootPath).digest('hex')}${langSuffix}${suffix}.json`);
    }

    private releaseSession(key: string): void {
        const cached = this.sessions.get(key);
        if (!cached) return;
        this.disposeCachedSession(cached);
        this.sessions.delete(key);
    }

    private discoverPlans(
        rootPath: string,
        relativeFiles: readonly string[],
        language: CompilerSemanticLanguage = 'typescript',
        options: DiscoverPlansOptions = {},
    ): ProjectPlan[] {
        const normalizedRoot = normalizeAbsolute(rootPath);
        const boundary = new TypeScriptFsBoundary(normalizedRoot);
        const batch = options.shared || !options.controlsOnly
            ? new TypeScriptConfigBatch(boundary, this.parsedConfigs?.root === normalizedRoot ? this.parsedConfigs.projects : undefined)
            : undefined;
        try {
            const plans = this.planProjects(normalizedRoot, relativeFiles, language, options, boundary, batch);
            if (batch?.verified.size) this.parsedConfigs = { root: normalizedRoot, projects: batch.verified };
            return plans;
        } finally { batch?.close(); }
    }

    private planProjects(
        normalizedRoot: string,
        relativeFiles: readonly string[],
        language: CompilerSemanticLanguage,
        options: DiscoverPlansOptions,
        boundary: TypeScriptFsBoundary,
        batch?: TypeScriptConfigBatch,
    ): ProjectPlan[] {
        const discoverOptions = options;
        // Saved reference proofs belong to one discovery root, so they are read
        // once here instead of once per project lookup.
        this.referenceDeclarations.load(normalizedRoot, {
            providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
            compilerVersion: ts.version,
        });
        const shared = options.shared ?? newDiscoverPlansSharedState();
        const configCache = shared.configCache;
        const configuredGroups = new Map<string, string[]>();
        const inferredFiles: string[] = [];

        // An unreadable config is not a usable candidate: files it would have covered fall through to
        // the next candidate or the inferred group. It stays a control file of those plans, so fixing
        // it changes their environment identity.
        const unreadableConfigs = shared.unreadableConfigs;
        const controlHashCache = new Map<string, string>();
        const load = (configPath: string): TypeScriptConfiguredProject | undefined => {
            const normalized = normalizeAbsolute(configPath);
            if (!boundary.isInsideRepoRoot(normalized)) return undefined;
            const cached = configCache.get(normalized);
            if (cached) return cached;
            if (unreadableConfigs.has(normalized)) return undefined;
            try {
                const project = loadTypeScriptConfiguredProject(normalized, { boundary, batch, rootPath: normalizedRoot });
                configCache.set(normalized, project);
                shared.fileNameSets.set(project.configPath, new Set(project.fileNames));
                return project;
            } catch (error) {
                if (!(error instanceof TypeScriptConfigReadError)) throw error;
                unreadableConfigs.add(normalized);
                console.warn(`[TypeScriptResolution] Skipping unreadable TypeScript config: ${error.message}`);
                return undefined;
            }
        };

        for (const relativeFile of relativeFiles) {
            const absoluteFile = normalizeAbsolute(path.join(normalizedRoot, relativeFile));
            let selected: TypeScriptConfiguredProject | undefined;
            for (const configPath of candidateConfigPaths(normalizedRoot, absoluteFile, shared.configExistsCache)) {
                const project = load(configPath);
                if (!project) continue;
                let fileNames = shared.fileNameSets.get(project.configPath);
                if (!fileNames) {
                    fileNames = new Set(project.fileNames);
                    shared.fileNameSets.set(project.configPath, fileNames);
                }
                if (
                    (language === 'typescript' || project.options.allowJs === true)
                    && fileNames.has(absoluteFile)
                ) {
                    selected = project;
                    break;
                }
            }
            if (!selected) {
                // Only TypeScript uses inferred compiler projects; JavaScript requires
                // an explicit JS-enabled project boundary (jsconfig.json or allowJs: true).
                if (language === 'typescript') {
                    inferredFiles.push(relativeFile);
                }
                continue;
            }
            const group = configuredGroups.get(selected.configPath) ?? [];
            group.push(relativeFile);
            configuredGroups.set(selected.configPath, group);
        }

        const referenceStates = new Map<string, TypeScriptReferenceDeclarationState>();
        const stateFor = (project: TypeScriptConfiguredProject): TypeScriptReferenceDeclarationState => {
            let state = referenceStates.get(project.configPath);
            if (!state) {
                const key = configuredProjectKey(normalizedRoot, project.configPath, language);
                const cacheKey = sessionCacheKey(normalizedRoot, key);
                const prepare = options.controlsOnly && options.shared && configuredGroups.has(project.configPath)
                    && !this.sessions.has(cacheKey) && this.sessions.size < this.maxSessions;
                state = referenceDeclarationState(project, this.referenceDeclarations, this.resourceBudget, boundary,
                    prepare ? (session, observation) => {
                        this.sessions.set(cacheKey, {
                            key: cacheKey, session, lastUsed: ++this.useCounter,
                            prepared: { root: normalizedRoot, projectHash: project.identity.projectHash, observation },
                        });
                    } : undefined);
                referenceStates.set(project.configPath, state);
            }
            return state;
        };
        const plans: ProjectPlan[] = [];
        for (const [configPath, files] of [...configuredGroups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
            const project = load(configPath);
            if (!project) continue;
            const sortedFiles = [...files].sort();
            const absoluteFiles = sortedFiles.map((file) => normalizeAbsolute(path.join(normalizedRoot, file)));
            const control = projectControlFiles(normalizedRoot, project, absoluteFiles, load, stateFor, boundary, language);
            const environmentConfigId = discoverOptions.controlsOnly
                ? `${language}:${ts.version}:configured:controls-only`
                : `${language}:${ts.version}:configured:${stableHash({
                    providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                    compilerVersion: ts.version,
                    configPath: rootRelativeOrAbsolutePath(normalizedRoot, project.configPath),
                    projectHash: project.identity.projectHash,
                    compilerOptions: normalizeCompilerOptionsIdentity(project.options, normalizedRoot),
                    registryFiles: sortedFiles,
                    configErrors: diagnosticIdentity(project.errors, normalizedRoot),
                    controls: controlIdentity(normalizedRoot, control.controls, boundary, controlHashCache),
                    semanticResourceBudget: this.resourceBudget,
                })}`;
            plans.push({
                key: configuredProjectKey(normalizedRoot, project.configPath, language),
                mode: 'configured',
                rootPath: normalizedRoot,
                configPath: project.configPath,
                configuredProject: project,
                relativeFiles: sortedFiles,
                absoluteFiles,
                compilerRootFiles: project.fileNames,
                options: project.options,
                configErrors: project.errors,
                controlFiles: control.controls
                    .map((file) => relativeInsideRoot(normalizedRoot, file))
                    .filter((file): file is string => Boolean(file)),
                environmentConfigId,
                referencedProjectKeys: control.referencedProjectKeys,
                referenceConfigPaths: referenceConfigs(project, boundary),
                referenceStates,
                boundary,
            });
        }

        if (inferredFiles.length > 0) {
            const sortedFiles = [...inferredFiles].sort();
            const absoluteFiles = sortedFiles.map((file) => normalizeAbsolute(path.join(normalizedRoot, file)));
            const options = inferredCompilerOptions();
            const controls = packageControlFiles(normalizedRoot, absoluteFiles);
            const environmentConfigId = discoverOptions.controlsOnly
                ? `typescript:${ts.version}:inferred:controls-only`
                : `typescript:${ts.version}:inferred:${stableHash({
                    providerVersion: TYPESCRIPT_COMPILER_PROVIDER_VERSION,
                    compilerVersion: ts.version,
                    rootPath: '.',
                    compilerOptions: normalizeCompilerOptionsIdentity(options, normalizedRoot),
                    registryFiles: sortedFiles,
                    controls: controlIdentity(normalizedRoot, controls, boundary, controlHashCache),
                    semanticResourceBudget: this.resourceBudget,
                })}`;
            plans.push({
                key: inferredProjectKey(),
                mode: 'inferred',
                rootPath: normalizedRoot,
                relativeFiles: sortedFiles,
                absoluteFiles,
                compilerRootFiles: absoluteFiles,
                options,
                configErrors: [],
                controlFiles: controls
                    .map((file) => relativeInsideRoot(normalizedRoot, file))
                    .filter((file): file is string => Boolean(file)),
                environmentConfigId,
                referencedProjectKeys: [],
                boundary,
            });
        }

        this.scheduleIdleRelease();
        this.referenceDeclarations.flush();
        return plans.sort((left, right) => left.key.localeCompare(right.key));
    }

    private getOrCreateSession(plan: ProjectPlan): ProgramSession {
        const cacheKey = sessionCacheKey(plan.rootPath, plan.key);
        const existing = this.sessions.get(cacheKey);
        if (existing && existing.environmentConfigId === plan.environmentConfigId) {
            existing.lastUsed = ++this.useCounter;
            return existing.session;
        }
        if (existing?.prepared && existing.prepared.root === plan.rootPath
            && existing.prepared.projectHash === plan.configuredProject?.identity.projectHash
            && verifyTypeScriptFsObservation(existing.prepared.observation, this.resourceBudget, plan.boundary)) {
            this.sessions.set(cacheKey, {
                key: cacheKey, environmentConfigId: plan.environmentConfigId,
                session: existing.session, lastUsed: ++this.useCounter,
            });
            return existing.session;
        }
        if (existing) {
            this.disposeCachedSession(existing);
            this.sessions.delete(cacheKey);
        }

        const session: ProgramSession = plan.mode === 'configured'
            ? new TypeScriptLanguageServiceSession(plan.configPath!, this.resourceBudget, plan.configuredProject, plan.boundary)
            : new InferredLanguageServiceSession(
                plan.rootPath,
                plan.absoluteFiles,
                plan.options,
                this.resourceBudget,
                plan.boundary,
            );
        this.sessions.set(cacheKey, {
            key: cacheKey,
            environmentConfigId: plan.environmentConfigId,
            session,
            lastUsed: ++this.useCounter,
        });
        this.evictSessions();
        return this.sessions.get(cacheKey)?.session ?? session;
    }

    private evictSessions(): void {
        while (this.sessions.size > this.maxSessions) {
            const victim = [...this.sessions.values()].sort((left, right) => (
                left.lastUsed - right.lastUsed || left.key.localeCompare(right.key)
            ))[0];
            this.disposeCachedSession(victim);
            this.sessions.delete(victim.key);
        }
    }

    private assertEvidenceSourcesCurrent(
        input: ResolutionProjectInput,
        evidence: TypeScriptProjectEvidence,
        affected: ReadonlySet<string>,
    ): void {
        const manifestByPath = new Map(input.registry.manifest.files.map((file) => [file.path, file]));
        const filesToVerify = new Set<string>();
        for (const [sourceFile, occurrences] of evidence.occurrencesByFile) {
            if (affected.has(sourceFile)) filesToVerify.add(sourceFile);
            for (const occurrence of occurrences) {
                if (occurrence.target) filesToVerify.add(occurrence.target.file);
                for (const candidate of occurrence.candidates ?? []) filesToVerify.add(candidate.file);
            }
        }
        for (const relativeFile of filesToVerify) {
            const manifest = manifestByPath.get(relativeFile);
            if (!manifest) continue;
            const absolute = normalizeAbsolute(path.join(input.rootPath, relativeFile));
            if (!fs.existsSync(absolute)) {
                throw new Error(`TypeScript semantic source disappeared before claim publication: '${relativeFile}'.`);
            }
            const currentHash = fileContentHash(absolute, this.resourceBudget.maxFileBytes);
            if (currentHash !== manifest.hash) {
                throw new Error(`TypeScript semantic source changed before claim publication: '${relativeFile}'.`);
            }
        }
    }
}
