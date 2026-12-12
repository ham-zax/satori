import path from "node:path";

export function resolveSatoriStateRoot(input: {
    configured?: string;
    homeDir: string;
}): string {
    if (!input.configured || input.configured.trim() === "") {
        return path.join(input.homeDir, ".satori");
    }
    if (!path.isAbsolute(input.configured)) {
        throw new Error(
            `SATORI_STATE_ROOT must be an absolute path; received "${input.configured}".`,
        );
    }
    return input.configured;
}

export function resolveRuntimeOwnerStateDir(input: {
    stateRoot: string;
    vectorStoreProvider?: "LanceDB";
    homeDir?: string;
}): string {
    return path.join(input.stateRoot, "runtime-owner");
}
