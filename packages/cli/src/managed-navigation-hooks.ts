import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { updateAgyHookConfig } from "./agy-hook-config.js";
import { updateCodexHookConfig, type CodexHookConfigError } from "./codex-hook-config.js";
import { CliError } from "./errors.js";
import type { ClientTarget, InstallCommandInput, ManagedRuntimeCommand } from "./install-contracts.js";
import type { PreparedMutation } from "./client-config-mutations.js";
import { buildOpenCodeHookPlugin, buildPiHookExtension } from "./managed-client-hook-adapters.js";
import { buildSessionHookShimScript, MANAGED_SESSION_HOOK_FILE } from "./managed-launcher-script.mjs";
import {
    inspectManagedDirectory,
    readManagedText,
    sameManagedFile,
    writeManagedText,
    type ManagedFileSnapshot,
    type UnsafeUserPath,
} from "./managed-user-file.js";

type NativeHookClient = "agy" | "codex" | "opencode" | "pi";
type HookClient = NativeHookClient | "claude";
type SkipReason = UnsafeUserPath | CodexHookConfigError;

export type NavigationHookOutcome = { client?: HookClient; path: string } & (
    | { action: "create" | "update" | "remove" | "unchanged" }
    | { action: "skipped"; reason: SkipReason }
);

export interface NavigationHookMutation {
    outcome: NavigationHookOutcome;
    changed: boolean;
    apply: () => void;
    retainsShim: boolean;
}

// The published SessionStart-only shim predates the integrity header.
const LEGACY_SHIM_DIGEST = "83b3d2565570d1cf79b88bd9bd7a453777f8d51a9d076a02a5dc0df603453b60";
const ARTIFACT_PROOF = /^\/\/ satori-managed-navigation-hook sha256=([a-f0-9]{64})\n/m;

function sha256(content: string): string {
    return createHash("sha256").update(content).digest("hex");
}

function sealArtifact(content: string): string {
    const header = `// satori-managed-navigation-hook sha256=${sha256(content)}\n`;
    const start = content.startsWith("#!") ? content.indexOf("\n") + 1 : 0;
    return content.slice(0, start) + header + content.slice(start);
}

function isOwnedArtifact(content: string): boolean {
    const proof = ARTIFACT_PROOF.exec(content);
    if (!proof) return false;
    const start = content.startsWith("#!") ? content.indexOf("\n") + 1 : 0;
    return proof.index === start
        && sha256(content.slice(0, start) + content.slice(start + proof[0].length)) === proof[1];
}

function snapshot(
    filePath: string,
    gitRoots?: readonly string[],
): { current: ManagedFileSnapshot | undefined } | { reason: UnsafeUserPath } {
    const unsafe = inspectManagedDirectory(path.dirname(filePath), gitRoots);
    if (unsafe) return { reason: unsafe };
    const current = readManagedText(filePath);
    if (current === "unsafe") return { reason: "unsafe-path" };
    return { current };
}

function getHookPath(target: ClientTarget): string | undefined {
    return target.navigationHookPath ?? target.companions.find(({ kind }) => kind === "session-hook")?.path;
}

function skipped(filePath: string, reason: SkipReason, client?: HookClient): NavigationHookMutation {
    return {
        outcome: { client, path: filePath, action: "skipped", reason },
        changed: false, apply: () => {}, retainsShim: true,
    };
}

function fileMutation(
    filePath: string,
    current: ManagedFileSnapshot | undefined,
    next: string | undefined,
    install: boolean,
    gitRoots?: readonly string[],
    client?: NativeHookClient,
    guardRemoval?: () => boolean,
): NavigationHookMutation {
    const changed = current?.content !== next;
    const action = !changed ? "unchanged" : !install ? "remove" : current ? "update" : "create";
    const assertUnchanged = () => {
        const actual = snapshot(filePath, gitRoots);
        if (!("reason" in actual) && sameManagedFile(actual.current, current)) return;
        throw new CliError("E_INSTALL_PLAN_STALE", `Navigation hook changed after planning: ${filePath}`, 1);
    };
    return {
        outcome: { client, path: filePath, action },
        changed,
        retainsShim: next?.includes(MANAGED_SESSION_HOOK_FILE) ?? false,
        apply: () => {
            if (!changed) return;
            if (next === undefined) {
                assertUnchanged();
                if (guardRemoval && !guardRemoval()) {
                    throw new CliError("E_INSTALL_PLAN_STALE", `A client still references the navigation shim: ${filePath}`, 1);
                }
                fs.unlinkSync(filePath);
            } else {
                writeManagedText(filePath, next, current, assertUnchanged, client ? 0o600 : 0o755);
            }
        },
    };
}

function prepareNativeHook(
    client: NativeHookClient,
    filePath: string,
    shimPath: string,
    nodeCommand: string,
    install: boolean,
    gitRoots?: readonly string[],
): NavigationHookMutation {
    const state = snapshot(filePath, gitRoots);
    if ("reason" in state) return skipped(filePath, state.reason, client);
    const { current } = state;
    if (client === "codex" || client === "agy") {
        const update = client === "codex" ? updateCodexHookConfig : updateAgyHookConfig;
        const result = update(current?.content, shimPath, nodeCommand, install);
        return "reason" in result ? skipped(filePath, result.reason, client)
            : fileMutation(filePath, current, result.content, install, gitRoots, client);
    }
    if (current && !isOwnedArtifact(current.content)) return skipped(filePath, "conflicting-hook", client);
    const build = client === "pi" ? buildPiHookExtension : buildOpenCodeHookPlugin;
    const next = install ? sealArtifact(build(shimPath, nodeCommand)) : undefined;
    return fileMutation(filePath, current, next, install, gitRoots, client);
}

function prepareSharedShim(
    shimPath: string, install: boolean, gitRoots: readonly string[], protectInUse: () => boolean,
): NavigationHookMutation {
    const state = snapshot(shimPath, gitRoots);
    if ("reason" in state) return skipped(shimPath, state.reason);
    const { current } = state;
    const generated = buildSessionHookShimScript();
    if (current && !isOwnedArtifact(current.content) && current.content !== generated
        && sha256(current.content) !== LEGACY_SHIM_DIGEST) return skipped(shimPath, "conflicting-hook");
    const next = install ? sealArtifact(generated) : undefined;
    return fileMutation(shimPath, current, next, install, gitRoots, undefined, protectInUse);
}

export function prepareNavigationHooks(
    command: InstallCommandInput,
    prepared: readonly PreparedMutation[],
    allTargets: readonly ClientTarget[],
    clientCommand: ManagedRuntimeCommand,
    homeDir: string,
): { readonly beforeClients: readonly NavigationHookMutation[]; readonly afterClients: readonly NavigationHookMutation[] } {
    const shimPath = path.join(path.dirname(clientCommand.args[0]), MANAGED_SESSION_HOOK_FILE);
    const nodeCommand = clientCommand.command;
    const install = command.kind === "install" && command.navigationHints !== false;
    const manageNative = command.kind === "uninstall" || command.navigationHints !== undefined;
    const hooks: NavigationHookMutation[] = [];
    for (const { target, companionMutations } of prepared) {
        const { client, navigationHookPath, navigationHookGitRoots } = target;
        if (client === "claude") {
            const hook = companionMutations.find(({ companion }) => companion.kind === "session-hook");
            const filePath = getHookPath(target);
            if (!filePath) continue;
            if (!hook) {
                const state = snapshot(filePath, navigationHookGitRoots);
                if ("reason" in state) hooks.push(skipped(filePath, state.reason, client));
                continue;
            }
            const action = !hook.changed ? "unchanged" : !install ? "remove"
                : fs.existsSync(filePath) ? "update" : "create";
            hooks.push({
                outcome: { client, path: filePath, action },
                changed: hook.changed,
                apply: () => {
                    hook.assertUnchanged?.();
                    hook.apply();
                },
                retainsShim: hook.retainsNavigationShim ?? install,
            });
        } else if (manageNative && navigationHookPath && (client === "agy" || client === "codex" || client === "pi" || client === "opencode")) {
            hooks.push(prepareNativeHook(client, navigationHookPath, shimPath, nodeCommand, install, navigationHookGitRoots));
        }
    }
    if (hooks.length === 0) return { beforeClients: [], afterClients: [] };
    if (install) {
        if (hooks.every(({ outcome }) => outcome.action === "skipped")) return { beforeClients: [], afterClients: hooks };
        const shim = prepareSharedShim(shimPath, true, [homeDir], () => true);
        if (shim.outcome.action === "skipped") {
            throw new CliError("E_USAGE", `Refusing to write ${shimPath}: it is not managed by Satori or the path is unsafe.`, 2);
        }
        return { beforeClients: [shim], afterClients: hooks };
    }
    const referencesShim = (target: ClientTarget) => {
        const hookPath = getHookPath(target);
        if (!hookPath) return false;
        const state = snapshot(hookPath, target.navigationHookGitRoots);
        return "reason" in state || (state.current?.content.includes(MANAGED_SESSION_HOOK_FILE) ?? false);
    };
    const retainsShim = allTargets.some((target) => (
        hooks.find(({ outcome }) => outcome.path === getHookPath(target))?.retainsShim ?? referencesShim(target)
    ));
    if (!retainsShim) {
        hooks.push(prepareSharedShim(shimPath, false, [homeDir], () => !allTargets.some(referencesShim)));
    }
    return { beforeClients: [], afterClients: hooks };
}
