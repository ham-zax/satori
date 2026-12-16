import assert from "node:assert/strict";
import test from "node:test";
import { formatInstallText } from "./install-format.js";

test("uninstall explains why a modified instruction block was preserved", () => {
    const text = formatInstallText({
        action: "uninstall", client: "codex", dryRun: false, results: [],
        managedInstructions: [{
            client: "codex", action: "skipped", reason: "conflicting-instructions",
            path: "/home/user/\x1b[31m.codex/AGENTS.md",
        }],
    });
    assert.match(text, /Codex instructions left untouched/);
    assert.match(text, /the Satori section could not be verified/);
    assert.ok(text.includes("/home/user/.codex/AGENTS.md"));
    assert.ok(!text.includes("\x1b"));
});

test("preview lists the instruction file only once and explains an alternate file", () => {
    const text = formatInstallText({
        action: "install", client: "all", dryRun: true, results: [],
        managedInstructions: [
            { client: "codex", action: "create", path: "/codex/AGENTS.md" },
            { client: "pi", action: "skipped", reason: "alternate-instructions", path: "/pi/AGENTS.md" },
        ],
        plannedChanges: [{ kind: "managed-instructions", client: "codex", path: "/codex/AGENTS.md" }],
    });
    assert.equal(text.split("/codex/AGENTS.md").length, 2);
    assert.match(text, /Pi instructions left untouched.*another instruction file/);
    assert.doesNotMatch(text, /Created/);
});

test("Codex trust guidance follows the hook change and never claims activation", () => {
    for (const action of ["create", "update", "unchanged", "remove", "skipped"] as const) {
        const target = { client: "codex" as const, path: "/codex/hooks.json" };
        const text = formatInstallText({
            action: "install", client: "codex", dryRun: false, results: [],
            navigationHooks: [action === "skipped"
                ? { ...target, action, reason: "conflicting-hook" }
                : { ...target, action }],
        });
        assert.equal(text.includes("open /hooks"), action === "create" || action === "update");
        assert.equal(text.includes("left untouched"), action === "skipped");
        assert.doesNotMatch(text, /hooks (active|trusted)/i);
    }
});
