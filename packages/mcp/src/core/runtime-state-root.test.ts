import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    resolveRuntimeOwnerStateDir,
    resolveSatoriStateRoot,
} from "@satori-code/core/integration";

const HOME = "/home/tester";

test("default state root is <homeDir>/.satori when unconfigured", () => {
    const stateRoot = resolveSatoriStateRoot({ homeDir: HOME });
    assert.equal(stateRoot, path.join(HOME, ".satori"));
});

test("default state root is <homeDir>/.satori when configured value is empty", () => {
    assert.equal(
        resolveSatoriStateRoot({ configured: "", homeDir: HOME }),
        path.join(HOME, ".satori"),
    );
    assert.equal(
        resolveSatoriStateRoot({ configured: "   ", homeDir: HOME }),
        path.join(HOME, ".satori"),
    );
});

test("explicit absolute state root is returned verbatim", () => {
    const configured = path.join(os.tmpdir(), "satori-ab-cd");
    const stateRoot = resolveSatoriStateRoot({ configured, homeDir: HOME });
    assert.equal(stateRoot, configured);
});

test("relative state root is rejected", () => {
    assert.throws(
        () => resolveSatoriStateRoot({ configured: "relative/state", homeDir: HOME }),
        /SATORI_STATE_ROOT must be an absolute path/,
    );
});

test("two LanceDB state roots produce different owner directories", () => {
    const alpha = resolveRuntimeOwnerStateDir({
        stateRoot: "/state/alpha",
        vectorStoreProvider: "LanceDB",
        homeDir: HOME,
    });
    const beta = resolveRuntimeOwnerStateDir({
        stateRoot: "/state/beta",
        vectorStoreProvider: "LanceDB",
        homeDir: HOME,
    });
    assert.notEqual(alpha, beta);
    assert.equal(alpha, path.join("/state/alpha", "runtime-owner"));
    assert.equal(beta, path.join("/state/beta", "runtime-owner"));
});
