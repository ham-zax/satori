/** Shared hosts must agree on the default used by requests without a format. */
export function defaultSearchFormat(env: NodeJS.ProcessEnv): "json" | "text" {
    return env.SATORI_SEARCH_DEFAULT_FORMAT?.trim().toLowerCase() === "text" ? "text" : "json";
}
