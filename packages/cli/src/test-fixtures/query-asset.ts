import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function writeQueryAssetFixture(runtimeRoot: string): string {
    const core = path.join(runtimeRoot, "node_modules", "@satori-code", "core");
    fs.mkdirSync(core, { recursive: true });
    const manifest = path.join(core, "package.json");
    if (!fs.existsSync(manifest)) {
        fs.writeFileSync(manifest, JSON.stringify({ name: "@satori-code/core", version: "0.0.0-test" }));
    }
    const packagesRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const cliManifest = JSON.parse(
        fs.readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"),
    ) as { satoriManagedRuntime: Record<string, string> };
    for (const arch of ["x64", "arm64"] as const) {
        const sourceAssets = path.join(packagesRoot, `native-linux-${arch}`, "assets");
        // Legacy bundled layout inside Core (pre-split fixtures).
        const legacyDir = path.join(core, "assets/local-query", `linux-${arch}`);
        fs.mkdirSync(path.dirname(legacyDir), { recursive: true });
        fs.cpSync(path.join(sourceAssets, "local-query"), legacyDir, { recursive: true });
        // Split per-architecture native package at the runtime root.
        const nativeRoot = path.join(runtimeRoot, "node_modules", "@satori-code", `native-linux-${arch}`);
        fs.mkdirSync(nativeRoot, { recursive: true });
        fs.cpSync(sourceAssets, path.join(nativeRoot, "assets"), { recursive: true });
        const pin = arch === "x64"
            ? cliManifest.satoriManagedRuntime.nativeLinuxX64
            : cliManifest.satoriManagedRuntime.nativeLinuxArm64;
        fs.writeFileSync(path.join(nativeRoot, "package.json"), JSON.stringify({
            name: `@satori-code/native-linux-${arch}`,
            version: pin,
            exports: { "./package.json": "./package.json", "./assets/*": "./assets/*" },
        }));
    }
    return path.join(core, "assets/local-query/linux-x64/query");
}
