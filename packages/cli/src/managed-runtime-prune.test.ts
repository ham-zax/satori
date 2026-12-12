import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pruneManagedRuntimeDeadWeight } from "./managed-runtime-prune.js";

const NODE_VERSION = "1.30.0";

function makeRuntimeRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "satori-prune-"));
}

function writeJson(filePath: string, value: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeOnnxNodeTree(runtimeRoot: string, version: string = NODE_VERSION): string {
    const nodeRoot = path.join(runtimeRoot, "node_modules", "onnxruntime-node");
    writeJson(path.join(nodeRoot, "package.json"), {
        name: "onnxruntime-node",
        version,
    });
    for (const [platform, arch, file] of [
        ["linux", "x64", "libonnxruntime.so.1"],
        ["linux", "arm64", "libonnxruntime.so.1"],
        ["darwin", "arm64", "libonnxruntime.dylib"],
        ["win32", "x64", "onnxruntime.dll"],
        ["win32", "arm64", "onnxruntime.dll"],
    ] as const) {
        const dir = path.join(nodeRoot, "bin", "napi-v6", platform, arch);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, file), "binary", "utf8");
    }
    return nodeRoot;
}

test("prune keeps host N-API arch and deletes other platforms", () => {
    const runtimeRoot = makeRuntimeRoot();
    try {
        const nodeRoot = writeOnnxNodeTree(runtimeRoot);
        pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "x64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        });
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "x64", "libonnxruntime.so.1")), true);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "arm64")), false);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "darwin", "arm64")), false);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "win32", "x64")), false);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("prune keeps simulated arm64 host and deletes x64 binaries", () => {
    const runtimeRoot = makeRuntimeRoot();
    try {
        const nodeRoot = writeOnnxNodeTree(runtimeRoot);
        pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "arm64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        });
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "arm64", "libonnxruntime.so.1")), true);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "x64")), false);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "win32", "x64")), false);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("prune skips on version mismatch", () => {
    const runtimeRoot = makeRuntimeRoot();
    try {
        const nodeRoot = writeOnnxNodeTree(runtimeRoot, "9.9.9");
        pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "x64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        });
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "win32", "x64")), true);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("prune skips symlinked trees", () => {
    const runtimeRoot = makeRuntimeRoot();
    const outside = makeRuntimeRoot();
    try {
        const targetRoot = path.join(outside, "onnxruntime-node");
        writeJson(path.join(targetRoot, "package.json"), {
            name: "onnxruntime-node",
            version: NODE_VERSION,
        });
        const win32 = path.join(targetRoot, "bin", "napi-v6", "win32", "x64");
        fs.mkdirSync(win32, { recursive: true });
        fs.writeFileSync(path.join(win32, "onnxruntime.dll"), "binary", "utf8");
        fs.mkdirSync(path.join(runtimeRoot, "node_modules"), { recursive: true });
        fs.symlinkSync(targetRoot, path.join(runtimeRoot, "node_modules", "onnxruntime-node"), "dir");
        pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "x64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        });
        assert.equal(fs.existsSync(path.join(win32, "onnxruntime.dll")), true);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test("prune ignores missing packages", () => {
    const runtimeRoot = makeRuntimeRoot();
    try {
        assert.doesNotThrow(() => pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "x64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        }));
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});

test("prune finds dependencies nested under the installed MCP package", () => {
    const runtimeRoot = makeRuntimeRoot();
    try {
        const mcpRoot = path.join(runtimeRoot, "node_modules", "@satori-code", "mcp");
        const nodeRoot = writeOnnxNodeTree(mcpRoot);
        pruneManagedRuntimeDeadWeight(runtimeRoot, {
            platform: "linux",
            architecture: "arm64",
            expectedOnnxRuntimeNodeVersion: NODE_VERSION,
        });
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "arm64", "libonnxruntime.so.1")), true);
        assert.equal(fs.existsSync(path.join(nodeRoot, "bin", "napi-v6", "linux", "x64")), false);
    } finally {
        fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
});
