import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import { CliError } from "./errors.js";
import { updateCodexConfig } from "./codex-config.js";
import { isManagedCommandParts } from "./managed-runtime-paths.js";
import {
    MANAGED_NAVIGATION_HOOK_ARG,
    MANAGED_SESSION_HOOK_FILE,
    MANAGED_SESSION_HOOK_MARKER,
    buildSessionHookShimScript,
} from "./managed-launcher-script.mjs";
import type { InstallProfile } from "./args.js";
import type {
    ClientTarget,
    CompanionTarget,
    InstallCommandInput,
    ManagedRuntimeCommand,
} from "./install-contracts.js";
import {
    LAUNCHER_OWNED_RUNTIME_ENV_VARS,
    SATORI_RUNTIME_ENV_VARS,
    SATORI_CLIENT_TOOL_ENV_VARS,
} from "./install-contracts.js";

export interface CompanionMutation {
    companion: CompanionTarget;
    changed: boolean;
    assertUnchanged?: () => void;
    apply: () => void;
    retainsNavigationShim?: boolean;
}
export interface PreparedMutation {
    target: ClientTarget;
    configMutation: FileMutation;
    configChanged: boolean;
    companionMutations: readonly CompanionMutation[];
}
export interface FileMutation {
    changed: boolean;
    assertUnchanged?: () => void;
    apply: () => void;
}
export function ensureParentDir(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function ensureDir(dirPath: string): void {
    fs.mkdirSync(dirPath, { recursive: true });
}

export function readTextIfExists(filePath: string): string | null {
    if (!fs.existsSync(filePath)) {
        return null;
    }
    return fs.readFileSync(filePath, "utf8");
}

export function assertFileContentUnchanged(filePath: string, expected: string | null): void {
    if (readTextIfExists(filePath) === expected) {
        return;
    }
    throw new CliError(
        "E_INSTALL_PLAN_STALE",
        `Refusing to overwrite '${filePath}' because it changed after the installation plan was created. Rerun the same command against the current file.`,
        1,
    );
}

export function guardFileMutation(filePath: string, expected: string | null, mutation: FileMutation): FileMutation {
    assertFileContentUnchanged(filePath, expected);
    return {
        ...mutation,
        assertUnchanged: () => assertFileContentUnchanged(filePath, expected),
    };
}

export function normalizeTrailingNewline(value: string): string {
    return value.endsWith("\n") ? value : `${value}\n`;
}

export function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function toTomlString(value: string): string {
    return JSON.stringify(value);
}

export function buildSatoriProjectConfig(profile: InstallProfile): string {
    return [
        "# Satori project config",
        "[index]",
        `profile = ${toTomlString(profile)}`,
        "",
    ].join("\n");
}

export function updateSatoriProjectConfig(current: string, profile: InstallProfile): string {
    if (current.trim().length === 0) {
        return buildSatoriProjectConfig(profile);
    }

    const lines = current.replace(/\r\n/g, "\n").split("\n");
    let indexTableLine = -1;
    let nextTableLine = lines.length;

    for (let i = 0; i < lines.length; i += 1) {
        const tableMatch = lines[i]?.match(/^\s*\[([A-Za-z0-9_.-]+)\]\s*(?:#.*)?$/);
        if (!tableMatch) {
            continue;
        }
        if (tableMatch[1] === "index") {
            indexTableLine = i;
            nextTableLine = lines.length;
            continue;
        }
        if (indexTableLine !== -1 && nextTableLine === lines.length) {
            nextTableLine = i;
        }
    }

    if (indexTableLine === -1) {
        return `${normalizeTrailingNewline(current)}\n[index]\nprofile = ${toTomlString(profile)}\n`;
    }

    for (let i = indexTableLine + 1; i < nextTableLine; i += 1) {
        if (/^\s*profile\s*=/.test(lines[i] || "")) {
            lines[i] = `profile = ${toTomlString(profile)}`;
            return normalizeTrailingNewline(lines.join("\n"));
        }
    }

    lines.splice(indexTableLine + 1, 0, `profile = ${toTomlString(profile)}`);
    return normalizeTrailingNewline(lines.join("\n"));
}

function assertNotSymlinkAndRegularIfPresent(filePath: string, label: string): void {
    const stat = lstatIfExists(filePath);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
        throw new CliError(
            "E_USAGE",
            `Refusing to write ${filePath}: ${label} must not be a symbolic link.`,
            2,
        );
    }
    if (!stat.isFile()) {
        throw new CliError(
            "E_USAGE",
            `Refusing to write ${filePath}: ${label} must be a regular file.`,
            2,
        );
    }
}

function writeTextFileAtomicNoFollow(filePath: string, content: string, label: string, mode?: number): void {
    assertNotSymlinkAndRegularIfPresent(filePath, label);
    ensureParentDir(filePath);
    if (mode === undefined) {
        try {
            mode = fs.lstatSync(filePath).mode & 0o7777;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tempPath, "wx", mode);
    try {
        try {
            fs.writeFileSync(fd, content, "utf8");
            if (mode !== undefined) fs.fchmodSync(fd, mode);
        } finally {
            fs.closeSync(fd);
        }
        assertNotSymlinkAndRegularIfPresent(filePath, label);
        fs.renameSync(tempPath, filePath);
    } finally {
        fs.rmSync(tempPath, { force: true });
    }
}

export function prepareProjectProfileInstall(repoDir: string, profile: InstallProfile | undefined): FileMutation & { filePath?: string } {
    if (!profile) {
        return { changed: false, apply: () => {} };
    }
    const filePath = path.join(repoDir, "satori.toml");
    assertNotSymlinkAndRegularIfPresent(filePath, "satori.toml");
    const currentFile = readTextIfExists(filePath);
    const current = currentFile ?? "";
    const next = updateSatoriProjectConfig(current, profile);
    return {
        filePath,
        changed: next !== current,
        assertUnchanged: () => {
            assertNotSymlinkAndRegularIfPresent(filePath, "satori.toml");
            assertFileContentUnchanged(filePath, currentFile);
        },
        apply: () => {
            assertNotSymlinkAndRegularIfPresent(filePath, "satori.toml");
            if (next === current) {
                return;
            }
            writeTextFileAtomicNoFollow(filePath, next, "satori.toml");
        },
    };
}

export function runtimeEnvMap(valueForName: (name: string) => string): Record<string, string> {
    return Object.fromEntries(SATORI_RUNTIME_ENV_VARS.map((name) => [name, valueForName(name)]));
}

export function objectValue(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }
    return value as Record<string, unknown>;
}

export function mergeRuntimeEnv(existing: unknown, defaults: Record<string, string>): Record<string, unknown> {
    return {
        ...defaults,
        ...(objectValue(existing) ?? {}),
    };
}

/** Bash-style `${VAR:-}` expands unset vars to empty string and can override host env. */
export function isEmptyDefaultingShellExpansion(value: string): boolean {
    return /^\$\{[A-Z0-9_]+:-\}$/.test(value.trim());
}

/**
 * Keep only non-empty managed env entries. Prefer omitting keys over writing
 * empty-defaulting placeholders that inject "" into the MCP process.
 */
export function buildPreservedManagedEnv(existing: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    const existingEnv = objectValue(existing);
    if (!existingEnv) {
        return out;
    }
    for (const name of [...SATORI_RUNTIME_ENV_VARS, ...SATORI_CLIENT_TOOL_ENV_VARS]) {
        const raw = existingEnv[name];
        if (typeof raw !== "string") {
            continue;
        }
        if (raw.trim().length === 0 || isEmptyDefaultingShellExpansion(raw)) {
            continue;
        }
        out[name] = raw;
    }
    return out;
}

// Matches the Linux kernel's symlink-follow limit.
const MAX_SYMLINK_HOPS = 40;

// Client configs are often symlinks into a dotfiles repository. Rename the
// temp file over the link target so the link and its target stay intact.
function resolveSymlinkWriteTarget(filePath: string): string {
    try {
        return fs.realpathSync(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Dangling link: follow every hop and create the file the last link names,
    // so no intermediate link is replaced by the rename.
    let current = filePath;
    for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops += 1) {
        try {
            if (!fs.lstatSync(current).isSymbolicLink()) return current;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return current;
            throw error;
        }
        current = path.resolve(path.dirname(current), fs.readlinkSync(current));
    }
    throw Object.assign(new Error(`Too many symbolic links resolving '${filePath}'.`), { code: "ELOOP" });
}

export function writeTextFileAtomic(requestedPath: string, content: string, mode?: number): void {
    const filePath = resolveSymlinkWriteTarget(requestedPath);
    ensureParentDir(filePath);
    if (mode === undefined) {
        try {
            mode = fs.statSync(filePath).mode & 0o7777;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tempPath, "wx", mode);
    try {
        try {
            fs.writeFileSync(fd, content, "utf8");
            if (mode !== undefined) fs.fchmodSync(fd, mode);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tempPath, filePath);
    } finally {
        fs.rmSync(tempPath, { force: true });
    }
}

export function prepareCodexInstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    return prepareCodexMutation(filePath, runtimeCommand, "install");
}

export function prepareCodexUninstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    return prepareCodexMutation(filePath, runtimeCommand, "uninstall");
}

function prepareCodexMutation(filePath: string, runtimeCommand: ManagedRuntimeCommand, operation: "install" | "uninstall"): FileMutation {
    const current = readTextIfExists(filePath) ?? "";
    const next = updateCodexConfig(current, filePath, runtimeCommand, operation);
    return {
        changed: next !== current,
        apply: () => {
            if (next !== current) writeTextFileAtomic(filePath, next);
        },
    };
}

export function parseJsonObject(filePath: string): Record<string, unknown> {
    const current = readTextIfExists(filePath);
    if (!current || current.trim().length === 0) {
        return {};
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(current);
    } catch (error) {
        throw new CliError("E_USAGE", `Failed to parse JSON config at ${filePath}: ${(error as Error).message}`, 2);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError("E_USAGE", `Expected top-level JSON object in ${filePath}.`, 2);
    }
    return parsed as Record<string, unknown>;
}

export function buildClaudeServerConfig(runtimeCommand: ManagedRuntimeCommand, existing?: Record<string, unknown>): Record<string, unknown> {
    // Always return an env object so reinstall replaces legacy empty-defaulting maps.
    // Empty object means "omit env" (host process env supplies credentials).
    return {
        type: "stdio",
        command: runtimeCommand.command,
        args: runtimeCommand.args,
        env: buildPreservedManagedEnv(existing?.env),
    };
}

export function isManagedClaudeEntry(value: unknown, expectedLauncher: string): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    return isManagedCommandParts(entry.command, entry.args, expectedLauncher);
}

/** Antigravity (agy) reads the same `mcpServers` map; entries carry `disabled` instead of `type`. */
export function buildAgyServerConfig(runtimeCommand: ManagedRuntimeCommand, existing?: Record<string, unknown>): Record<string, unknown> {
    return {
        command: runtimeCommand.command,
        args: runtimeCommand.args,
        env: buildPreservedManagedEnv(existing?.env),
        disabled: false,
    };
}

export function prepareClaudeInstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    return prepareMcpServersJsonInstall(filePath, runtimeCommand, buildClaudeServerConfig);
}

export function prepareAgyInstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    return prepareMcpServersJsonInstall(filePath, runtimeCommand, buildAgyServerConfig);
}

export function prepareVsCodeInstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    const raw = readTextIfExists(filePath);
    const current = raw && raw.trim().length > 0 ? raw : "{}\n";
    const currentObject = parseJsoncObject(filePath, current);
    const serversValue = currentObject.servers;
    if (serversValue !== undefined && (!serversValue || typeof serversValue !== "object" || Array.isArray(serversValue))) {
        throw new CliError("E_USAGE", `Expected servers to be an object in ${filePath}.`, 2);
    }
    const existingEntry = (serversValue as Record<string, unknown> | undefined)?.satori;
    if (existingEntry !== undefined && !isManagedClaudeEntry(existingEntry, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to overwrite unmanaged Satori config in ${filePath}. Remove servers.satori manually or align it to the managed Satori form first.`,
            2,
        );
    }
    const existingSatori = objectValue(existingEntry);
    const desiredServer: Record<string, unknown> = {
        ...existingSatori,
        ...buildClaudeServerConfig(runtimeCommand, existingSatori),
    };
    delete desiredServer.timeout;
    const desiredEnv = desiredServer.env;
    if (desiredEnv && typeof desiredEnv === "object" && !Array.isArray(desiredEnv) && Object.keys(desiredEnv).length === 0) {
        delete desiredServer.env;
    }
    return mutateJsonc(filePath, current, ["servers", "satori"], desiredServer);
}

function prepareMcpServersJsonInstall(
    filePath: string,
    runtimeCommand: ManagedRuntimeCommand,
    buildServer: (runtimeCommand: ManagedRuntimeCommand, existing?: Record<string, unknown>) => Record<string, unknown>,
    containerKey: "mcpServers" | "servers" = "mcpServers",
): FileMutation {
    const currentObject = parseJsonObject(filePath);
    const currentSerialized = JSON.stringify(currentObject);
    const existingSatori = objectValue((currentObject[containerKey] as Record<string, unknown> | undefined)?.satori);
    const desiredServer = buildServer(runtimeCommand, existingSatori);

    const mcpServersValue = currentObject[containerKey];
    let mcpServers: Record<string, unknown>;
    if (mcpServersValue === undefined) {
        mcpServers = {};
    } else if (mcpServersValue && typeof mcpServersValue === "object" && !Array.isArray(mcpServersValue)) {
        mcpServers = { ...(mcpServersValue as Record<string, unknown>) };
    } else {
        throw new CliError("E_USAGE", `Expected ${containerKey} to be an object in ${filePath}.`, 2);
    }

    if (mcpServers.satori !== undefined && !isManagedClaudeEntry(mcpServers.satori, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to overwrite unmanaged Satori config in ${filePath}. Remove ${containerKey}.satori manually or align it to the managed Satori form first.`,
            2
        );
    }

    mcpServers.satori = {
        ...existingSatori,
        ...desiredServer,
    };
    delete (mcpServers.satori as Record<string, unknown>).timeout;
    // Drop empty env map so clients inherit host process env instead of overriding with {}.
    const desiredEnv = (mcpServers.satori as Record<string, unknown>).env;
    if (desiredEnv && typeof desiredEnv === "object" && !Array.isArray(desiredEnv) && Object.keys(desiredEnv).length === 0) {
        delete (mcpServers.satori as Record<string, unknown>).env;
    }
    currentObject[containerKey] = mcpServers;

    const next = `${JSON.stringify(currentObject, null, 2)}\n`;
    return {
        changed: JSON.stringify(currentObject) !== currentSerialized,
        apply: () => {
            if (JSON.stringify(currentObject) === currentSerialized) {
                return;
            }
            ensureParentDir(filePath);
            writeTextFileAtomic(filePath, next);
        },
    };
}

export function prepareVsCodeUninstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    const current = readTextIfExists(filePath);
    if (!current || current.trim().length === 0) {
        return { changed: false, apply: () => {} };
    }
    const currentObject = parseJsoncObject(filePath, current);
    const serversValue = currentObject.servers;
    if (!serversValue || typeof serversValue !== "object" || Array.isArray(serversValue)) {
        return { changed: false, apply: () => {} };
    }
    const servers = serversValue as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(servers, "satori")) {
        return { changed: false, apply: () => {} };
    }
    if (!isManagedClaudeEntry(servers.satori, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to remove unmanaged Satori config in ${filePath}. Remove servers.satori manually instead.`,
            2,
        );
    }
    if (Object.keys(servers).length === 1) {
        return mutateJsonc(filePath, current, ["servers"], undefined);
    }
    return mutateJsonc(filePath, current, ["servers", "satori"], undefined);
}

export function prepareClaudeUninstall(
    filePath: string,
    runtimeCommand: ManagedRuntimeCommand,
    containerKey: "mcpServers" | "servers" = "mcpServers",
): FileMutation {
    const currentObject = parseJsonObject(filePath);
    const mcpServersValue = currentObject[containerKey];
    if (!mcpServersValue || typeof mcpServersValue !== "object" || Array.isArray(mcpServersValue)) {
        return { changed: false, apply: () => {} };
    }

    const mcpServers = { ...(mcpServersValue as Record<string, unknown>) };
    if (!Object.prototype.hasOwnProperty.call(mcpServers, "satori")) {
        return { changed: false, apply: () => {} };
    }
    if (!isManagedClaudeEntry(mcpServers.satori, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to remove unmanaged Satori config in ${filePath}. Remove ${containerKey}.satori manually instead.`,
            2
        );
    }

    delete mcpServers.satori;
    if (Object.keys(mcpServers).length === 0) {
        delete currentObject[containerKey];
    } else {
        currentObject[containerKey] = mcpServers;
    }

    const next = `${JSON.stringify(currentObject, null, 2)}\n`;
    return {
        changed: true,
        apply: () => {
            writeTextFileAtomic(filePath, next);
        },
    };
}

export function parseJsoncObject(filePath: string, content: string): Record<string, unknown> {
    const errors: ParseError[] = [];
    const parsed = parseJsonc(content, errors, { allowTrailingComma: true, disallowComments: false });
    if (errors.length > 0) {
        throw new CliError("E_USAGE", `Failed to parse JSONC config at ${filePath}.`, 2);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError("E_USAGE", `Expected top-level JSON object in ${filePath}.`, 2);
    }
    return parsed as Record<string, unknown>;
}

export function buildOpenCodeServerConfig(runtimeCommand: ManagedRuntimeCommand, existing?: Record<string, unknown>): Record<string, unknown> {
    const environment = mergeRuntimeEnv(existing?.environment, runtimeEnvMap((name) => `{env:${name}}`));
    for (const name of LAUNCHER_OWNED_RUNTIME_ENV_VARS) {
        delete environment[name];
    }
    return {
        enabled: true,
        type: "local",
        command: [runtimeCommand.command, ...runtimeCommand.args],
        environment,
    };
}

export function isManagedOpenCodeEntry(value: unknown, expectedLauncher: string): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    if (Array.isArray(entry.command)) {
        const [command, ...args] = entry.command;
        return isManagedCommandParts(command, args, expectedLauncher);
    }
    return isManagedCommandParts(entry.command, entry.args, expectedLauncher);
}

function editJsonc(current: string, pathSegments: Array<string | number>, value: unknown): string {
    return applyEdits(current, modify(current, pathSegments, value, {
        formattingOptions: {
            insertSpaces: true,
            tabSize: 2,
            eol: "\n",
        },
    }));
}

export function mutateJsonc(filePath: string, current: string, pathSegments: Array<string | number>, value: unknown): FileMutation {
    return prepareJsoncWrite(filePath, current, editJsonc(current, pathSegments, value));
}

function prepareJsoncWrite(filePath: string, current: string, next: string): FileMutation {
    return {
        changed: next !== current,
        apply: () => {
            if (next === current) {
                return;
            }
            ensureParentDir(filePath);
            writeTextFileAtomic(filePath, next.endsWith("\n") ? next : `${next}\n`);
        },
    };
}

export function prepareOpenCodeInstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    const raw = readTextIfExists(filePath);
    const current = raw && raw.trim().length > 0 ? raw : "{}\n";
    const currentObject = parseJsoncObject(filePath, current);
    const mcpValue = currentObject.mcp;
    if (mcpValue !== undefined && (!mcpValue || typeof mcpValue !== "object" || Array.isArray(mcpValue))) {
        throw new CliError("E_USAGE", `Expected mcp to be an object in ${filePath}.`, 2);
    }
    const existingSatori = (mcpValue as Record<string, unknown> | undefined)?.satori;
    if (existingSatori !== undefined && !isManagedOpenCodeEntry(existingSatori, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to overwrite unmanaged Satori config in ${filePath}. Remove mcp.satori manually or align it to the managed Satori form first.`,
            2
        );
    }
    return mutateJsonc(filePath, current, ["mcp", "satori"], buildOpenCodeServerConfig(runtimeCommand, objectValue(existingSatori)));
}

export function prepareOpenCodeUninstall(filePath: string, runtimeCommand: ManagedRuntimeCommand): FileMutation {
    const current = readTextIfExists(filePath);
    if (!current) {
        return { changed: false, apply: () => {} };
    }
    const currentObject = parseJsoncObject(filePath, current);
    const mcpValue = currentObject.mcp;
    if (!mcpValue || typeof mcpValue !== "object" || Array.isArray(mcpValue)) {
        return { changed: false, apply: () => {} };
    }
    const existingSatori = (mcpValue as Record<string, unknown>).satori;
    if (existingSatori === undefined) {
        return { changed: false, apply: () => {} };
    }
    if (!isManagedOpenCodeEntry(existingSatori, runtimeCommand.args[0])) {
        throw new CliError(
            "E_USAGE",
            `Refusing to remove unmanaged Satori config in ${filePath}. Remove mcp.satori manually instead.`,
            2
        );
    }
    return mutateJsonc(filePath, current, ["mcp", "satori"], undefined);
}

const SATORI_SKILL_SOURCE_URL = new URL("../assets/skills/satori/SKILL.md", import.meta.url);
const SATORI_SKILL_OWNERSHIP_MARKER = "satori-managed-skill";

function unchangedMutation(): FileMutation {
    return { changed: false, apply: () => {} };
}

function lstatIfExists(filePath: string): fs.Stats | undefined {
    try {
        return fs.lstatSync(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

export function readSatoriSkillSource(): string {
    return fs.readFileSync(SATORI_SKILL_SOURCE_URL, "utf8");
}

/**
 * Resolves the directory that holds the canonical skill. A symlink (for example one
 * a skill manager such as Skillshare created) is followed to a real directory; the
 * ownership marker in SKILL.md, not the path type, then decides ownership.
 */
function resolveSkillDirectory(skillDir: string): string {
    const stats = lstatIfExists(skillDir);
    if (!stats) return skillDir;
    if (stats.isSymbolicLink()) {
        const resolved = (() => {
            try {
                return fs.realpathSync(skillDir);
            } catch {
                return undefined;
            }
        })();
        if (resolved && fs.statSync(resolved).isDirectory()) return resolved;
    } else if (stats.isDirectory()) {
        return skillDir;
    }
    throw new CliError("E_USAGE", `Refusing to replace ${skillDir}: it is not a Satori-managed skill directory.`, 2);
}

/** Writes the canonical skill copy; refuses to replace a skill Satori did not write. */
export function prepareSkillInstall(linkedSkillDir: string, source: string = readSatoriSkillSource()): FileMutation {
    const skillDir = resolveSkillDirectory(linkedSkillDir);
    const skillFile = path.join(skillDir, "SKILL.md");
    assertNotSymlinkAndRegularIfPresent(skillFile, "SKILL.md");
    const current = readTextIfExists(skillFile);
    if (current !== null && !current.includes(SATORI_SKILL_OWNERSHIP_MARKER)) {
        throw new CliError("E_USAGE", `Refusing to overwrite unmanaged skill at ${skillFile}. Move it aside and rerun install.`, 2);
    }
    if (current === source) {
        return unchangedMutation();
    }
    return {
        changed: true,
        assertUnchanged: () => {
            assertNotSymlinkAndRegularIfPresent(skillFile, "SKILL.md");
            assertFileContentUnchanged(skillFile, current);
        },
        apply: () => {
            fs.mkdirSync(skillDir, { recursive: true });
            writeTextFileAtomicNoFollow(skillFile, source, "SKILL.md");
        },
    };
}

function isSatoriManagedSkill(skillDir: string): boolean {
    const skillFile = path.join(skillDir, "SKILL.md");
    if (lstatIfExists(skillFile)?.isSymbolicLink()) return false;
    return readTextIfExists(skillFile)?.includes(SATORI_SKILL_OWNERSHIP_MARKER) === true;
}

/** Removes only a real directory; a linked skill stays with the tool that owns the link. */
export function prepareSkillRemoval(skillDir: string): FileMutation {
    const skillFile = path.join(skillDir, "SKILL.md");
    const skillFileStat = lstatIfExists(skillFile);
    const current = skillFileStat && !skillFileStat.isSymbolicLink() ? readTextIfExists(skillFile) : null;
    if (!lstatIfExists(skillDir)?.isDirectory() || !current?.includes(SATORI_SKILL_OWNERSHIP_MARKER)) {
        return unchangedMutation();
    }
    return {
        changed: true,
        assertUnchanged: () => {
            assertNotSymlinkAndRegularIfPresent(skillFile, "SKILL.md");
            assertFileContentUnchanged(skillFile, current);
        },
        apply: () => {
            assertNotSymlinkAndRegularIfPresent(skillFile, "SKILL.md");
            fs.rmSync(skillFile, { force: true });
            if (fs.readdirSync(skillDir).length === 0) {
                fs.rmdirSync(skillDir);
            }
        },
    };
}

/** Resolves a directory that may not exist yet, following a whole (possibly dangling) symlink chain. */
function resolveDirectory(directory: string): string {
    try {
        return fs.realpathSync(directory);
    } catch {
        let current = path.resolve(directory);
        for (let hop = 0; hop < 40 && lstatIfExists(current)?.isSymbolicLink(); hop += 1) {
            current = path.resolve(path.dirname(current), fs.readlinkSync(current));
        }
        return current;
    }
}

/**
 * True when the link's directory already resolves to the target's directory
 * (for example ~/.gemini/skills symlinked to ~/.agents/skills). The link path
 * is then the canonical skill itself, so it must never be replaced or removed.
 */
function linkParentIsTargetParent(linkPath: string, target: string): boolean {
    return resolveDirectory(path.dirname(linkPath)) === resolveDirectory(path.dirname(target));
}

function linkPointsTo(linkPath: string, target: string): boolean {
    return path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath)) === path.resolve(target);
}

/** True when the link and the target already reach the same real directory (for example both link to one Skillshare copy). */
function linkResolvesTo(linkPath: string, target: string): boolean {
    try {
        return fs.realpathSync(linkPath) === fs.realpathSync(target);
    } catch {
        return false;
    }
}

/**
 * Links an agent's own skills directory to the canonical skill. Anything else at
 * the link path (a real directory, a file, a symlink to another directory) is unmanaged: the
 * install fails and the user removes it; it is never replaced.
 */
export function prepareSkillLinkInstall(linkPath: string, target: string): FileMutation {
    if (linkParentIsTargetParent(linkPath, target)) {
        return unchangedMutation();
    }
    const stats = lstatIfExists(linkPath);
    if (stats?.isSymbolicLink() && (linkPointsTo(linkPath, target) || linkResolvesTo(linkPath, target))) {
        return unchangedMutation();
    }
    if (stats) {
        throw new CliError("E_USAGE", `Refusing to replace ${linkPath}: it is not managed by Satori. Remove it manually and rerun install.`, 2);
    }
    return {
        changed: true,
        apply: () => {
            fs.mkdirSync(path.dirname(linkPath), { recursive: true });
            // "junction" lets Windows link directories without elevation; POSIX ignores it.
            fs.symlinkSync(target, linkPath, "junction");
        },
    };
}

export function prepareSkillLinkRemoval(linkPath: string, target: string): FileMutation {
    if (linkParentIsTargetParent(linkPath, target)) {
        return unchangedMutation();
    }
    const stats = lstatIfExists(linkPath);
    if (stats?.isSymbolicLink()) {
        return linkPointsTo(linkPath, target)
            ? { changed: true, apply: () => fs.unlinkSync(linkPath) }
            : unchangedMutation();
    }
    return unchangedMutation();
}

function resolveSessionHookShimPath(runtimeCommand: ManagedRuntimeCommand): string {
    return path.join(path.dirname(runtimeCommand.args[0]), MANAGED_SESSION_HOOK_FILE);
}

function claudeHookEntries(filePath: string, settings: Record<string, unknown>, event: string): unknown[] {
    const hooks = settings.hooks;
    if (hooks === undefined) return [];
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
        throw new CliError("E_USAGE", `Expected "hooks" to be an object in ${filePath}.`, 2);
    }
    const entries = (hooks as Record<string, unknown>)[event];
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) {
        throw new CliError("E_USAGE", `Expected "hooks.${event}" to be an array in ${filePath}.`, 2);
    }
    return entries;
}

function formatPosixShellArg(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats a shell-safe command string for Claude Code's `SessionStart` hook.
 * Rejects newlines and NUL bytes; uses POSIX single-quote escaping on POSIX
 * platforms so `$`, backticks, and backslashes in paths are never expanded.
 */
export function formatSessionHookCommand(
    command: string,
    shimPath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    for (const [label, value] of [["command", command], ["shim path", shimPath]] as const) {
        if (/[\r\n\0]/.test(value)) {
            throw new CliError(
                "E_USAGE",
                `SessionStart hook ${label} must not contain newline or null control characters.`,
                2,
            );
        }
    }
    if (platform === "win32") {
        return `${JSON.stringify(command)} ${JSON.stringify(shimPath)}`;
    }
    return `${formatPosixShellArg(command)} ${formatPosixShellArg(shimPath)}`;
}

function usesSatoriHookCommand(hook: unknown, shimPath: string, mode: string): boolean {
    const entry = objectValue(hook);
    const command = entry?.command;
    if (entry?.type !== "command" || typeof command !== "string") return false;
    return [formatPosixShellArg(shimPath), JSON.stringify(shimPath)].some((shim) => {
        const suffix = " " + shim + mode;
        if (!command.endsWith(suffix)) return false;
        // Match a single quoted executable, including older Node installation paths.
        return /^(?:'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*")$/.test(command.slice(0, -suffix.length));
    });
}

function removeSatoriHooks(
    current: string,
    event: string,
    entries: unknown[],
    ownsHook: (hook: unknown) => boolean,
): string {
    const eventPath = ["hooks", event];
    let next = current;
    let remainingEntries = entries.length;
    // Remove only owned commands so JSONC comments on neighboring hooks survive.
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const hooks = objectValue(entries[index])?.hooks;
        if (!Array.isArray(hooks)) continue;
        const owned = hooks.flatMap((hook, position) => ownsHook(hook) ? [position] : []);
        if (owned.length === 0) continue;
        if (owned.length === hooks.length) {
            next = editJsonc(next, [...eventPath, index], undefined);
            remainingEntries -= 1;
        } else {
            for (const position of owned.reverse()) {
                next = editJsonc(next, [...eventPath, index, "hooks", position], undefined);
            }
        }
    }
    return remainingEntries === 0 && next !== current ? editJsonc(next, eventPath, undefined) : next;
}

function upsertSatoriHook(
    current: string,
    settingsPath: string,
    event: string,
    ownsHook: (hook: unknown) => boolean,
    desired: { matcher?: string; hooks: { type: string; command: string; timeout: number }[] },
): string {
    const settings = parseJsoncObject(settingsPath, current);
    const entries = claudeHookEntries(settingsPath, settings, event);
    const owned = entries.flatMap((entry, index) => {
        const group = objectValue(entry);
        const hooks = group?.hooks;
        if (!Array.isArray(hooks)) return [];
        const indexes = hooks.flatMap((hook, hookIndex) => ownsHook(hook) ? [hookIndex] : []);
        return indexes.length ? [{ group, index, hooks, indexes }] : [];
    });
    const eventPath = ["hooks", event];
    if (owned.length === 1) {
        const { group, index, hooks, indexes } = owned[0];
        if (hooks.length === indexes.length) {
            return isDeepStrictEqual(group, desired) ? current : editJsonc(current, [...eventPath, index], desired);
        }
        if (indexes.length === 1 && group?.matcher === desired.matcher) {
            const [hookIndex] = indexes;
            return isDeepStrictEqual(hooks[hookIndex], desired.hooks[0])
                ? current
                : editJsonc(current, [...eventPath, index, "hooks", hookIndex], desired.hooks[0]);
        }
    }
    const next = removeSatoriHooks(current, event, entries, ownsHook);
    const existing = objectValue(parseJsoncObject(settingsPath, next).hooks)?.[event];
    return Array.isArray(existing) ? editJsonc(next, [...eventPath, -1], desired) : editJsonc(next, eventPath, [desired]);
}

function assertShimOwned(shimPath: string, current: string | null): void {
    assertNotSymlinkAndRegularIfPresent(shimPath, MANAGED_SESSION_HOOK_FILE);
    if (current !== null && !current.includes(MANAGED_SESSION_HOOK_MARKER)) {
        throw new CliError(
            "E_USAGE",
            `Refusing to replace ${shimPath}: it is not managed by Satori. Remove it manually and rerun install.`,
            2,
        );
    }
}

export function prepareSessionHookInstall(
    settingsPath: string,
    runtimeCommand: ManagedRuntimeCommand,
    navigationHints?: boolean,
    manageShim = true,
): FileMutation & { retainsNavigationShim?: boolean } {
    if (navigationHints === false) return prepareSessionHookRemoval(settingsPath, runtimeCommand, false);
    const shimPath = resolveSessionHookShimPath(runtimeCommand);
    const hookCommand = formatSessionHookCommand(runtimeCommand.command, shimPath);
    let currentShim = null;
    if (manageShim) {
        assertNotSymlinkAndRegularIfPresent(shimPath, MANAGED_SESSION_HOOK_FILE);
        currentShim = readTextIfExists(shimPath);
        assertShimOwned(shimPath, currentShim);
    }
    const shim = manageShim ? buildSessionHookShimScript() : null;
    const current = readTextIfExists(settingsPath);
    const original = current || "{}\n";
    // No matcher: the hook runs for startup, resume, clear, and compact sessions.
    let nextSettings = upsertSatoriHook(
        original, settingsPath, "SessionStart", (hook) => usesSatoriHookCommand(hook, shimPath, ""),
        { hooks: [{ type: "command", command: hookCommand, timeout: 5 }] },
    );
    if (navigationHints === true) {
        const mode = ` ${MANAGED_NAVIGATION_HOOK_ARG}`;
        nextSettings = upsertSatoriHook(
            nextSettings, settingsPath, "PreToolUse", (hook) => usesSatoriHookCommand(hook, shimPath, mode),
            {
                matcher: "Bash|Grep",
                hooks: [{ type: "command", command: hookCommand + mode, timeout: 2 }],
            },
        );
    }
    const settingsMutation = prepareJsoncWrite(settingsPath, original, nextSettings);
    const shimChanged = currentShim !== shim;
    return guardFileMutation(settingsPath, current, {
        changed: shimChanged || settingsMutation.changed || current === null,
        ...(!manageShim ? { retainsNavigationShim: true } : {}),
        apply: () => {
            if (shim !== null) {
                assertNotSymlinkAndRegularIfPresent(shimPath, MANAGED_SESSION_HOOK_FILE);
                assertFileContentUnchanged(shimPath, currentShim);
                if (shimChanged) writeTextFileAtomicNoFollow(shimPath, shim, MANAGED_SESSION_HOOK_FILE, 0o755);
            }
            settingsMutation.apply();
        },
    });
}

export function prepareSessionHookRemoval(
    settingsPath: string,
    runtimeCommand: ManagedRuntimeCommand,
    manageShim = true,
): FileMutation & { retainsNavigationShim?: boolean } {
    const shimPath = resolveSessionHookShimPath(runtimeCommand);
    const currentShim = manageShim ? readTextIfExists(shimPath) : null;
    const current = readTextIfExists(settingsPath);
    let next = current;
    if (current) {
        const settings = parseJsoncObject(settingsPath, current);
        const entries = claudeHookEntries(settingsPath, settings, "SessionStart");
        const preToolUse = objectValue(settings.hooks)?.PreToolUse;
        next = removeSatoriHooks(current, "SessionStart", entries, (hook) => usesSatoriHookCommand(hook, shimPath, ""));
        if (Array.isArray(preToolUse)) {
            const mode = ` ${MANAGED_NAVIGATION_HOOK_ARG}`;
            next = removeSatoriHooks(next, "PreToolUse", preToolUse, (hook) => usesSatoriHookCommand(hook, shimPath, mode));
        }
        if (next !== current && Object.keys(objectValue(parseJsoncObject(settingsPath, next).hooks) ?? {}).length === 0) {
            next = editJsonc(next, ["hooks"], undefined);
        }
    }
    const retainsNavigationShim = next?.includes(MANAGED_SESSION_HOOK_FILE) ?? false;
    const removeShim = currentShim?.includes(MANAGED_SESSION_HOOK_MARKER) ?? false;
    const settingsMutation = prepareJsoncWrite(settingsPath, current ?? "", next ?? "");
    return guardFileMutation(settingsPath, current, {
        changed: removeShim || settingsMutation.changed,
        ...(!manageShim ? { retainsNavigationShim } : {}),
        apply: () => {
            settingsMutation.apply();
            if (removeShim) {
                assertFileContentUnchanged(shimPath, currentShim);
                fs.rmSync(shimPath, { force: true });
            }
        },
    });
}

export function prepareCompanionMutation(
    companion: CompanionTarget,
    command: InstallCommandInput,
    removeSharedSkill: boolean,
    runtimeCommand: ManagedRuntimeCommand,
    manageShim = true,
): CompanionMutation {
    const install = command.kind === "install";
    // CLI `install` sets `skill: true` by default (opt-out via `--no-skill`).
    // Programmatic callers without `skill: true` only refresh an existing Satori-written skill.
    const skillRequested = command.kind === "install" && command.skill === true;
    let mutation: FileMutation & { retainsNavigationShim?: boolean };
    switch (companion.kind) {
        case "skill":
            mutation = install
                ? (skillRequested || isSatoriManagedSkill(companion.path)
                    ? prepareSkillInstall(companion.path)
                    : unchangedMutation())
                : removeSharedSkill ? prepareSkillRemoval(companion.path) : unchangedMutation();
            break;
        case "skill-link":
            mutation = install
                ? (skillRequested || isSatoriManagedSkill(companion.target)
                    ? prepareSkillLinkInstall(companion.path, companion.target)
                    : unchangedMutation())
                : prepareSkillLinkRemoval(companion.path, companion.target);
            break;
        case "session-hook":
            mutation = install
                ? prepareSessionHookInstall(companion.path, runtimeCommand, command.navigationHints, manageShim)
                : prepareSessionHookRemoval(companion.path, runtimeCommand, manageShim);
            break;
    }
    return {
        companion,
        changed: mutation.changed,
        assertUnchanged: mutation.assertUnchanged,
        apply: mutation.apply,
        ...(mutation.retainsNavigationShim === undefined ? {} : { retainsNavigationShim: mutation.retainsNavigationShim }),
    };
}

export function prepareConfigMutation(
    target: ClientTarget,
    command: InstallCommandInput,
    runtimeCommand: ManagedRuntimeCommand
): FileMutation {
    const expected = readTextIfExists(target.configPath);
    let mutation: FileMutation;
    if (target.client === "codex") {
        mutation = command.kind === "install"
            ? prepareCodexInstall(target.configPath, runtimeCommand)
            : prepareCodexUninstall(target.configPath, runtimeCommand);
    } else if (target.client === "claude" || target.client === "agy" || target.client === "cursor" || target.client === "windsurf" || target.client === "pi") {
        // All five keep Satori under mcpServers.satori; uninstall removal is identical.
        mutation = command.kind === "install"
            ? (target.client === "agy" ? prepareAgyInstall : prepareClaudeInstall)(target.configPath, runtimeCommand)
            : prepareClaudeUninstall(target.configPath, runtimeCommand);
    } else if (target.client === "vscode") {
        mutation = command.kind === "install"
            ? prepareVsCodeInstall(target.configPath, runtimeCommand)
            : prepareVsCodeUninstall(target.configPath, runtimeCommand);
    } else {
        mutation = command.kind === "install"
            ? prepareOpenCodeInstall(target.configPath, runtimeCommand)
            : prepareOpenCodeUninstall(target.configPath, runtimeCommand);
    }
    return guardFileMutation(target.configPath, expected, mutation);
}

export function prepareMutation(
    target: ClientTarget,
    command: InstallCommandInput,
    runtimeCommand: ManagedRuntimeCommand,
    manageShim = true,
): PreparedMutation {
    const configMutation = prepareConfigMutation(target, command, runtimeCommand);
    const companionMutations = target.companions.map((companion) => (
        prepareCompanionMutation(companion, command, command.client === "all", runtimeCommand, manageShim)
    ));

    return {
        target,
        configMutation,
        configChanged: configMutation.changed,
        companionMutations,
    };
}
