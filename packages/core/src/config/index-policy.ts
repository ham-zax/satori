import * as fsSync from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import {
    ALL_TEXT_INDEX_MARKER,
    SOURCE_SUPPORTED_EXTENSIONS,
    getIndexableExactFilenames,
} from './defaults';
import {
    detectLanguageFromShebang,
    getLanguageAdapterByExtension,
    isLanguageCapabilitySupportedForLanguage,
    isSearchableLanguageSource,
    pathDeterminedLanguageId,
} from '../language/registry';


export const INDEX_FILE_ADMISSION_VERSION = 'index-file-admission-v6-large-generated-sources';

export const MAX_INDEXED_SOURCE_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_ALL_TEXT_MAX_BYTES = 1_048_576;
const TEXT_PROBE_BYTES = 8192;
const GENERATED_SINGLE_LINE_WEB_ASSET_MIN_BYTES = 128 * 1024;
const GENERATED_SINGLE_LINE_WEB_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css']);
const GENERATED_SOURCE_FILE_MIN_BYTES = 256 * 1024;
const GENERATED_SOURCE_MARKER_PROBE_BYTES = 1024;
const GENERATED_SOURCE_EXTENSIONS = new Set<string>(SOURCE_SUPPORTED_EXTENSIONS);
const GENERATED_SOURCE_COMMENT_OPENER = /^(?:\/\/|\/\*|\*|#|--|;)/;

export function normalizeSupportedExtension(extension: string): string {
    const value = extension.trim();
    if (!value) {
        return '';
    }
    if (value === ALL_TEXT_INDEX_MARKER) {
        return ALL_TEXT_INDEX_MARKER;
    }
    return value.startsWith('.') ? value.toLowerCase() : `.${value.toLowerCase()}`;
}

export function normalizeSupportedExtensions(extensions: readonly string[]): string[] {
    return [...new Set(
        extensions
            .map(normalizeSupportedExtension)
            .filter((extension) => extension.length > 0)
    )];
}

function parsePositiveInteger(rawValue: string | undefined, fallback: number): number {
    if (!rawValue) {
        return fallback;
    }
    const parsed = Number.parseInt(rawValue, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getAllTextMaxBytes(): number {
    return parsePositiveInteger(process.env.SATORI_ALL_TEXT_MAX_BYTES, DEFAULT_ALL_TEXT_MAX_BYTES);
}

function isAllowedExactFilename(relativePath: string, extensionSet: ReadonlySet<string>): boolean {
    const basename = path.basename(relativePath).toLowerCase();
    return getIndexableExactFilenames(extensionSet).some((filename) => filename.toLowerCase() === basename);
}

function isUtf8TextBufferUnderLimit(size: number, view: Buffer): boolean {
    if (size > getAllTextMaxBytes()) {
        return false;
    }
    if (size === 0) {
        return true;
    }
    try {
        if (view.includes(0)) {
            return false;
        }
        // Only EOF must finish the final code point. A streaming decoder retains
        // an unfinished sequence, so each file needs its own decoder.
        new TextDecoder('utf-8', { fatal: true }).decode(view, { stream: view.length < size });
        return true;
    } catch {
        return false;
    }
}

async function isUtf8TextObservationUnderLimit(
    size: number,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    if (size > getAllTextMaxBytes()) {
        return false;
    }
    if (size === 0) {
        return true;
    }

    try {
        return isUtf8TextBufferUnderLimit(size, await readProbe());
    } catch {
        return false;
    }
}

function hasSearchableShebangBuffer(extension: string, size: number, view: Buffer): boolean {
    if (size < 2 || getLanguageAdapterByExtension(extension)) return false;
    if (view[0] !== 0x23 || view[1] !== 0x21) return false;
    if (!isUtf8TextBufferUnderLimit(size, view)) return false;
    const language = detectLanguageFromShebang(view.toString('utf8'));
    return language !== undefined && isLanguageCapabilitySupportedForLanguage(language, 'search');
}

// Scripts whose extension the language registry does not recognize are
// admitted by their shebang interpreter, as codebase-memory-mcp discovers them.
async function hasSearchableShebang(
    extension: string,
    size: number,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    if (size < 2 || getLanguageAdapterByExtension(extension)) return false;
    const view = await readProbe();
    return hasSearchableShebangBuffer(extension, size, view);
}

function shouldProbeGeneratedSingleLineWebAsset(relativePath: string, size: number): boolean {
    if (size < GENERATED_SINGLE_LINE_WEB_ASSET_MIN_BYTES) return false;
    const extension = path.extname(relativePath).toLowerCase();
    return GENERATED_SINGLE_LINE_WEB_EXTENSIONS.has(extension);
}

function isLikelyGeneratedSingleLineWebAssetBuffer(view: Buffer): boolean {
    if (view.length === 0) return false;
    return !view.includes(0x0a) && !view.includes(0x0d);
}

async function isLikelyGeneratedSingleLineWebAsset(
    relativePath: string,
    size: number,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    if (!shouldProbeGeneratedSingleLineWebAsset(relativePath, size)) return false;
    return isLikelyGeneratedSingleLineWebAssetBuffer(await readProbe());
}

function shouldProbeGeneratedSourceFile(relativePath: string, size: number): boolean {
    if (size < GENERATED_SOURCE_FILE_MIN_BYTES) return false;
    return GENERATED_SOURCE_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

// Only leading comment lines count, so a marker inside a string or ordinary
// code does not classify a hand-written source file as generated.
function isGeneratedSourceCommentLine(line: string): boolean {
    const trimmed = line.trimStart();
    if (!GENERATED_SOURCE_COMMENT_OPENER.test(trimmed)) return false;
    const lower = trimmed.toLowerCase();
    return lower.includes('@generated')
        || (lower.includes('do not edit') && /\bgenerated\b/.test(lower));
}

function isLikelyGeneratedSourceFileBuffer(view: Buffer): boolean {
    const head = view.subarray(0, GENERATED_SOURCE_MARKER_PROBE_BYTES).toString('latin1');
    return head.split(/\r\n|\n|\r/).some(isGeneratedSourceCommentLine);
}

async function isLikelyGeneratedSourceFile(
    relativePath: string,
    size: number,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    if (!shouldProbeGeneratedSourceFile(relativePath, size)) return false;
    return isLikelyGeneratedSourceFileBuffer(await readProbe());
}

/**
 * A Set is taken as already normalized (callers that scan many files build it
 * once); an array is normalized per call.
 */
export type SupportedExtensionsInput = readonly string[] | ReadonlySet<string>;

function toExtensionSet(supportedExtensions: SupportedExtensionsInput): ReadonlySet<string> {
    return supportedExtensions instanceof Set
        ? supportedExtensions
        : new Set(normalizeSupportedExtensions(supportedExtensions as readonly string[]));
}

export function isIndexableFileObservationByPolicySync(
    relativePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
    readProbe: () => Buffer,
): boolean {
    if (isSemanticAuxiliaryFilename(relativePath)) return false;
    if (size > MAX_INDEXED_SOURCE_FILE_BYTES) return false;
    if (
        shouldProbeGeneratedSingleLineWebAsset(relativePath, size)
        && isLikelyGeneratedSingleLineWebAssetBuffer(readProbe())
    ) {
        return false;
    }
    if (
        shouldProbeGeneratedSourceFile(relativePath, size)
        && isLikelyGeneratedSourceFileBuffer(readProbe())
    ) {
        return false;
    }

    const extensionSet = toExtensionSet(supportedExtensions);
    const extension = path.extname(relativePath).toLowerCase();

    if (extension && extensionSet.has(extension)) {
        // Content-disambiguated extensions (.cls, .m) are registered in the
        // language catalog, yet path alone cannot separate VB6 from Apex/UDL.
        if (getLanguageAdapterByExtension(extension) !== undefined && pathDeterminedLanguageId(relativePath) === undefined) {
            if (size === 0) {
                return isSearchableLanguageSource(relativePath, '');
            }
            try {
                return isSearchableLanguageSource(relativePath, readProbe().toString('utf8'));
            } catch {
                return false;
            }
        }
        return true;
    }
    if (isAllowedExactFilename(relativePath, extensionSet)) {
        return true;
    }
    if (size >= 2 && !getLanguageAdapterByExtension(extension) && hasSearchableShebangBuffer(extension, size, readProbe())) {
        return true;
    }
    if (!extensionSet.has(ALL_TEXT_INDEX_MARKER)) {
        return false;
    }

    if (size > getAllTextMaxBytes()) {
        return false;
    }
    if (size === 0) {
        return true;
    }
    try {
        return isUtf8TextBufferUnderLimit(size, readProbe());
    } catch {
        return false;
    }
}

export function isIndexableFileByPolicySync(
    relativePath: string,
    absolutePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
): boolean {
    let descriptor: number | undefined;
    try {
        return isIndexableFileObservationByPolicySync(
            relativePath,
            size,
            supportedExtensions,
            () => {
                descriptor ??= fsSync.openSync(absolutePath, 'r');
                const buffer = Buffer.alloc(Math.min(size, TEXT_PROBE_BYTES));
                const bytesRead = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0);
                return buffer.subarray(0, bytesRead);
            },
        );
    } finally {
        if (descriptor !== undefined) fsSync.closeSync(descriptor);
    }
}

export async function isIndexableFileObservationByPolicy(
    relativePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    // Auxiliary inputs belong to source observation, never searchable documents.
    if (isSemanticAuxiliaryFilename(relativePath)) return false;
    // Search admission is bounded independently of extension. Explicitly supported
    // generated/source files must not bypass the memory envelope merely because
    // their suffix is known.
    if (size > MAX_INDEXED_SOURCE_FILE_BYTES) return false;
    if (await isLikelyGeneratedSingleLineWebAsset(relativePath, size, readProbe)) return false;
    if (await isLikelyGeneratedSourceFile(relativePath, size, readProbe)) return false;

    const extensionSet = toExtensionSet(supportedExtensions);
    const extension = path.extname(relativePath).toLowerCase();

    if (extension && extensionSet.has(extension)) {
        if (getLanguageAdapterByExtension(extension) !== undefined && pathDeterminedLanguageId(relativePath) === undefined) {
            if (size === 0) {
                return isSearchableLanguageSource(relativePath, '');
            }
            try {
                return isSearchableLanguageSource(relativePath, (await readProbe()).toString('utf8'));
            } catch {
                return false;
            }
        }
        return true;
    }
    if (isAllowedExactFilename(relativePath, extensionSet)) {
        return true;
    }
    if (await hasSearchableShebang(extension, size, readProbe)) {
        return true;
    }
    if (!extensionSet.has(ALL_TEXT_INDEX_MARKER)) {
        return false;
    }

    return isUtf8TextObservationUnderLimit(size, readProbe);
}

export async function isIndexableFileByPolicy(
    relativePath: string,
    absolutePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
): Promise<boolean> {
    // Synchronous by design: scans probe most unrecognized files, and the
    // promise form of open, read and close costs about 15 times as much.
    let descriptor: number | undefined;
    try {
        return await isIndexableFileObservationByPolicy(
            relativePath,
            size,
            supportedExtensions,
            async () => {
                descriptor ??= fsSync.openSync(absolutePath, 'r');
                const buffer = Buffer.alloc(Math.min(size, TEXT_PROBE_BYTES));
                const bytesRead = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0);
                return buffer.subarray(0, bytesRead);
            },
        );
    } finally {
        if (descriptor !== undefined) fsSync.closeSync(descriptor);
    }
}

interface ProbeStatWitness {
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
}

/**
 * Indexability rejections from one full-index source scan, reused by the
 * final observation check of the same run. Most rejections need a content
 * probe, and after indexing those reads miss the page cache (about 19 s on
 * LibreOffice). A rejection is reused only for the same normalized extension
 * set and an unchanged stat witness, otherwise the caller probes again.
 */
export class IndexPolicyProbeRejections {
    private extensionsKey: string | undefined;
    private readonly rejected = new Map<string, ProbeStatWitness>();

    /** Returns false when the caller's extension set differs from the recorded scan's set. */
    bind(supportedExtensions: ReadonlySet<string>): boolean {
        const key = [...supportedExtensions].sort().join('\0');
        this.extensionsKey ??= key;
        return this.extensionsKey === key;
    }

    record(relativePath: string, stat: ProbeStatWitness): void {
        this.rejected.set(relativePath, {
            dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
        });
    }

    isRejected(relativePath: string, stat: ProbeStatWitness): boolean {
        const witness = this.rejected.get(relativePath);
        return witness !== undefined
            && witness.dev === stat.dev
            && witness.ino === stat.ino
            && witness.size === stat.size
            && witness.mtimeMs === stat.mtimeMs
            && witness.ctimeMs === stat.ctimeMs;
    }
}

import { DefaultSemanticLanguageRegistry } from '../semantic/descriptor';

let defaultRegistry: DefaultSemanticLanguageRegistry | null = null;
function getDefaultRegistry(): DefaultSemanticLanguageRegistry {
    if (!defaultRegistry) {
        defaultRegistry = new DefaultSemanticLanguageRegistry();
    }
    return defaultRegistry;
}

export function isSemanticAuxiliaryFilename(relativePath: string): boolean {
    return getDefaultRegistry().isAuxiliaryPath(relativePath);
}

export async function isObservableFileObservationByPolicy(
    relativePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
    readProbe: () => Promise<Buffer>,
): Promise<boolean> {
    if (isSemanticAuxiliaryFilename(relativePath)) {
        return true;
    }
    return isIndexableFileObservationByPolicy(relativePath, size, supportedExtensions, readProbe);
}

export async function isObservableFileByPolicy(
    relativePath: string,
    absolutePath: string,
    size: number,
    supportedExtensions: SupportedExtensionsInput,
): Promise<boolean> {
    if (isSemanticAuxiliaryFilename(relativePath)) {
        return true;
    }
    return isIndexableFileByPolicy(relativePath, absolutePath, size, supportedExtensions);
}

/** A path can prove rejection, but admission still needs the full observation. */
export function classifyFilePathByPolicy(
    relativePath: string,
    supportedExtensions: SupportedExtensionsInput,
): 'reject' | 'unsure' {
    // Auxiliary observation belongs to the synchronizer even when search rejects it.
    if (isSemanticAuxiliaryFilename(relativePath)) return 'unsure';
    const extension = path.extname(relativePath).toLowerCase();
    // hasSearchableShebang probes every suffix the registry does not recognize.
    if (!getLanguageAdapterByExtension(extension)) return 'unsure';
    const extensionSet = toExtensionSet(supportedExtensions);
    if (extensionSet.has(ALL_TEXT_INDEX_MARKER)
        || extensionSet.has(extension)
        || isAllowedExactFilename(relativePath, extensionSet)) {
        return 'unsure';
    }
    return 'reject';
}
