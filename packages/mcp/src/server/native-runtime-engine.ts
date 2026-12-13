import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { readLinuxProcessIdentity } from "@satori-code/core/file-lock";
import { createMcpConfig, resolveMcpRuntimeBootstrap } from "../config.js";
import { createSessionWorkspacePolicy } from "../core/session-workspace-policy.js";
import { SharedRuntimeHost, type McpSession } from "./shared-runtime.js";
import { buildSharedRuntimeIdentity, isSharedOfflineRuntimeEligible } from "./shared-runtime-identity.js";
import { NativeRuntimeChannel } from "./native-runtime-channel.js";
import { NativeSourceObservationDriver } from "./native-source-observation.js";
import { NativeSessionTransport, type NativeInitialization } from "./native-session-transport.js";
import { parseNativeSessionState } from "./native-session-state.js";
import { restoreNativeEngineChildEnvironment } from "./native-engine-memory.js";
import { planNativeLateOnExecution, planSharedLateOnExecution, useNativeLateOnWorker } from "./lateon-execution-plan.js";
import type { NativeEnvelope, NativeFrame } from "./native-runtime-protocol.js";
import { createNativeInvocationReceiptSink } from "../telemetry/native-receipts.js";

type Session = { session: McpSession; transport: NativeSessionTransport; ready: boolean };
type Prepared = { quiesceId: string; checkpointId: string; requestId: string | null };
type Restore = {
    checkpointId: string; body: Buffer; expired: boolean; sessionIds: Set<string>;
    requestId: string | null; importing: boolean; sourceReady: boolean;
};

function text(value: unknown, label: string): string {
    if (typeof value !== "string" || value.length === 0 || value.length > 128) throw new Error("Invalid native " + label + ".");
    return value;
}
function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class NativeRuntimeEngine {
    private readonly sessions = new Map<string, Session>();
    private readonly closingSessions = new Set<McpSession>();
    private pendingSessionChanges = 0;
    private watchActivation: Promise<void> | null = null;
    private prepared: Prepared | null = null;
    private restore: Restore | null = null;
    private stopping = false;
    private shutdownPromise: Promise<void> | null = null;
    private readonly unsubscribe: () => void;
    private readonly unsubscribeActivity: () => void;

    constructor(
        private readonly host: SharedRuntimeHost,
        private readonly channel: NativeRuntimeChannel,
        private readonly watcher: NativeSourceObservationDriver,
        private readonly exit: (code: number) => void = code => process.exit(code),
    ) {
        this.unsubscribe = channel.onFrame(frame => {
            void this.receiveFrame(frame).catch(error => this.fail(error));
        });
        this.unsubscribeActivity = host.subscribeActivity(() => {
            if (this.prepared && this.host.getActivity().operations !== 0) this.invalidatePreparation("semantic activity");
        });
        channel.on("failure", error => this.fail(error));
    }

    private invalidatePreparation(reason: string): void {
        const prepared = this.prepared;
        this.prepared = null;
        if (prepared && !this.stopping) {
            void this.channel.send("error", {
                code: "EQUIESCENCE_ABORTED", message: "Hibernation aborted by " + reason,
                relatedType: "prepare_hibernate", quiesceId: prepared.quiesceId,
            }, prepared.requestId).catch(error => this.fail(error));
        }
    }

    private quiescent(): boolean {
        return !this.stopping && !this.restore && !this.watchActivation && this.pendingSessionChanges === 0
            && this.host.getActivity().operations === 0 && this.channel.partialBytes === 0
            && this.channel.pendingWriteBytes === 0 && this.watcher.isQuiescent()
            && [...this.sessions.values()].every(value => value.ready && value.session.getActiveToolCallCount() === 0);
    }

    async receiveFrame(frame: NativeFrame): Promise<void> {
        if (this.stopping) return;
        const envelope = frame.envelope, payload = envelope.payload;
        switch (envelope.type) {
            case "engine.shutdown":
                if (envelope.requestId !== null || Object.keys(payload).length !== 0) {
                    throw new Error("Invalid native engine shutdown command.");
                }
                try {
                    await this.shutdown();
                } catch (error) {
                    console.error("[NATIVE_ENGINE] Terminal shutdown failed:", error instanceof Error ? error.message : String(error));
                    this.exit(1);
                    return;
                }
                this.exit(0);
                return;
            case "session.open":
            case "session.restore":
                this.invalidatePreparation("session attach");
                await this.openSession(envelope);
                return;
            case "session.message": {
                this.invalidatePreparation("client activity");
                const sessionId = text(payload.sessionId, "session identity");
                const session = this.sessions.get(sessionId);
                if (!session) throw new Error("Native message refers to an unbound session.");
                session.transport.receive(payload.message, payload.requestToken);
                return;
            }
            case "session.close": {
                this.invalidatePreparation("session detach");
                const sessionId = text(payload.sessionId, "session identity");
                await this.closeSession(sessionId);
                return;
            }
            case "restore_checkpoint":
                await this.restoreCheckpoint(frame);
                return;
            case "prepare_hibernate":
                await this.prepare(envelope);
                return;
            case "abort_hibernate":
                if (this.prepared?.quiesceId === payload.quiesceId) this.prepared = null;
                return;
            case "commit_hibernate":
                if (!this.prepared || this.prepared.quiesceId !== payload.quiesceId
                    || this.prepared.checkpointId !== payload.checkpointId || !this.quiescent()) {
                    this.prepared = null;
                    await this.reject(envelope, "EQUIESCENCE_CHANGED", "Engine is no longer prepared for this checkpoint.");
                    return;
                }
                this.prepared = null;
                this.watcher.beginParkCustody();
                this.stopping = true;
                try {
                    await this.channel.send("hibernate_committed", {
                        quiesceId: payload.quiesceId, checkpointId: payload.checkpointId,
                    }, envelope.requestId);
                    // Passive sessions can park before a quiet interval. Preparation is still abortable.
                    this.host.flushNativeMaintenance();
                    await this.shutdown();
                    this.exit(0);
                } catch (error) {
                    console.error("[NATIVE_ENGINE] Committed hibernation failed:", error instanceof Error ? error.message : String(error));
                    await this.shutdown().catch(() => undefined);
                    this.exit(1);
                }
                return;
            case "watch.event":
                this.invalidatePreparation("source event");
                if (!this.restore || this.restore.sourceReady) await this.activateDirtyWatchOwner();
                return; // NativeSourceObservationDriver owns the event and Node semantic ACK.
            case "watch.ack":
                return;
            case "error":
                if (envelope.requestId?.startsWith("watch-")) return;
                throw new Error("Native broker rejected engine control: " + String(payload.message));
            default:
                throw new Error("Unexpected native broker message type: " + envelope.type);
        }
    }

    private async closeSession(sessionId: string, notifyBroker = false): Promise<void> {
        this.restore?.sessionIds.delete(sessionId);
        const owned = this.sessions.get(sessionId);
        this.sessions.delete(sessionId);
        if (owned) {
            this.closingSessions.add(owned.session);
            this.pendingSessionChanges += 1;
            try {
                try {
                    if (notifyBroker) await this.channel.send("session.close", { sessionId, reason: "engine session closed" });
                } finally { await owned.session.shutdown(); }
            } finally {
                this.closingSessions.delete(owned.session);
                this.pendingSessionChanges -= 1;
            }
        }
        await this.finishRestore();
    }

    private async openSession(envelope: NativeEnvelope): Promise<void> {
        const payload = envelope.payload;
        const sessionId = text(payload.sessionId, "session identity");
        if (this.sessions.has(sessionId) || this.sessions.size >= 64) throw new Error("Duplicate or excessive native session.");
        const policy = payload.policy;
        if (!record(policy) || !Array.isArray(policy.workspaceRoots)
            || policy.workspaceRoots.length === 0 || policy.workspaceRoots.length > 16
            || policy.workspaceRoots.some(root => typeof root !== "string" || !path.isAbsolute(root))
            || ["allowBroadRoots", "allowImplicitBroadContainerRoot", "autoIndexOnStart", "compactToolProfile"]
                .some(key => typeof policy[key] !== "boolean")) {
            throw new Error("Invalid immutable native session policy.");
        }
        const restoring = envelope.type === "session.restore";
        const state = restoring ? parseNativeSessionState(payload.state) : undefined;
        const resolvedRoots = state?.workspaceRoots ?? policy.workspaceRoots as string[];
        if (restoring) {
            this.host.prefetchNavigationSnapshots?.(resolvedRoots);
        }
        let session: McpSession;
        try {
            session = this.host.createSession(createSessionWorkspacePolicy({
                roots: resolvedRoots,
                homeDirectory: os.homedir(), stateRoot: this.host.config.stateRoot,
                allowBroadRoots: policy.allowBroadRoots as boolean,
                allowImplicitBroadContainerRoot: policy.allowImplicitBroadContainerRoot as boolean,
            }), {
                autoIndexOnStart: policy.autoIndexOnStart as boolean,
                compactToolProfile: policy.compactToolProfile as boolean,
                nativeState: state,
            });
        } catch (error) {
            // Reject this frontend's policy without terminating unrelated attached sessions.
            this.restore?.sessionIds.delete(sessionId);
            await this.channel.send("session.close", { sessionId, reason: String(error).slice(0, 2048) }, envelope.requestId);
            await this.finishRestore();
            return;
        }
        const transport = new NativeSessionTransport(sessionId, this.channel, () => {
            if (this.stopping || !this.sessions.has(sessionId)) return;
            this.invalidatePreparation("SDK session close");
            void this.closeSession(sessionId, true).catch(error => this.fail(error));
        });
        const owned: Session = { session, transport, ready: false };
        this.sessions.set(sessionId, owned);
        this.pendingSessionChanges += 1;
        try {
            await session.connect(transport);
            if (restoring) await transport.restoreInitialization(payload.initialization as NativeInitialization);
            if (this.sessions.get(sessionId) !== owned) return;
            owned.ready = true;
            await this.channel.send("session.ready", { sessionId, restored: restoring }, envelope.requestId);
        } catch (error) {
            const stillOwned = this.sessions.get(sessionId) === owned;
            if (stillOwned) this.sessions.delete(sessionId);
            this.closingSessions.add(session);
            try {
                await session.shutdown();
                // A broker close or engine shutdown may cancel an in-flight legacy replay.
                // That removed owner still drains, but must not fail unrelated ready sessions.
                if (!stillOwned || this.stopping) return;
                await this.channel.send("session.close", { sessionId, reason: String(error).slice(0, 2048) }, envelope.requestId);
                throw error;
            } finally { this.closingSessions.delete(session); }
        } finally { this.pendingSessionChanges -= 1; }
        await this.finishRestore();
    }

    private async restoreCheckpoint(frame: NativeFrame): Promise<void> {
        if (this.restore || this.sessions.size || this.prepared) throw new Error("Native checkpoint arrived after session admission.");
        const { payload, requestId } = frame.envelope;
        const checkpointId = text(payload.checkpointId, "checkpoint identity");
        if (!frame.body || !Array.isArray(payload.sessionIds) || payload.sessionIds.length > 64
            || payload.sessionIds.some(id => typeof id !== "string")
            || new Set(payload.sessionIds).size !== payload.sessionIds.length
            || !Number.isSafeInteger(payload.custodyUntilMs)) {
            throw new Error("Invalid native checkpoint custody metadata.");
        }
        const expired = payload.expired === true;
        if (expired && (frame.body.length !== 0 || (payload.custodyUntilMs as number) > Date.now())) {
            throw new Error("Native checkpoint expiry was not its original absolute deadline.");
        }
        if (!expired && frame.body.length === 0) throw new Error("Native checkpoint is missing its opaque body.");
        if (!record(payload.watchState)) throw new Error("Native checkpoint is missing source observation custody.");
        const state: Restore = {
            checkpointId, body: frame.body, expired, requestId,
            sessionIds: new Set(payload.sessionIds as string[]), importing: false, sourceReady: false,
        };
        this.restore = state;
        this.watcher.restoreState(payload.watchState.driver, payload.watches);
        await this.host.restoreNativeSourceObservations(payload.watchState.semantic as Parameters<SharedRuntimeHost["restoreNativeSourceObservations"]>[0]);
        await this.activateDirtyWatchOwner();
        // Session replay can finish independently. Restore ACK needs both replay
        // and the observation provider ready, in either completion order.
        state.sourceReady = true;
        await this.finishRestore();
    }

    private activateDirtyWatchOwner(): Promise<void> {
        if (this.stopping || !this.watcher.hasUnacknowledgedRoots()) return Promise.resolve();
        if (this.watchActivation) return this.watchActivation;
        const activation = Promise.resolve().then(async () => {
            // Reuse the one existing semantic provider owner. Do not create a second sync authority.
            const context = await this.host.getProviderRuntime().requireToolContext("embedding_vector");
            if ("code" in context) throw new Error(context.message);
        }).finally(() => {
            if (this.watchActivation === activation) this.watchActivation = null;
        });
        this.watchActivation = activation;
        return activation;
    }

    private async finishRestore(): Promise<void> {
        const restore = this.restore;
        if (!restore || restore.importing || !restore.sourceReady
            || [...restore.sessionIds].some(id => !this.sessions.get(id)?.ready)) return;
        restore.importing = true;
        if (!restore.expired) {
            this.host.restoreNativeCheckpoint(restore.body,
                [...restore.sessionIds].map(id => this.sessions.get(id)!.session.exportNativeState()));
        }
        this.restore = null;
        await this.channel.send("restored", { checkpointId: restore.checkpointId }, restore.requestId);
    }

    private async prepare(envelope: NativeEnvelope): Promise<void> {
        if (!this.quiescent() || this.prepared) {
            await this.reject(envelope, "EENGINE_BUSY", "Engine work or source parity is not drained.");
            return;
        }
        const quiesceId = text(envelope.payload.quiesceId, "quiescence identity");
        try {
            const checkpoint = this.host.exportNativeCheckpoint();
            const sessions = [...this.sessions].map(([sessionId, value]) => ({ sessionId, state: value.session.exportNativeState() }));
            const watchState = { driver: this.watcher.exportState(), semantic: this.host.exportNativeSourceObservations() };
            if (!this.quiescent()) throw new Error("Engine activity changed during checkpoint preparation.");
            const checkpointId = crypto.randomBytes(24).toString("hex");
            this.prepared = { quiesceId, checkpointId, requestId: envelope.requestId };
            await this.channel.send("hibernate_prepared", {
                quiesceId,
                checkpoint: { checkpointId, byteLength: checkpoint.body.length, custodyUntilMs: checkpoint.custodyUntilMs },
                sessions, watchState,
                drain: { sessions: sessions.length, operations: 0, activeToolCalls: 0, watchParityReady: true },
            }, envelope.requestId, checkpoint.body);
        } catch (error) {
            this.prepared = null;
            await this.reject(envelope, "EENGINE_BUSY", error instanceof Error ? error.message : String(error));
        }
    }

    private reject(envelope: NativeEnvelope, code: string, message: string): Promise<void> {
        return this.channel.send("error", {
            code, message: message.slice(0, 2048), relatedType: envelope.type,
            ...(envelope.payload.quiesceId ? { quiesceId: envelope.payload.quiesceId } : {}),
        }, envelope.requestId);
    }

    shutdown(): Promise<void> {
        if (this.shutdownPromise) return this.shutdownPromise;
        this.stopping = true;
        this.unsubscribe(); this.unsubscribeActivity();
        this.shutdownPromise = (async () => {
            const sessions = new Set([
                ...[...this.sessions.values()].map(value => value.session),
                ...this.closingSessions,
            ]);
            this.sessions.clear();
            await Promise.all([...sessions].map(session => session.shutdown()));
            await this.host.shutdown();
            this.watcher.close();
            this.channel.close();
        })();
        return this.shutdownPromise;
    }

    private fail(error: unknown): void {
        if (this.stopping) return;
        console.error("[NATIVE_ENGINE]", error instanceof Error ? error.message : String(error));
        this.watcher.close();
        void this.shutdown().then(() => this.exit(1), () => this.exit(1));
    }
}

export async function startNativeRuntimeEngineFromEnv(): Promise<NativeRuntimeEngine> {
    restoreNativeEngineChildEnvironment(process.env);
    if (process.env.SATORI_NATIVE_CONTROL_FD !== "3") throw new Error("Native engine requires inherited private control fd3.");
    const epoch = Number(process.env.SATORI_NATIVE_ENGINE_EPOCH);
    if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new Error("Invalid native engine epoch.");
    const nonce = text(process.env.SATORI_NATIVE_ENGINE_NONCE, "engine nonce");
    const entry = process.env.SATORI_SHARED_RUNTIME_ENTRY ?? process.argv[1];
    if (!entry || !isSharedOfflineRuntimeEligible(process.env)) throw new Error("Native engine requires managed offline configuration.");
    const identity = buildSharedRuntimeIdentity(entry, process.env);
    if (identity.hash !== process.env.SATORI_SHARED_RUNTIME_EXPECTED_HASH) throw new Error("Native engine runtime identity differs from its launcher.");
    const processIdentity = readLinuxProcessIdentity(process.pid);
    if (!processIdentity) throw new Error("Native engine cannot verify its process identity.");
    const socket = new net.Socket({ fd: 3, readable: true, writable: true });
    socket.pause();
    const channel = new NativeRuntimeChannel(socket, epoch);
    const watcher = new NativeSourceObservationDriver(channel);
    const { config, runtimeFingerprint } = await resolveMcpRuntimeBootstrap(createMcpConfig());
    const host = new SharedRuntimeHost(config, runtimeFingerprint, "host", {
        sourceObservation: watcher,
        invocationReceiptSink: createNativeInvocationReceiptSink({
            metadataDirectory: path.join(identity.stateRoot, "runtime-host", identity.hash),
            runtimeIdentityHash: identity.hash,
            engineEpoch: epoch,
        }),
        lateOnExecutionPlan: useNativeLateOnWorker(process.env)
            ? planSharedLateOnExecution(os.availableParallelism())
            : planNativeLateOnExecution(os.availableParallelism()),
        onExecutionPlanSelected: plan => {
            void channel.send("engine.plan", { plans: [plan] }).catch(error => socket.destroy(error));
        },
    });
    const engine = new NativeRuntimeEngine(host, channel, watcher);
    await channel.send("engine.ready", {
        nonce, pid: process.pid, bootId: processIdentity.bootId, processStartTime: processIdentity.startTime,
        runtimeIdentityHash: identity.hash,
    });
    socket.resume();
    return engine;
}
