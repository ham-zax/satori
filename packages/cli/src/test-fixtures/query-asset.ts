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
    const source = fileURLToPath(new URL("../../../core/assets/local-query", import.meta.url));
    fs.cpSync(source, path.join(core, "assets/local-query"), { recursive: true });
    return path.join(core, "assets/local-query/linux-x64/query");
}
