import test from "node:test";
import assert from "node:assert/strict";
import { parseCliArgs, parseWrapperArgumentsFromSchema } from "./args.js";

test("parseCliArgs consumes leading --debug as a global flag", () => {
    const parsed = parseCliArgs(["--debug", "tools", "list"]);
    assert.equal(parsed.globals.debug, true);
    assert.equal(parsed.command.kind, "tools-list");
});

test("parseCliArgs defaults startup timeout to normal MCP client budget", () => {
    const parsed = parseCliArgs(["tools", "list"]);
    assert.equal(parsed.globals.startupTimeoutMs, 30000);
    assert.equal(parsed.globals.formatExplicit, false);
});

test("parseCliArgs records an explicit global output format", () => {
    const parsed = parseCliArgs(["--format", "json", "doctor"]);
    assert.equal(parsed.globals.format, "json");
    assert.equal(parsed.globals.formatExplicit, true);
});

test("parseCliArgs preserves trailing --debug as wrapper flag input", () => {
    const parsed = parseCliArgs(["search_codebase", "--path", "/repo", "--query", "auth", "--debug"]);
    assert.equal(parsed.globals.debug, false);
    assert.equal(parsed.command.kind, "wrapper");
    if (parsed.command.kind !== "wrapper") {
        assert.fail("Expected wrapper command parsing");
    }
    assert.deepEqual(parsed.command.wrapperArgs, ["--path", "/repo", "--query", "auth", "--debug"]);
});

test("parseCliArgs accepts global options between built-in command words", () => {
    const parsed = parseCliArgs(["tools", "--debug", "list"]);
    assert.equal(parsed.command.kind, "tools-list");
    assert.equal(parsed.globals.debug, true);
});

test("parseCliArgs accepts global options after a built-in command", () => {
    const toolsList = parseCliArgs(["tools", "list", "--format", "json"]);
    assert.equal(toolsList.command.kind, "tools-list");
    assert.equal(toolsList.globals.format, "json");
    assert.equal(toolsList.globals.formatExplicit, true);

    const doctor = parseCliArgs(["doctor", "--debug", "--verbose", "--call-timeout-ms", "5"]);
    assert.deepEqual(doctor.command, { kind: "doctor", json: false, verbose: true });
    assert.equal(doctor.globals.debug, true);
    assert.equal(doctor.globals.callTimeoutMs, 5);

    const install = parseCliArgs(["install", "--dry-run", "--format", "text", "--startup-timeout-ms", "7"]);
    assert.equal(install.command.kind, "install");
    assert.equal(install.globals.startupTimeoutMs, 7);
    assert.equal(install.globals.format, "text");
});

test("parseCliArgs never treats a command flag's value as a global option", () => {
    const parsed = parseCliArgs(["tool", "call", "search_codebase", "--args-json", "--format"]);
    assert.equal(parsed.globals.formatExplicit, false);
    assert.equal(parsed.command.kind, "tool-call");
    if (parsed.command.kind !== "tool-call") assert.fail("Expected tool-call parsing");
    assert.deepEqual(parsed.command.rawArgsMode, { kind: "json", value: "--format" });

    const fileMode = parseCliArgs(["tool", "call", "search_codebase", "--args-file", "--debug", "--format", "json"]);
    assert.equal(fileMode.globals.debug, false);
    assert.equal(fileMode.globals.format, "json");
    if (fileMode.command.kind !== "tool-call") assert.fail("Expected tool-call parsing");
    assert.deepEqual(fileMode.command.rawArgsMode, { kind: "file", path: "--debug" });

});

test("parseCliArgs passes a wrapper tool's own --format and --debug tokens through untouched", () => {
    const parsed = parseCliArgs(["some_tool", "--format", "markdown", "--debug", "--startup-timeout-ms", "9"]);
    assert.equal(parsed.globals.formatExplicit, false);
    assert.equal(parsed.globals.debug, false);
    assert.equal(parsed.globals.startupTimeoutMs, 30000);
    if (parsed.command.kind !== "wrapper") assert.fail("Expected wrapper command parsing");
    assert.deepEqual(parsed.command.wrapperArgs, ["--format", "markdown", "--debug", "--startup-timeout-ms", "9"]);

    // Leading globals still apply; only tokens after the tool name belong to the tool.
    const leading = parseCliArgs(["--format", "text", "some_tool", "--format", "markdown"]);
    assert.equal(leading.globals.format, "text");
    if (leading.command.kind !== "wrapper") assert.fail("Expected wrapper command parsing");
    assert.deepEqual(leading.command.wrapperArgs, ["--format", "markdown"]);
});

test("parseCliArgs rejects an unknown leading option", () => {
    assert.throws(() => parseCliArgs(["--bogus", "doctor"]), /Unknown option '--bogus'/);
});

test("parseCliArgs selects per-command help and keeps top-level help topic-free", () => {
    assert.deepEqual(parseCliArgs(["install", "--help"]).command, { kind: "help", topic: "install" });
    assert.deepEqual(parseCliArgs(["doctor", "-h"]).command, { kind: "help", topic: "doctor" });
    assert.deepEqual(parseCliArgs(["tools", "list", "--help"]).command, { kind: "help", topic: "tools-list" });
    assert.deepEqual(parseCliArgs(["tool", "call", "--help"]).command, { kind: "help", topic: "tool-call" });
    assert.deepEqual(parseCliArgs(["--help"]).command, { kind: "help" });
    assert.deepEqual(parseCliArgs(["help"]).command, { kind: "help" });
});

test("parseCliArgs discovers workflow help in either form", () => {
    for (const topic of ["status", "storage", "index"]) {
        assert.deepEqual(parseCliArgs(["help", topic]).command, { kind: "help", topic });
        assert.deepEqual(parseCliArgs([topic, "--help"]).command, { kind: "help", topic });
    }
});

test("parseCliArgs rejects ambiguous index arguments and storage mutation flags", () => {
    for (const argv of [
        ["index", "list", "."],
        ["index", "rebuild", "--force"],
        ["index", "rebuild", ""],
        ["index", "rebuild", "bad\0path"],
        ["index", "stauts", "."],
        ["storage", "--apply"],
    ]) {
        assert.throws(() => parseCliArgs(argv), { token: "E_USAGE" });
    }
    const parsed = parseCliArgs(["index", "rebuild", "--format", "json", "./repo", "--call-timeout-ms", "45000"]);
    assert.deepEqual(parsed.command, { kind: "index", action: "reindex", path: "./repo" });
    assert.equal(parsed.globals.formatExplicit, true);
    assert.equal(parsed.globals.format, "json");
    assert.equal(parsed.globals.callTimeoutMs, 45000);
});

test("parseCliArgs defaults install to offline Potion", () => {
    const parsed = parseCliArgs(["install", "--client", "codex", "--dry-run"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") {
        assert.fail("Expected install command parsing");
    }
    assert.equal(parsed.command.client, "codex");
    assert.equal(parsed.command.dryRun, true);
    assert.equal(parsed.command.runtime, "offline");
});

test("parseCliArgs parses upgrade and no longer treats update as an alias", () => {
    assert.deepEqual(parseCliArgs(["upgrade"]).command, { kind: "upgrade" });
    // `update` is no longer a command: it falls through to the generic tool wrapper like any unknown word.
    assert.deepEqual(parseCliArgs(["update"]).command, {
        kind: "wrapper", toolName: "update", rawArgsMode: { kind: "none" }, wrapperArgs: [],
    });
    assert.throws(
        () => parseCliArgs(["upgrade", "--client", "codex"]),
        /Unknown arguments for upgrade/,
    );
});

test("parseCliArgs supports terminate without accepting command-specific arguments", () => {
    assert.deepEqual(parseCliArgs(["terminate"]).command, { kind: "terminate" });
    assert.throws(
        () => parseCliArgs(["terminate", "--force"]),
        /Unknown arguments for terminate/,
    );
});

test("parseCliArgs defaults offline installation to bundled Potion", () => {
    const parsed = parseCliArgs(["install", "--runtime", "offline"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(parsed.command.runtime, "offline");
    assert.equal(parsed.command.reranker, undefined);
});

test("parseCliArgs supports the offline LateOn reranker opt-out", () => {
    const parsed = parseCliArgs(["install", "--runtime", "offline", "--reranker", "none"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(parsed.command.runtime, "offline");
    assert.equal(parsed.command.reranker, "none");

    assert.throws(
        () => parseCliArgs(["install", "--runtime", "voyage", "--reranker", "lateon"]),
        /--runtime voyage is no longer supported/,
    );
});

test("parseCliArgs accepts reranker providers and a trimmed model for offline install", () => {
    const parsed = parseCliArgs([
        "install",
        "--runtime",
        "offline",
        "--reranker",
        "voyage",
        "--reranker-model",
        "  rerank-custom-model  ",
    ]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(parsed.command.runtime, "offline");
    assert.equal(parsed.command.reranker, "voyage");
    assert.equal(parsed.command.rerankerModel, "rerank-custom-model");

    assert.throws(
        () => parseCliArgs(["install", "--runtime", "voyage"]),
        /--runtime voyage is no longer supported/,
    );
    assert.throws(
        () => parseCliArgs(["install", "--vector-store", "milvus"]),
        /--vector-store milvus is no longer supported/,
    );
});

test("parseCliArgs normalizes reranker aliases and parses provider use", () => {
    assert.deepEqual(parseCliArgs(["reranker"]).command, {
        kind: "reranker", operation: "status", purge: false,
    });
    assert.deepEqual(parseCliArgs(["reranker", "--format", "json"]).command, {
        kind: "reranker", operation: "status", purge: false,
    });
    const useLateOn = { kind: "reranker", operation: "enable", purge: false };
    assert.deepEqual(parseCliArgs(["reranker", "use", "lateon"]).command, useLateOn);
    assert.deepEqual(parseCliArgs(["reranker", "use", "offline"]).command, useLateOn);
    assert.deepEqual(parseCliArgs(["reranker", "enable"]).command, useLateOn);

    const useNone = { kind: "reranker", operation: "disable", purge: false };
    assert.deepEqual(parseCliArgs(["reranker", "use", "none"]).command, useNone);
    assert.deepEqual(parseCliArgs(["reranker", "disable"]).command, useNone);
    assert.deepEqual(parseCliArgs(["reranker", "disable", "--purge"]).command, {
        kind: "reranker",
        operation: "disable",
        purge: true,
    });

    assert.deepEqual(parseCliArgs(["reranker", "use", "voyage", "--model", "  rerank-user-model  "]).command, {
        kind: "reranker",
        operation: "use",
        provider: "voyage",
        model: "rerank-user-model",
        purge: false,
    });
    assert.deepEqual(parseCliArgs(["reranker", "status"]).command, {
        kind: "reranker",
        operation: "status",
        purge: false,
    });
});

test("parseCliArgs rejects unsupported reranker providers and invalid model options", () => {
    assert.throws(() => parseCliArgs(["reranker", "use", "unknown"]), /lateon, voyage, none/);
    assert.throws(() => parseCliArgs(["reranker", "use", "lateon", "--model", "rerank-user-model"]), /only valid.*voyage/);
    assert.throws(() => parseCliArgs(["reranker", "use", "voyage", "--model", "  "]), /non-empty/);
    assert.throws(() => parseCliArgs(["install", "--reranker", "lateon", "--reranker-model", "rerank-user-model"]), /only valid.*voyage/);
    assert.throws(() => parseCliArgs(["install", "--reranker", "voyage", "--reranker-model", "  "]), /non-empty/);
    assert.throws(() => parseCliArgs(["install", "--runtime", "voyage", "--reranker", "lateon"]), /--runtime voyage is no longer supported/);
});

test("parseCliArgs scopes --no-verify to Voyage reranker use and install", () => {
    assert.deepEqual(parseCliArgs(["reranker", "use", "voyage", "--no-verify"]).command, {
        kind: "reranker",
        operation: "use",
        provider: "voyage",
        noVerify: true,
        purge: false,
    });
    const install = parseCliArgs(["install", "--runtime", "offline", "--reranker", "voyage", "--no-verify"]).command;
    assert.equal(install.kind, "install");
    if (install.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(install.noVerify, true);

    assert.throws(() => parseCliArgs(["reranker", "use", "lateon", "--no-verify"]), /only valid with reranker use voyage/);
    assert.throws(() => parseCliArgs(["reranker", "disable", "--no-verify"]), /only valid with reranker use voyage/);
    assert.throws(() => parseCliArgs(["install", "--reranker", "none", "--no-verify"]), /only valid with --reranker voyage/);
    assert.throws(() => parseCliArgs(["install", "--no-verify"]), /only valid with --reranker voyage/);
    assert.throws(() => parseCliArgs(["doctor", "--no-verify"]), /Unknown argument for doctor/);
});

test("parseCliArgs enables the skill by default for install and supports --no-skill", () => {
    const plain = parseCliArgs(["install"]).command;
    if (plain.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(plain.skill, true);
    const withoutSkill = parseCliArgs(["install", "--no-skill"]).command;
    if (withoutSkill.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal("skill" in withoutSkill, false);
    const withSkill = parseCliArgs(["install", "--skill"]).command;
    if (withSkill.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(withSkill.skill, true);
    assert.throws(() => parseCliArgs(["uninstall", "--skill"]), /Unknown arguments for uninstall/);
    assert.throws(() => parseCliArgs(["uninstall", "--no-skill"]), /Unknown arguments for uninstall/);
});

test("parseCliArgs supports --index and --no-index for install only", () => {
    const withIndex = parseCliArgs(["install", "--index"]).command;
    if (withIndex.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(withIndex.index, true);
    const withoutIndex = parseCliArgs(["install", "--no-index"]).command;
    if (withoutIndex.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(withoutIndex.index, false);
    assert.throws(() => parseCliArgs(["uninstall", "--index"]), /Unknown arguments for uninstall/);
});

test("parseCliArgs accepts explicit native and rejects milvus and lancedb", () => {
    const parsed = parseCliArgs(["install", "--vector-store", "native"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") assert.fail("Expected install command parsing");
    assert.equal(parsed.command.vectorStore, "Native");
    assert.throws(() => parseCliArgs(["install", "--vector-store", "milvus"]), /--vector-store milvus is no longer supported/);
    assert.throws(() => parseCliArgs(["install", "--vector-store", "lancedb"]), /--vector-store lancedb is no longer supported/);
});

test("parseCliArgs supports install profile selection", () => {
    const parsed = parseCliArgs(["install", "--client", "all", "--profile", "minimal"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") {
        assert.fail("Expected install command parsing");
    }
    assert.equal(parsed.command.client, "all");
    assert.equal(parsed.command.profile, "minimal");
});

test("parseCliArgs rejects the retired Codex guidance hook flag", () => {
    assert.throws(() => parseCliArgs(["install", "--client", "codex", "--install-guidance-hook"]));
});

test("parseCliArgs rejects unsupported install profiles", () => {
    assert.throws(
        () => parseCliArgs(["install", "--profile", "everything"]),
        /--profile must be one of: default, minimal, all-text/
    );
});

test("parseCliArgs supports install and uninstall with the agy client", () => {
    for (const kind of ["install", "uninstall"] as const) {
        const parsed = parseCliArgs([kind, "--client", "agy"]);
        assert.equal(parsed.command.kind, kind);
        assert.equal((parsed.command as { client: string }).client, "agy");
    }
});

test("parseCliArgs supports install with OpenCode client", () => {
    const parsed = parseCliArgs(["install", "--client", "opencode"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") {
        assert.fail("Expected install command parsing");
    }
    assert.equal(parsed.command.client, "opencode");
});

test("parseCliArgs supports doctor command", () => {
    const parsed = parseCliArgs(["doctor"]);
    assert.equal(parsed.command.kind, "doctor");
    if (parsed.command.kind !== "doctor") assert.fail("Expected doctor command parsing");
    assert.equal(parsed.command.json, false);
    assert.equal(parsed.command.verbose, false);
});

test("parseCliArgs supports explicit doctor output modes", () => {
    const parsed = parseCliArgs(["doctor", "--verbose", "--json"]);
    assert.equal(parsed.command.kind, "doctor");
    if (parsed.command.kind !== "doctor") assert.fail("Expected doctor command parsing");
    assert.equal(parsed.command.json, true);
    assert.equal(parsed.command.verbose, true);
});

test("parseCliArgs rejects unknown doctor arguments", () => {
    assert.throws(
        () => parseCliArgs(["doctor", "--live"]),
        /Unknown argument for doctor/
    );
});

test("parseCliArgs defaults install client to auto-detection", () => {
    const parsed = parseCliArgs(["install"]);
    assert.equal(parsed.command.kind, "install");
    if (parsed.command.kind !== "install") {
        assert.fail("Expected install command parsing");
    }
    assert.equal(parsed.command.client, "auto");
    assert.equal(parsed.command.dryRun, false);
});

test("parseCliArgs defaults uninstall client to all supported clients", () => {
    const parsed = parseCliArgs(["uninstall"]);
    assert.equal(parsed.command.kind, "uninstall");
    if (parsed.command.kind !== "uninstall") {
        assert.fail("Expected uninstall command parsing");
    }
    assert.equal(parsed.command.client, "all");
    assert.equal(parsed.command.dryRun, false);
});

test("parseCliArgs supports uninstall with explicit client", () => {
    const parsed = parseCliArgs(["uninstall", "--client", "claude"]);
    assert.equal(parsed.command.kind, "uninstall");
    if (parsed.command.kind !== "uninstall") {
        assert.fail("Expected uninstall command parsing");
    }
    assert.equal(parsed.command.client, "claude");
    assert.equal(parsed.command.dryRun, false);
});

test("parseCliArgs rejects guidance hook flag for uninstall", () => {
    assert.throws(
        () => parseCliArgs(["uninstall", "--client", "codex", "--install-guidance-hook"]),
        /Unknown arguments for uninstall/
    );
});

test("parseCliArgs accepts cursor, vscode, windsurf, pi and rejects unsupported install clients", () => {
    for (const client of ["cursor", "vscode", "windsurf", "pi"] as const) {
        const parsed = parseCliArgs(["install", "--client", client]).command;
        if (parsed.kind !== "install") assert.fail("Expected install command parsing");
        assert.equal(parsed.client, client);
    }
    assert.throws(
        () => parseCliArgs(["install", "--client", "unsupported-client"]),
        /--client must be one of: auto, all, claude, codex, opencode, agy, cursor, vscode, windsurf, pi/
    );
});

test("parseWrapperArgumentsFromSchema supports array, anyOf, kebab-case camelCase flags, and ignores unused complex properties", () => {
    const schema = {
        type: "object",
        required: ["path", "query"],
        properties: {
            path: { type: "string" },
            query: { type: "string" },
            disclosureLimit: { type: "integer" },
            customExtensions: { type: "array", items: { type: "string" } },
            alt_terms: {
                anyOf: [
                    { type: "array", items: { type: "string" } },
                    { type: "string" },
                ],
            },
            unusedOneOf: { oneOf: [{ type: "string" }] },
        },
    };
    const parsed = parseWrapperArgumentsFromSchema("search_codebase", schema, [
        "--path", "/repo",
        "--query", "worker steering",
        "--disclosure-limit", "3",
        "--custom-extensions", ".vue",
        "--custom-extensions", ".svelte",
        "--alt-terms", "steer",
        "--alt-terms", "worker",
    ]);
    assert.deepEqual(parsed, {
        path: "/repo",
        query: "worker steering",
        disclosureLimit: 3,
        customExtensions: [".vue", ".svelte"],
        alt_terms: ["steer", "worker"],
    });
});

test("install enables guidance by default with independent opt-outs", () => {
    for (const client of ["auto", "all", "codex", "claude", "pi", "opencode"]) {
        const install = (...flags: string[]) => {
            const command = parseCliArgs(["install", "--client", client, ...flags]).command;
            assert.equal(command.kind, "install");
            return [command.instructions, command.navigationHints];
        };
        assert.deepEqual(install(), [true, true]);
        assert.deepEqual(install("--no-hooks"), [true, false]);
        assert.deepEqual(install("--no-instructions"), [false, true]);
        assert.deepEqual(install("--no-instructions", "--no-hooks"), [false, false]);
    }
    for (const flag of ["--no-hooks", "--no-instructions"]) {
        assert.throws(() => parseCliArgs(["uninstall", flag]), /Unknown arguments/);
    }
});
