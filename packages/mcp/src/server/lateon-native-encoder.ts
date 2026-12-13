import { spawn } from "node:child_process";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { resolveNativeLateOnAssets } from "./lateon-native-assets.js";
import { planSharedLateOnExecution } from "./lateon-execution-plan.js";
import type { LateOnWorkerRequest, LateOnWorkerResponse } from "./lateon-reranker-protocol.js";

type Initialization = Extract<LateOnWorkerRequest, { type: "initialize" }>;

export async function startNativeRanker(
    request: Initialization,
    send: (response: LateOnWorkerResponse) => void,
    onCrash: () => void,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    const expected = planSharedLateOnExecution(os.availableParallelism());
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
        if (request[key] !== expected[key]) throw new Error("Invalid shared LateOn execution plan.");
    }
    const { executable, library } = resolveNativeLateOnAssets();
    const child = spawn(executable, [
        String(process.pid), library, request.modelDirectory, String(expected.concurrentCallers),
    ], { stdio: ["pipe", "pipe", "ignore"] });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    let stopping = false;
    let initialized = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const fail = (error: unknown) => {
        if (stopping) return;
        stopping = true;
        child.kill("SIGKILL");
        rejectReady(error);
        if (initialized && !signal.aborted) onCrash();
    };
    signal.addEventListener("abort", () => fail(signal.reason), { once: true });
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.once("exit", () => fail(new Error("Native LateOn exited.")));

    async function receive() {
        let pending = "";
        child.stdout.setEncoding("utf8");
        for await (const chunk of child.stdout) {
            pending += chunk;
            if (pending.length > 64 * 1024) throw new Error("Oversized native LateOn reply.");
            const end = pending.indexOf("\n");
            if (end < 0) continue;
            // The host serializes ranking, so only one reply can be outstanding.
            if (end !== pending.length - 1) throw new Error("Unexpected native LateOn reply.");
            const message = JSON.parse(pending);
            pending = "";
            if (!initialized) {
                if (!isDeepStrictEqual(message, expected)) throw new Error("Native LateOn execution receipt mismatch.");
                resolveReady();
            } else {
                if (!["result", "cancelled", "error"].includes(message?.type)) throw new Error("Invalid native LateOn reply.");
                send(message);
            }
        }
        if (!stopping) throw new Error("Native LateOn disconnected.");
    }
    void receive().catch(fail);
    try {
        child.stdin.write(JSON.stringify(request.profile) + "\n");
        await ready;
        if (stopping) throw new Error("Native LateOn stopped during initialization.");
        initialized = true;
        return {
            pid: child.pid, executionPlan: expected, closed,
            dispatch(message: Exclude<LateOnWorkerRequest, Initialization>) {
                if (stopping) throw new Error("Native LateOn stopped.");
                const frame = JSON.stringify(message) + "\n";
                if (Buffer.byteLength(frame) > 16 * 1024 * 1024) throw new Error("Oversized LateOn request.");
                child.stdin.write(frame);
            },
        };
    } catch (error) {
        fail(error);
        await closed;
        throw error;
    }
}
