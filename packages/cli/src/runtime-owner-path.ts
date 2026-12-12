import path from "node:path";
import {
    resolveRuntimeOwnerStateDir,
    resolveSatoriStateRoot,
} from "./local-runtime-contract.js";

export function resolveRuntimeOwnerRegistryPath(
    homeDir: string,
    env: NodeJS.ProcessEnv,
): string {
    const stateRoot = resolveSatoriStateRoot({
        configured: env.SATORI_STATE_ROOT,
        homeDir,
    });
    const stateDir = resolveRuntimeOwnerStateDir({
        stateRoot,
        vectorStoreProvider: "LanceDB",
        homeDir,
    });
    return path.join(stateDir, "owners.json");
}

export function discoverRuntimeOwnerRegistryPaths(
    homeDir: string,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    const stateRoot = resolveSatoriStateRoot({
        configured: env.SATORI_STATE_ROOT,
        homeDir,
    });
    return [path.join(stateRoot, "runtime-owner", "owners.json")];
}
