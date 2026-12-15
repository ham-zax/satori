import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { IndexFormatIncompatibleError } from '../generation/errors';
import { validateRepositoryRelativePath } from '../paths/repository-path';
import { compareContractStrings } from '../utils/compare-contract-strings';

export const PACKAGE_OWNERSHIP_SCHEMA_VERSION = 'package_ownership_v2';

export type PackageWorkspaceKind = 'pnpm' | 'package_json';

export interface PackageWorkspaceRecord {
    readonly kind: PackageWorkspaceKind;
    readonly root: '';
    readonly manifestPath: string;
    readonly patterns: readonly string[];
}

export interface CargoWorkspaceRecord {
    readonly kind: 'cargo';
    readonly root: string;
    readonly manifestPath: string;
    readonly patterns: readonly string[];
}

export interface PackageOwnershipPackage {
    readonly ecosystem: 'node' | 'rust';
    readonly root: string;
    readonly manifestPath: string;
    readonly name: string | null;
    readonly workspaceMember: boolean;
}

export interface PackageFileOwnership {
    readonly path: string;
    readonly packageRoot: string | null;
}

export interface PublicationPackageOwnership {
    readonly schemaVersion: typeof PACKAGE_OWNERSHIP_SCHEMA_VERSION;
    readonly canonicalRoot: string;
    readonly workspace: PackageWorkspaceRecord | null;
    readonly cargoWorkspaces: readonly CargoWorkspaceRecord[];
    readonly packages: readonly PackageOwnershipPackage[];
    readonly files: readonly PackageFileOwnership[];
    readonly controlFiles: readonly (readonly [string, string])[];
}

export interface DiscoveredPackageOwnership {
    readonly workspace: PackageWorkspaceRecord | null;
    readonly cargoWorkspaces: readonly CargoWorkspaceRecord[];
    readonly packages: readonly PackageOwnershipPackage[];
    readonly controlFiles: readonly (readonly [string, string])[];
}

function canonicalizeRoot(root: string): string {
    const absolute = path.resolve(root);
    try {
        return fs.realpathSync.native(absolute);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absolute;
        throw error;
    }
}

function normalizeRelativePath(candidate: string, allowRoot = false): string {
    const normalized = candidate
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, '');
    if (allowRoot && (normalized === '' || normalized === '.')) return '';
    return validateRepositoryRelativePath(normalized);
}

const MAXIMUM_PACKAGE_CONTROL_FILE_BYTES = 1_048_576;
const MAX_WORKSPACE_MANIFEST_MATCHES = 2_000;
const NODE_DISCOVERY_EXCLUDED_DIRS = new Set(['node_modules', '.git']);

function hashBytes(bytes: Buffer): string {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readBoundedRegularFileNoFollow(filePath: string, label: string, maxBytes: number): Buffer {
    const flags = fs.constants.O_RDONLY
        | (fs.constants.O_NOFOLLOW ?? 0)
        | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(filePath, flags);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            throw new Error(`Package control file '${label}' is not a regular file.`);
        }
        if (stat.size > maxBytes) {
            throw new Error(`Package control file '${label}' exceeds the ${maxBytes}-byte limit.`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        while (total <= maxBytes) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
            const count = fs.readSync(fd, chunk, 0, chunk.length, null);
            if (count === 0) break;
            total += count;
            if (total > maxBytes) {
                throw new Error(`Package control file '${label}' exceeds the ${maxBytes}-byte limit.`);
            }
            chunks.push(chunk.subarray(0, count));
        }
        return Buffer.concat(chunks, total);
    } finally {
        fs.closeSync(fd);
    }
}

function readControlFile(
    canonicalRoot: string,
    relativePath: string,
): { bytes: Buffer; hash: string } | null {
    const normalized = normalizeRelativePath(relativePath);
    const absolutePath = path.join(canonicalRoot, normalized);
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(absolutePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;

    const realPath = fs.realpathSync.native(absolutePath);
    if (realPath !== absolutePath) return null;

    const bytes = readBoundedRegularFileNoFollow(realPath, normalized, MAXIMUM_PACKAGE_CONTROL_FILE_BYTES);
    return { bytes, hash: hashBytes(bytes) };
}

function stripYamlComment(value: string): string {
    let singleQuoted = false;
    let doubleQuoted = false;
    for (let index = 0; index < value.length; index += 1) {
        const char = value[index];
        if (char === "'" && !doubleQuoted) {
            if (singleQuoted && value[index + 1] === "'") {
                index += 1;
                continue;
            }
            singleQuoted = !singleQuoted;
            continue;
        }
        if (char === '"' && !singleQuoted && value[index - 1] !== '\\') {
            doubleQuoted = !doubleQuoted;
            continue;
        }
        if (char === '#' && !singleQuoted && !doubleQuoted) {
            return value.slice(0, index).trimEnd();
        }
    }
    return value.trimEnd();
}

function parseYamlScalar(raw: string): string {
    const value = stripYamlComment(raw).trim();
    if (value.length === 0) {
        throw new Error('pnpm workspace package pattern must not be empty.');
    }
    if (value.startsWith('"')) {
        try {
            const parsed: unknown = JSON.parse(value);
            if (typeof parsed === 'string') return parsed;
        } catch {
            // Fall through to the unsupported syntax error below.
        }
        throw new Error('Unsupported pnpm workspace package scalar: ' + value);
    }
    if (value.startsWith("'")) {
        if (!value.endsWith("'") || value.length < 2) {
            throw new Error('Unsupported pnpm workspace package scalar: ' + value);
        }
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (/[:{}\[\],&|>@]/.test(value)) {
        throw new Error('Unsupported pnpm workspace package scalar: ' + value);
    }
    return value;
}

function parseInlineYamlList(raw: string): string[] {
    const value = stripYamlComment(raw).trim();
    if (!value.startsWith('[') || !value.endsWith(']')) {
        throw new Error('Unsupported pnpm workspace packages syntax.');
    }

    const body = value.slice(1, -1);
    const items: string[] = [];
    let start = 0;
    let singleQuoted = false;
    let doubleQuoted = false;

    for (let index = 0; index <= body.length; index += 1) {
        const char = body[index];
        if (index < body.length) {
            if (char === "'" && !doubleQuoted) {
                if (singleQuoted && body[index + 1] === "'") {
                    index += 1;
                    continue;
                }
                singleQuoted = !singleQuoted;
                continue;
            }
            if (char === '"' && !singleQuoted && body[index - 1] !== '\\') {
                doubleQuoted = !doubleQuoted;
                continue;
            }
        }
        if (index === body.length || (char === ',' && !singleQuoted && !doubleQuoted)) {
            const item = body.slice(start, index).trim();
            if (item.length > 0) items.push(parseYamlScalar(item));
            start = index + 1;
        }
    }

    if (singleQuoted || doubleQuoted) {
        throw new Error('Unsupported pnpm workspace packages syntax.');
    }
    return items;
}

function normalizeWorkspacePattern(raw: string): string {
    const normalizedRaw = raw.replace(/\\/g, '/');
    if (
        /[{}\[\]]/.test(normalizedRaw)
        || /[!@+?*]\(/.test(normalizedRaw)
    ) {
        throw new Error("Invalid workspace package pattern '" + raw + "'.");
    }

    const negated = normalizedRaw.startsWith('!');
    const body = (negated ? normalizedRaw.slice(1) : normalizedRaw)
        .replace(/^\.\//, '')
        .replace(/\/+$/, '');
    if (
        body.length === 0
        || body.startsWith('/')
        || /^[A-Za-z]:/.test(body)
        || body.split('/').some((segment) => segment === '..')
    ) {
        throw new Error("Invalid workspace package pattern '" + raw + "'.");
    }
    return negated ? '!' + body : body;
}

function parsePnpmWorkspacePatterns(source: string): string[] {
    const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const rawLine = stripYamlComment(lines[index]);
        if (rawLine.trim().length === 0) continue;

        const match = /^(\s*)packages\s*:\s*(.*)$/.exec(rawLine);
        if (!match) continue;
        if (match[1].length !== 0) {
            throw new Error('pnpm workspace packages must be declared at the document root.');
        }

        const inline = match[2].trim();
        if (inline.length > 0) {
            return parseInlineYamlList(inline).map(normalizeWorkspacePattern);
        }

        const patterns: string[] = [];
        for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
            const candidate = stripYamlComment(lines[cursor]);
            if (candidate.trim().length === 0) continue;

            const indentation = /^\s*/.exec(candidate)?.[0].length ?? 0;
            if (indentation === 0) break;

            const item = /^\s*-\s+(.+)$/.exec(candidate);
            if (!item) {
                throw new Error('Unsupported pnpm workspace packages syntax.');
            }
            patterns.push(normalizeWorkspacePattern(parseYamlScalar(item[1])));
        }
        return patterns;
    }
    return [];
}

function parsePackageJson(bytes: Buffer): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function packageName(manifest: Record<string, unknown> | null): string | null {
    return typeof manifest?.name === 'string' && manifest.name.trim().length > 0
        ? manifest.name.trim()
        : null;
}

function packageJsonWorkspacePatterns(
    manifest: Record<string, unknown> | null,
): string[] | null {
    if (!manifest || !Object.prototype.hasOwnProperty.call(manifest, 'workspaces')) {
        return null;
    }

    const raw = manifest.workspaces;
    let entries: unknown;
    if (Array.isArray(raw)) {
        entries = raw;
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        entries = (raw as Record<string, unknown>).packages;
    }

    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
        throw new Error('Unsupported package.json workspaces declaration.');
    }
    return entries.map((entry) => normalizeWorkspacePattern(String(entry)));
}

/**
 * Walk only directory prefixes admitted by the workspace pattern. Globstars
 * carry both their current and next positions, so a directory is visited once
 * even when several globstars can match its path.
 */
function* matchingManifestPaths(
    root: string,
    pattern: string,
    manifestName: string,
    excludedDirs: ReadonlySet<string>,
): Generator<string> {
    const segments = pattern.split('/').filter(segment => segment && segment !== '.');
    const addPositions = (positions: Set<number>, start: number): void => {
        let index = start;
        positions.add(index);
        while (segments[index] === '**') positions.add(++index);
    };
    function* visit(relativeDir: string, positions: ReadonlySet<number>): Generator<string> {
        const directory = path.join(root, relativeDir);
        if (positions.has(segments.length)) {
            const relativeManifest = path.posix.join(relativeDir, manifestName);
            if (fs.lstatSync(path.join(root, relativeManifest), { throwIfNoEntry: false })?.isFile()) {
                yield relativeManifest;
            }
            if (positions.size === 1) return;
        }

        const dir = fs.opendirSync(directory);
        try {
            for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
                if (!entry.isDirectory() || excludedDirs.has(entry.name)) continue;
                const next = new Set<number>();
                for (const position of positions) {
                    const segment = segments[position];
                    if (segment === '**') {
                        if (!entry.name.startsWith('.')) addPositions(next, position);
                    } else if (segment !== undefined && path.matchesGlob(entry.name, segment)) {
                        addPositions(next, position + 1);
                    }
                }
                if (next.size > 0) yield* visit(path.posix.join(relativeDir, entry.name), next);
            }
        } finally {
            dir.closeSync();
        }
    }

    const positions = new Set<number>();
    addPositions(positions, 0);
    if (fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) yield* visit('', positions);
}

function addDiscoveredManifest(manifests: Set<string>, candidate: string, manifestName: string): void {
    if (manifests.size >= MAX_WORKSPACE_MANIFEST_MATCHES && !manifests.has(candidate)) {
        throw new Error(`Workspace ${manifestName} discovery exceeds the ${MAX_WORKSPACE_MANIFEST_MATCHES.toLocaleString('en-US')} manifest limit.`);
    }
    manifests.add(candidate);
}

function discoverWorkspaceManifestPaths(
    canonicalRoot: string,
    patterns: readonly string[],
): string[] {
    const included = new Set<string>();
    const excluded = patterns.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1));
    for (const pattern of patterns.filter(pattern => !pattern.startsWith('!'))) {
        for (const candidate of matchingManifestPaths(canonicalRoot, pattern, 'package.json', NODE_DISCOVERY_EXCLUDED_DIRS)) {
            if (excluded.some(pattern => path.matchesGlob(candidate, `${pattern}/package.json`))) continue;
            addDiscoveredManifest(included, candidate, 'package.json');
        }
    }
    return [...included].sort(compareContractStrings);
}

function packageRootForManifest(manifestPath: string): string {
    const directory = path.posix.dirname(manifestPath);
    return directory === '.' ? '' : normalizeRelativePath(directory, true);
}

function packageForManifest(
    canonicalRoot: string,
    manifestPath: string,
    workspaceMember: boolean,
): { record: PackageOwnershipPackage; control: readonly [string, string] } | null {
    const read = readControlFile(canonicalRoot, manifestPath);
    if (!read) return null;
    return {
        record: {
            ecosystem: 'node',
            root: packageRootForManifest(manifestPath),
            manifestPath,
            name: packageName(parsePackageJson(read.bytes)),
            workspaceMember,
        },
        control: [manifestPath, read.hash] as const,
    };
}

function comparePackageRecords(
    left: PackageOwnershipPackage,
    right: PackageOwnershipPackage,
): number {
    return compareContractStrings(left.root, right.root)
        || compareContractStrings(left.manifestPath, right.manifestPath);
}

function discoverNodePackageOwnership(
    canonicalRootInput: string,
): Omit<DiscoveredPackageOwnership, 'cargoWorkspaces'> {
    const canonicalRoot = canonicalizeRoot(canonicalRootInput);
    const controls = new Map<string, string>();
    const packages: PackageOwnershipPackage[] = [];

    const rootManifestPath = 'package.json';
    const rootManifest = readControlFile(canonicalRoot, rootManifestPath);
    const parsedRootManifest = rootManifest ? parsePackageJson(rootManifest.bytes) : null;
    if (rootManifest) {
        controls.set(rootManifestPath, rootManifest.hash);
        packages.push({
            ecosystem: 'node',
            root: '',
            manifestPath: rootManifestPath,
            name: packageName(parsedRootManifest),
            workspaceMember: false,
        });
    }

    const pnpmWorkspacePath = 'pnpm-workspace.yaml';
    const pnpmWorkspace = readControlFile(canonicalRoot, pnpmWorkspacePath);
    if (pnpmWorkspace) {
        controls.set(pnpmWorkspacePath, pnpmWorkspace.hash);
        const patterns = parsePnpmWorkspacePatterns(pnpmWorkspace.bytes.toString('utf8'));
        for (const manifestPath of discoverWorkspaceManifestPaths(canonicalRoot, patterns)) {
            if (manifestPath === rootManifestPath) continue;
            const discovered = packageForManifest(canonicalRoot, manifestPath, true);
            if (!discovered) continue;
            packages.push(discovered.record);
            controls.set(discovered.control[0], discovered.control[1]);
        }
        return {
            workspace: {
                kind: 'pnpm',
                root: '',
                manifestPath: pnpmWorkspacePath,
                patterns: [...patterns],
            },
            packages: packages.sort(comparePackageRecords),
            controlFiles: [...controls.entries()]
                .sort(([left], [right]) => compareContractStrings(left, right)),
        };
    }

    if (!rootManifest) {
        return {
            workspace: null,
            packages: [],
            controlFiles: [],
        };
    }

    const workspacePatterns = packageJsonWorkspacePatterns(parsedRootManifest);
    if (workspacePatterns !== null) {
        for (const manifestPath of discoverWorkspaceManifestPaths(canonicalRoot, workspacePatterns)) {
            if (manifestPath === rootManifestPath) continue;
            const discovered = packageForManifest(canonicalRoot, manifestPath, true);
            if (!discovered) continue;
            packages.push(discovered.record);
            controls.set(discovered.control[0], discovered.control[1]);
        }
        return {
            workspace: {
                kind: 'package_json',
                root: '',
                manifestPath: rootManifestPath,
                patterns: [...workspacePatterns],
            },
            packages: packages.sort(comparePackageRecords),
            controlFiles: [...controls.entries()]
                .sort(([left], [right]) => compareContractStrings(left, right)),
        };
    }

    return {
        workspace: null,
        packages,
        controlFiles: [...controls.entries()]
            .sort(([left], [right]) => compareContractStrings(left, right)),
    };
}

function tomlField(source: string, section: string, field: string): string | undefined {
    let currentSection = '';
    let collecting = false;
    let value = '';
    for (const line of source.split(/\r?\n/)) {
        const stripped = stripYamlComment(line).trim();
        const heading = /^\[([^\]]+)\]$/.exec(stripped);
        if (heading) {
            currentSection = heading[1]!.trim();
            collecting = false;
            continue;
        }
        if (collecting) {
            value += stripped;
            if (stripped.includes(']')) return value;
            continue;
        }
        if (currentSection !== section) continue;
        const assignment = /^([A-Za-z_][A-Za-z_0-9-]*)\s*=\s*(.*)$/.exec(stripped);
        if (!assignment || assignment[1] !== field) continue;
        value = assignment[2]!;
        if (!value.startsWith('[') || value.includes(']')) return value;
        collecting = true;
    }
    return value || undefined;
}

function parseCargoString(raw: string, controlPath: string): string {
    const trimmed = raw.trim();
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
        return trimmed.slice(1, -1);
    }
    try {
        const value: unknown = JSON.parse(trimmed);
        if (typeof value === 'string') return value;
    } catch {
        // Unsupported TOML syntax is reported below rather than guessed.
    }
    throw new Error(`Unsupported Cargo manifest string in '${controlPath}'.`);
}

function parseCargoStringList(raw: string | undefined, controlPath: string): string[] {
    if (raw === undefined) return [];
    const value = raw.trim();
    if (!value.startsWith('[') || !value.endsWith(']')) {
        throw new Error(`Unsupported Cargo workspace members in '${controlPath}'.`);
    }
    const stringPattern = /"(?:\\.|[^"\\])*"|'[^']*'/g;
    const entries = value.slice(1, -1).match(stringPattern) ?? [];
    const residue = value.slice(1, -1).replace(stringPattern, '').replace(/,/g, '').trim();
    if (residue) throw new Error(`Unsupported Cargo workspace members in '${controlPath}'.`);
    return entries.map((entry) => normalizeWorkspacePattern(parseCargoString(entry, controlPath)));
}

const CARGO_DISCOVERY_EXCLUDED_DIRS = new Set(['node_modules', '.git', 'target']);

function discoverCargoOwnership(canonicalRoot: string): {
    cargoWorkspaces: CargoWorkspaceRecord[];
    packages: PackageOwnershipPackage[];
    controlFiles: Array<readonly [string, string]>;
} {
    const discoveredPaths = new Set<string>();
    for (const candidate of matchingManifestPaths(canonicalRoot, '**', 'Cargo.toml', CARGO_DISCOVERY_EXCLUDED_DIRS)) {
        addDiscoveredManifest(discoveredPaths, candidate, 'Cargo.toml');
    }
    const manifestPaths = [...discoveredPaths].sort(compareContractStrings);
    const manifests = new Map<string, { source: string; hash: string }>();
    for (const manifestPath of manifestPaths) {
        const read = readControlFile(canonicalRoot, manifestPath);
        if (read) manifests.set(manifestPath, { source: read.bytes.toString('utf8'), hash: read.hash });
    }
    const cargoWorkspaces: CargoWorkspaceRecord[] = [];
    const packages: PackageOwnershipPackage[] = [];
    const controls = new Map<string, string>();
    for (const [manifestPath, manifest] of manifests) {
        if (!/^\s*\[workspace\]\s*$/m.test(manifest.source)) continue;
        const root = packageRootForManifest(manifestPath);
        const patterns = parseCargoStringList(tomlField(manifest.source, 'workspace', 'members'), manifestPath);
        const excluded = parseCargoStringList(tomlField(manifest.source, 'workspace', 'exclude'), manifestPath);
        cargoWorkspaces.push({ kind: 'cargo', root, manifestPath, patterns });
        controls.set(manifestPath, manifest.hash);
        const members = new Set<string>();
        for (const candidate of manifests.keys()) {
            const relative = root === '' ? candidate : candidate.slice(root.length + 1);
            if (root !== '' && !candidate.startsWith(root + '/')) continue;
            if (patterns.some(pattern => path.matchesGlob(relative, `${pattern}/Cargo.toml`))
                && !excluded.some(pattern => path.matchesGlob(relative, `${pattern}/Cargo.toml`))) {
                members.add(candidate);
            }
        }
        if (tomlField(manifest.source, 'package', 'name') !== undefined) members.add(manifestPath);
        for (const memberPath of [...members].sort(compareContractStrings)) {
            const member = manifests.get(memberPath);
            if (!member) continue;
            const rawName = tomlField(member.source, 'package', 'name');
            if (!rawName) continue;
            packages.push({
                ecosystem: 'rust',
                root: packageRootForManifest(memberPath),
                manifestPath: memberPath,
                name: parseCargoString(rawName, memberPath),
                workspaceMember: memberPath !== manifestPath,
            });
            controls.set(memberPath, member.hash);
        }
    }
    for (const [manifestPath, manifest] of manifests) {
        if (controls.has(manifestPath)) continue;
        const rawName = tomlField(manifest.source, 'package', 'name');
        if (!rawName) continue;
        packages.push({
            ecosystem: 'rust',
            root: packageRootForManifest(manifestPath),
            manifestPath,
            name: parseCargoString(rawName, manifestPath),
            workspaceMember: false,
        });
        controls.set(manifestPath, manifest.hash);
    }
    return {
        cargoWorkspaces: cargoWorkspaces.sort((a, b) => compareContractStrings(a.root, b.root)),
        packages: packages.sort(comparePackageRecords),
        controlFiles: [...controls].sort(([a], [b]) => compareContractStrings(a, b)),
    };
}

/**
 * Node-ecosystem package ownership only: workspace record plus the sorted
 * control-file pairs the Node discovery owns. Publication source controls
 * contain no Cargo manifests, so freshness discovery uses this helper and
 * never walks the tree for Cargo.toml files; `discoverPackageOwnership`
 * remains the full publication authority (it still parses Cargo manifests).
 */
export function discoverNodePackageOwnershipControls(canonicalRootInput: string): {
    readonly workspace: PackageWorkspaceRecord | null;
    readonly controlFiles: readonly (readonly [string, string])[];
} {
    const canonicalRoot = canonicalizeRoot(canonicalRootInput);
    const node = discoverNodePackageOwnership(canonicalRoot);
    return { workspace: node.workspace, controlFiles: node.controlFiles };
}

export function discoverPackageOwnership(canonicalRootInput: string): DiscoveredPackageOwnership {
    const canonicalRoot = canonicalizeRoot(canonicalRootInput);
    const node = discoverNodePackageOwnership(canonicalRoot);
    const cargo = discoverCargoOwnership(canonicalRoot);
    // The published file owner is keyed by package root. Keep the established
    // Node owner where both ecosystems declare a package at the same root.
    const nodeRoots = new Set(node.packages.map((pkg) => pkg.root));
    const cargoPackages = cargo.packages.filter((pkg) => !nodeRoots.has(pkg.root));
    const cargoControlPaths = new Set([
        ...cargo.cargoWorkspaces.map((workspace) => workspace.manifestPath),
        ...cargoPackages.map((pkg) => pkg.manifestPath),
    ]);
    const packages = [...node.packages, ...cargoPackages].sort(comparePackageRecords);
    return {
        workspace: node.workspace,
        cargoWorkspaces: cargo.cargoWorkspaces,
        packages,
        controlFiles: [...new Map([
            ...node.controlFiles,
            ...cargo.controlFiles.filter(([controlPath]) => cargoControlPaths.has(controlPath)),
        ])]
            .sort(([a], [b]) => compareContractStrings(a, b)),
    };
}

function nearestPackageRoot(
    packages: readonly PackageOwnershipPackage[],
    filePath: string,
): string | null {
    let best: string | null = null;
    for (const candidate of packages) {
        if (
            candidate.root === ''
            || filePath === candidate.root
            || filePath.startsWith(candidate.root + '/')
        ) {
            if (best === null || candidate.root.length > best.length) {
                best = candidate.root;
            }
        }
    }
    return best;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
    value: Record<string, unknown>,
    keys: readonly string[],
): boolean {
    const actual = Object.keys(value).sort(compareContractStrings);
    const expected = [...keys].sort(compareContractStrings);
    return actual.length === expected.length
        && actual.every((key, index) => key === expected[index]);
}

function validatePackageRoot(value: unknown): string | null {
    if (value === '') return '';
    if (typeof value !== 'string') return null;
    try {
        return normalizeRelativePath(value, true);
    } catch {
        return null;
    }
}

export function parsePublicationPackageOwnership(
    data: string,
    expectedCanonicalRoot: string,
): PublicationPackageOwnership {
    const parsed: unknown = JSON.parse(data);
    if (isRecord(parsed) && parsed.schemaVersion !== PACKAGE_OWNERSHIP_SCHEMA_VERSION) {
        throw new IndexFormatIncompatibleError('Unsupported Publication package ownership schema version');
    }
    if (
        !isRecord(parsed)
        || !hasExactKeys(parsed, ['schemaVersion', 'canonicalRoot', 'workspace', 'cargoWorkspaces', 'packages', 'files', 'controlFiles'])
        || parsed.canonicalRoot !== expectedCanonicalRoot
        || !Array.isArray(parsed.packages)
        || !Array.isArray(parsed.files)
        || !Array.isArray(parsed.controlFiles)
        || !Array.isArray(parsed.cargoWorkspaces)
    ) {
        throw new Error('Invalid or unsupported Publication package ownership snapshot.');
    }

    const cargoWorkspaces: CargoWorkspaceRecord[] = [];
    const seenCargoRoots = new Set<string>();
    for (const entry of parsed.cargoWorkspaces) {
        if (!isRecord(entry)
            || !hasExactKeys(entry, ['kind', 'root', 'manifestPath', 'patterns'])
            || entry.kind !== 'cargo'
            || typeof entry.manifestPath !== 'string'
            || !Array.isArray(entry.patterns)
            || entry.patterns.some((pattern) => typeof pattern !== 'string')) {
            throw new Error('Invalid Publication Cargo workspace record.');
        }
        const root = validatePackageRoot(entry.root);
        if (root === null || seenCargoRoots.has(root)) {
            throw new Error('Invalid or duplicate Publication Cargo workspace root.');
        }
        const manifestPath = normalizeRelativePath(entry.manifestPath);
        if (manifestPath !== (root ? root + '/Cargo.toml' : 'Cargo.toml')) {
            throw new Error('Publication Cargo workspace manifest path does not match its root.');
        }
        seenCargoRoots.add(root);
        cargoWorkspaces.push({
            kind: 'cargo', root, manifestPath,
            patterns: entry.patterns.map((pattern) => normalizeWorkspacePattern(String(pattern))),
        });
    }
    cargoWorkspaces.sort((a, b) => compareContractStrings(a.root, b.root));

    let workspace: PackageWorkspaceRecord | null = null;
    if (parsed.workspace !== null) {
        if (
            !isRecord(parsed.workspace)
            || !hasExactKeys(parsed.workspace, ['kind', 'root', 'manifestPath', 'patterns'])
            || (parsed.workspace.kind !== 'pnpm' && parsed.workspace.kind !== 'package_json')
            || parsed.workspace.root !== ''
            || typeof parsed.workspace.manifestPath !== 'string'
            || !Array.isArray(parsed.workspace.patterns)
            || parsed.workspace.patterns.some((entry) => typeof entry !== 'string')
        ) {
            throw new Error('Invalid Publication package workspace record.');
        }
        const workspaceKind = parsed.workspace.kind;
        const workspaceManifestPath = normalizeRelativePath(parsed.workspace.manifestPath);
        const expectedWorkspaceManifestPath = workspaceKind === 'pnpm'
            ? 'pnpm-workspace.yaml'
            : 'package.json';
        if (workspaceManifestPath !== expectedWorkspaceManifestPath) {
            throw new Error('Publication package workspace manifest path does not match its workspace kind.');
        }
        workspace = {
            kind: workspaceKind,
            root: '',
            manifestPath: workspaceManifestPath,
            patterns: parsed.workspace.patterns.map((entry) => normalizeWorkspacePattern(String(entry))),
        };
    }

    const packageRoots = new Set<string>();
    const packages: PackageOwnershipPackage[] = parsed.packages.map((entry) => {
        if (
            !isRecord(entry)
            || !hasExactKeys(entry, ['ecosystem', 'root', 'manifestPath', 'name', 'workspaceMember'])
            || (entry.ecosystem !== 'node' && entry.ecosystem !== 'rust')
            || typeof entry.manifestPath !== 'string'
            || (entry.name !== null && typeof entry.name !== 'string')
            || typeof entry.workspaceMember !== 'boolean'
        ) {
            throw new Error('Invalid Publication package record.');
        }

        const root = validatePackageRoot(entry.root);
        if (root === null || packageRoots.has(root)) {
            throw new Error('Invalid or duplicate Publication package root.');
        }
        packageRoots.add(root);

        const manifestPath = normalizeRelativePath(entry.manifestPath);
        const manifestName = entry.ecosystem === 'rust' ? 'Cargo.toml' : 'package.json';
        const expectedManifestPath = root === '' ? manifestName : root + '/' + manifestName;
        if (manifestPath !== expectedManifestPath) {
            throw new Error('Publication package manifest path does not match its package root.');
        }

        const name = entry.name === null ? null : entry.name.trim();
        if (name !== null && (name.length === 0 || name !== entry.name)) {
            throw new Error('Invalid Publication package identity.');
        }
        if (root === '' && entry.workspaceMember) {
            throw new Error('Publication workspace root package cannot be marked as a workspace member.');
        }
        if (entry.ecosystem === 'node' && root !== '' && (!workspace || !entry.workspaceMember)) {
            throw new Error('Publication child package must be a workspace member.');
        }
        if (entry.ecosystem === 'rust') {
            const owningWorkspace = cargoWorkspaces.find((candidate) => (
                candidate.root === '' || root === candidate.root || root.startsWith(candidate.root + '/')
            ));
            if (entry.workspaceMember && (!owningWorkspace || root === owningWorkspace.root)) {
                throw new Error('Publication Rust package workspace membership is invalid.');
            }
        }

        return {
            ecosystem: entry.ecosystem as 'node' | 'rust',
            root,
            manifestPath,
            name,
            workspaceMember: entry.workspaceMember,
        };
    }).sort(comparePackageRecords);

    if (
        workspace?.kind === 'package_json'
        && !packages.some((entry) => entry.root === '')
    ) {
        throw new Error('package.json workspace Publication is missing its root package.');
    }

    const seenFiles = new Set<string>();
    const files: PackageFileOwnership[] = parsed.files.map((entry) => {
        if (
            !isRecord(entry)
            || !hasExactKeys(entry, ['path', 'packageRoot'])
            || typeof entry.path !== 'string'
            || (entry.packageRoot !== null && typeof entry.packageRoot !== 'string')
        ) {
            throw new Error('Invalid Publication file package ownership record.');
        }

        const filePath = normalizeRelativePath(entry.path);
        if (seenFiles.has(filePath)) {
            throw new Error('Duplicate Publication file package ownership path.');
        }
        seenFiles.add(filePath);

        const packageRoot = entry.packageRoot === null
            ? null
            : validatePackageRoot(entry.packageRoot);
        if (packageRoot === null && entry.packageRoot !== null) {
            throw new Error('Invalid Publication file package owner root.');
        }
        if (packageRoot !== null && !packageRoots.has(packageRoot)) {
            throw new Error('Publication file package owner does not name a persisted package root.');
        }
        if (packageRoot !== nearestPackageRoot(packages, filePath)) {
            throw new Error('Publication file package owner is not the nearest enclosing package root.');
        }

        return { path: filePath, packageRoot };
    }).sort((left, right) => compareContractStrings(left.path, right.path));

    const seenControls = new Set<string>();
    const controlFiles: Array<readonly [string, string]> = parsed.controlFiles.map((entry) => {
        if (
            !Array.isArray(entry)
            || entry.length !== 2
            || typeof entry[0] !== 'string'
            || typeof entry[1] !== 'string'
            || !/^[a-f0-9]{64}$/.test(entry[1])
        ) {
            throw new Error('Invalid Publication package ownership control file.');
        }

        const controlPath = normalizeRelativePath(entry[0]);
        if (seenControls.has(controlPath)) {
            throw new Error('Duplicate Publication package ownership control path.');
        }
        seenControls.add(controlPath);
        return [controlPath, entry[1]] as const;
    }).sort(([left], [right]) => compareContractStrings(left, right));

    const expectedControlPaths = new Set<string>();
    if (workspace) expectedControlPaths.add(workspace.manifestPath);
    for (const cargoWorkspace of cargoWorkspaces) expectedControlPaths.add(cargoWorkspace.manifestPath);
    for (const pkg of packages) expectedControlPaths.add(pkg.manifestPath);
    if (
        seenControls.size !== expectedControlPaths.size
        || [...expectedControlPaths].some((controlPath) => !seenControls.has(controlPath))
    ) {
        throw new Error('Publication package ownership control set does not match its package/workspace manifests.');
    }

    return {
        schemaVersion: PACKAGE_OWNERSHIP_SCHEMA_VERSION,
        canonicalRoot: expectedCanonicalRoot,
        workspace,
        cargoWorkspaces,
        packages,
        files,
        controlFiles,
    };
}

export function buildPublicationPackageOwnership(
    canonicalRootInput: string,
    indexedFiles: readonly string[],
    observedFileHashes: ReadonlyMap<string, string>,
): PublicationPackageOwnership {
    const canonicalRoot = canonicalizeRoot(canonicalRootInput);
    const discovered = discoverPackageOwnership(canonicalRoot);

    const cargoWorkspaces = discovered.cargoWorkspaces.filter((workspace) => (
        observedFileHashes.has(workspace.manifestPath)
    ));
    const packages = discovered.packages.flatMap((pkg): PackageOwnershipPackage[] => {
        if (pkg.ecosystem === 'node') return [pkg];
        if (!observedFileHashes.has(pkg.manifestPath)) return [];
        const memberWorkspaceObserved = cargoWorkspaces.some((workspace) => (
            workspace.root === '' || pkg.root.startsWith(workspace.root + '/')
        ));
        return [{ ...pkg, workspaceMember: pkg.workspaceMember && memberWorkspaceObserved }];
    });
    const requiredControls = new Set([
        ...discovered.controlFiles
            .filter(([controlPath]) => path.posix.basename(controlPath) !== 'Cargo.toml')
            .map(([controlPath]) => controlPath),
        ...cargoWorkspaces.map((workspace) => workspace.manifestPath),
        ...packages.map((pkg) => pkg.manifestPath),
    ]);
    const controlFiles = discovered.controlFiles.filter(([controlPath]) => requiredControls.has(controlPath));
    for (const [controlPath, observedHash] of controlFiles) {
        if (observedFileHashes.get(controlPath) !== observedHash) {
            throw new Error(
                "Package ownership control '" + controlPath
                + "' does not match the prepared Publication source observation.",
            );
        }
    }

    const files = [...new Set(indexedFiles.map((candidate) => normalizeRelativePath(candidate)))]
        .sort(compareContractStrings)
        .map((filePath) => ({
            path: filePath,
            packageRoot: nearestPackageRoot(packages, filePath),
        }));

    const snapshot: PublicationPackageOwnership = {
        schemaVersion: PACKAGE_OWNERSHIP_SCHEMA_VERSION,
        canonicalRoot,
        workspace: discovered.workspace,
        cargoWorkspaces,
        packages,
        files,
        controlFiles,
    };
    return parsePublicationPackageOwnership(JSON.stringify(snapshot), canonicalRoot);
}

const ownedPathsByCheckpoint = new WeakMap<
    PublicationPackageOwnership,
    WeakMap<readonly (readonly [string, string])[], ReadonlySet<string> | null>
>();

/**
 * Returns the owned file paths when ownership agrees with the source
 * checkpoint's hashes, or null. Admission asks this on every search; the
 * stores hand out frozen parsed values, so the verdict is memoized per pair.
 */
export function ownedPathsAgreeingWithCheckpoint(
    ownership: PublicationPackageOwnership,
    checkpointFileHashes: readonly (readonly [string, string])[],
): ReadonlySet<string> | null {
    let byCheckpoint = ownedPathsByCheckpoint.get(ownership);
    if (!byCheckpoint) {
        byCheckpoint = new WeakMap();
        ownedPathsByCheckpoint.set(ownership, byCheckpoint);
    }
    if (byCheckpoint.has(checkpointFileHashes)) return byCheckpoint.get(checkpointFileHashes) ?? null;
    const verdict = computeOwnedPathsAgreeingWithCheckpoint(ownership, checkpointFileHashes);
    byCheckpoint.set(checkpointFileHashes, verdict);
    return verdict;
}

function computeOwnedPathsAgreeingWithCheckpoint(
    ownership: PublicationPackageOwnership,
    checkpointFileHashes: readonly (readonly [string, string])[],
): ReadonlySet<string> | null {
    const sourceHashes = new Map(checkpointFileHashes);
    const controlPaths = new Set<string>();
    for (const [controlPath, expectedHash] of ownership.controlFiles) {
        if (sourceHashes.get(controlPath) !== expectedHash) return null;
        controlPaths.add(controlPath);
    }

    if (
        ownership.workspace?.kind === 'pnpm'
        && sourceHashes.has('package.json')
        && !ownership.packages.some((pkg) => pkg.root === '')
    ) {
        return null;
    }

    const ownershipPaths = new Set(ownership.files.map((file) => file.path));
    for (const filePath of ownershipPaths) {
        if (!sourceHashes.has(filePath) || controlPaths.has(filePath)) return null;
    }
    return ownershipPaths;
}

const manifestAgreement = new WeakMap<readonly { path: string }[], WeakMap<ReadonlySet<string>, boolean>>();

/** True when the navigation manifest lists exactly the owned paths; memoized like the checkpoint verdict. */
export function manifestFilesMatchOwnedPaths(
    manifestFiles: readonly { path: string }[],
    ownedPaths: ReadonlySet<string>,
): boolean {
    let byPaths = manifestAgreement.get(manifestFiles);
    if (!byPaths) {
        byPaths = new WeakMap();
        manifestAgreement.set(manifestFiles, byPaths);
    }
    let verdict = byPaths.get(ownedPaths);
    if (verdict === undefined) {
        verdict = manifestFiles.length === ownedPaths.size
            && manifestFiles.every((file) => ownedPaths.has(file.path));
        byPaths.set(ownedPaths, verdict);
    }
    return verdict;
}
