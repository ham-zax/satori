import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

// Owns resolution of the split language-runtime assets (semantic engine and
// Scala tree-sitter WASM). Resolution is relative to Core (this module's
// require), never to a caller or the process cwd, and it fails closed: a Core
// install without its language-runtime package is broken and must not fall
// back to any other location.
const localRequire = createRequire(__filename);

export function resolveLanguageRuntimeAssetRoot(): string {
    let packageJsonPath: string;
    try {
        packageJsonPath = localRequire.resolve('@satori-code/language-runtime/package.json');
    } catch (error) {
        throw new Error(
            '@satori-code/language-runtime is not installed alongside @satori-code/core; reinstall Satori.',
            { cause: error },
        );
    }
    const assetRoot = path.join(path.dirname(packageJsonPath), 'assets');
    if (!fs.existsSync(path.join(assetRoot, 'semantic-engine'))
        || !fs.existsSync(path.join(assetRoot, 'tree-sitter'))) {
        throw new Error(
            `Language runtime assets are missing from the split package at '${assetRoot}'; reinstall Satori.`,
        );
    }
    return assetRoot;
}

export function resolveSemanticEngineDir(): string {
    return path.join(resolveLanguageRuntimeAssetRoot(), 'semantic-engine');
}

export function resolveTreeSitterDir(): string {
    return path.join(resolveLanguageRuntimeAssetRoot(), 'tree-sitter');
}
