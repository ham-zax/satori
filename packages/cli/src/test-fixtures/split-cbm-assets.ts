import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Writes the required split language-runtime asset files (contents are placeholders). */
export function writeValidLanguageRuntimeAssets(packageRoot: string): void {
    const required = [
        "semantic-engine/semantic-languages.json",
        "semantic-engine/semantic-engine.manifest.json",
        "semantic-engine/satori-semantic-engine.js",
        "semantic-engine/satori-semantic-engine.wasm.br",
        "tree-sitter/tree-sitter-scala.manifest.json",
        "tree-sitter/tree-sitter-scala.wasm.br",
    ];
    for (const relative of required) {
        const filePath = path.join(packageRoot, "assets", ...relative.split("/"));
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, "asset\n");
    }
}

/** Writes a minimal but validator-complete split cbm-extractors asset tree. */
export function writeValidSplitCbmAssets(packageRoot: string): void {
    const assets = path.join(packageRoot, "assets");
    fs.mkdirSync(path.join(assets, "extended"), { recursive: true });
    const glue = Buffer.from("split-glue");
    const coreModule = Buffer.from("core-wasm");
    const extendedModule = Buffer.from("extended-wasm");
    const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(path.join(assets, "cbm-extractor.js"), glue);
    fs.writeFileSync(path.join(assets, "THIRD_PARTY_NOTICES.txt"), "notices\n");
    fs.writeFileSync(path.join(assets, "kotlin.wasm.br"), coreModule);
    fs.writeFileSync(path.join(assets, "extended", "odin.wasm.br"), extendedModule);
    fs.writeFileSync(path.join(assets, "manifest.json"), JSON.stringify({
        schemaVersion: 1,
        bundledExtended: true,
        glue: { file: "cbm-extractor.js", sha256: sha256(glue) },
        modules: [
            {
                cbmLanguage: "KOTLIN", satoriLanguageId: "kotlin", file: "kotlin.wasm.br",
                sizeBytes: coreModule.length, sha256: sha256(coreModule), pack: "core",
            },
            {
                cbmLanguage: "ODIN", satoriLanguageId: "odin", file: "odin.wasm.br",
                sizeBytes: extendedModule.length, sha256: sha256(extendedModule), pack: "extended",
            },
        ],
    }));
}
