import crypto from "node:crypto";
import path from "node:path";
import {
    collectSourceObservationDirectories,
    type SourceObservationDriver, type SourceObservationEvent,
    type SourceObservationLease, type SourceObservationSnapshot, type WatchPolicyWitness,
} from "../core/source-observation-driver.js";
import type { NativeRuntimeChannel } from "./native-runtime-channel.js";
import type { NativeFrame } from "./native-runtime-protocol.js";

type Control = Pick<NativeRuntimeChannel, "send" | "onFrame">;
type WatchInput = Parameters<SourceObservationDriver["watch"]>[0];
type RestoredManifest = Pick<SourceObservationSnapshot, "generation" | "dirtyEpoch"> & WatchPolicyWitness;
type Root = {
    rootId: string; canonicalRoot: string; directories: string[];
    observation: SourceObservationSnapshot; acknowledgedEpoch: number; verifiedManifestGeneration: number;
    verifiedManifestPolicy?: WatchPolicyWitness;
    restoredManifest?: RestoredManifest;
    subscribers: Set<WatchInput>; policy?: WatchInput; refreshQueued?: boolean;
};
const MANIFEST_MAX_BYTES = 512 * 1024;
const RESTORE_STATE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_DIRECTORIES = 16_384;
const WATCH_CONTROL_TIMEOUT_MS = 30_000;

function watchError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
function watchSnapshot(value: unknown): SourceObservationSnapshot {
    if (!isRecord(value) || !Number.isSafeInteger(value.generation) || (value.generation as number) <= 0
        || !Number.isSafeInteger(value.dirtyEpoch) || (value.dirtyEpoch as number) < 0
        || typeof value.coverageLost !== "boolean") throw new Error("Invalid native watch observation.");
    return { generation: value.generation as number, dirtyEpoch: value.dirtyEpoch as number,
        coverageLost: value.coverageLost, ready: true };
}

/** Native observes OS events; this adapter carries the existing Node-selected directory policy. */
export class NativeSourceObservationDriver implements SourceObservationDriver {
    private readonly roots = new Map<string, Root>();
    private readonly pending = new Map<string, {
        resolve(payload: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout;
    }>();
    private serial: Promise<unknown> = Promise.resolve();
    private activeChanges = 0;
    private sequence = 0;
    private closed = false;
    private retainForPark = false;
    private readonly unsubscribe: () => void;

    constructor(private readonly channel: Control, private readonly onActivity: () => void = () => {}) {
        this.unsubscribe = channel.onFrame(frame => this.receive(frame));
    }

    hasUnacknowledgedRoots(): boolean {
        return [...this.roots.values()].some(root => !root.observation.ready
            || root.observation.coverageLost || root.observation.dirtyEpoch > root.acknowledgedEpoch);
    }

    isQuiescent(): boolean {
        return this.activeChanges === 0 && this.pending.size === 0 && !this.hasUnacknowledgedRoots();
    }

    beginParkCustody(): void {
        if (this.closed || !this.isQuiescent()) throw new Error("Native watch custody requires drained source parity.");
        this.retainForPark = true;
    }

    private change<T>(operation: () => Promise<T>): Promise<T> {
        this.activeChanges += 1; this.onActivity();
        const next = this.serial.then(() => {
            if (this.closed) throw new Error("Native source observation driver is closed.");
            return operation();
        });
        this.serial = next.catch(() => undefined);
        return next.finally(() => { this.activeChanges -= 1; this.onActivity(); });
    }

    async watch(input: WatchInput): Promise<SourceObservationLease> {
        if (this.closed || this.retainForPark) throw new Error("Native source observation driver is closed to new leases.");
        if (!path.isAbsolute(input.canonicalRoot)) throw new Error("Native watch root must be absolute.");
        const rootId = crypto.createHash("sha256").update(input.canonicalRoot).digest("hex");
        let root = this.roots.get(rootId);
        if (!root) {
            root = {
                rootId, canonicalRoot: input.canonicalRoot, directories: [],
                observation: { generation: 0, dirtyEpoch: 0, coverageLost: true, ready: false },
                acknowledgedEpoch: -1, verifiedManifestGeneration: 0, subscribers: new Set(), policy: input,
            };
            this.roots.set(rootId, root);
        }
        const owned = root;
        const subscriber = { ...input };
        owned.subscribers.add(subscriber);
        owned.policy ??= subscriber;
        // A second context may have a different active/candidate ignore policy.
        // Select their union before claiming shared coverage.
        await this.change(async () => {
            if (!await this.reuseRestoredManifest(owned)) await this.collectAndInstall(owned);
        })
            .catch(error => {
                owned.subscribers.delete(subscriber);
                owned.policy = owned.subscribers.values().next().value;
                // Never leave an uninstalled, subscriberless root wedging quiescence or hibernation.
                if (owned.subscribers.size === 0 && owned.directories.length === 0 && this.roots.get(owned.rootId) === owned) {
                    this.roots.delete(owned.rootId);
                    this.onActivity();
                }
                throw error;
            });
        let released = false;
        return {
            getSnapshot: () => ({ ...owned.observation }),
            acknowledge: observation => this.acknowledge(owned, observation),
            close: async () => {
                if (released) return;
                released = true;
                owned.subscribers.delete(subscriber);
                owned.policy = owned.subscribers.values().next().value;
                if (this.closed || this.retainForPark) return;
                await this.change(async () => {
                    if (this.closed || this.retainForPark || this.roots.get(owned.rootId) !== owned) return;
                    if (owned.subscribers.size > 0) await this.collectAndInstall(owned);
                    else {
                        this.roots.delete(owned.rootId);
                        await this.removeRoot(owned.rootId);
                    }
                });
            },
        };
    }

    private singlePolicy(root: Root): WatchPolicyWitness | undefined {
        return root.subscribers.size === 1
            ? root.subscribers.values().next().value?.getPolicyWitness?.()
            : undefined;
    }

    private async reuseRestoredManifest(root: Root): Promise<boolean> {
        const manifest = root.restoredManifest;
        delete root.restoredManifest;
        const policy = this.singlePolicy(root);
        if (!manifest || !policy || manifest.fingerprint !== policy.fingerprint) return false;

        const continuous = () => root.observation.ready && !root.observation.coverageLost
            && root.observation.generation === manifest.generation && root.observation.dirtyEpoch === manifest.dirtyEpoch
            && root.acknowledgedEpoch === manifest.dirtyEpoch && this.singlePolicy(root) === policy;
        // The broker drains any queued kernel events before confirming the existing parity.
        if (!continuous() || !await this.requestParity(root, manifest) || !continuous()) return false;
        root.verifiedManifestGeneration = manifest.generation;
        root.verifiedManifestPolicy = policy;
        return true;
    }

    private async selectDirectories(root: Root): Promise<string[]> {
        const policy = root.policy;
        if (!policy) throw new Error("Native watch manifest has no Node policy owner.");
        const selected = new Set<string>();
        for (const subscriber of root.subscribers.size ? [...root.subscribers] : [policy]) {
            const admitted = await collectSourceObservationDirectories({
                canonicalRoot: root.canonicalRoot, shouldIgnorePath: subscriber.shouldIgnorePath,
                maxDirectories: MAX_DIRECTORIES, maxBytes: MANIFEST_MAX_BYTES,
            });
            for (const directory of admitted) selected.add(directory);
        }
        if (this.closed || this.retainForPark) throw new Error("Native observation selection is closed.");
        const directories = [...selected].sort();
        if (directories.length > MAX_DIRECTORIES) {
            throw watchError("EWATCH_MANIFEST_CAPACITY", `Native watch union exceeds its directory capacity (${MAX_DIRECTORIES}).`);
        }
        return directories;
    }

    private async collectAndInstall(root: Root): Promise<void> {
        if (this.closed || this.retainForPark) throw watchError("EWATCH_CLOSED", "Native observation selection is closed.");
        const wasReady = root.observation.ready;
        root.observation = { ...root.observation, ready: false };
        for (const subscriber of root.subscribers) subscriber.onObservation({ ...root.observation, kind: "unknown" });
        const directories = await this.selectDirectories(root);
        if (wasReady && !root.observation.coverageLost
            && JSON.stringify(directories) === JSON.stringify(root.directories)) {
            root.observation = { ...root.observation, ready: true };
            for (const subscriber of root.subscribers) subscriber.onObservation({ ...root.observation, kind: "unknown" });
            return;
        }
        await this.installRoot(root, directories);
    }

    private async installRoot(root: Root, directories: string[]): Promise<void> {
        const entry = { rootId: root.rootId, canonicalRoot: root.canonicalRoot, directories };
        if (Buffer.byteLength(JSON.stringify(entry)) > MANIFEST_MAX_BYTES) {
            throw watchError(
                "EWATCH_MANIFEST_CAPACITY",
                `Native watch manifest for '${root.canonicalRoot}' exceeds the per-root byte capacity (${MANIFEST_MAX_BYTES} bytes).`,
            );
        }
        root.observation = { ...root.observation, ready: false };
        for (const subscriber of root.subscribers) subscriber.onObservation({ ...root.observation, kind: "unknown" });
        await this.request("watch.upsert", { root: entry }, response => {
            const observations = response.roots;
            if (!Array.isArray(observations)
                || !observations.some((value: unknown) => isRecord(value) && value.rootId === root.rootId)) {
                throw watchError("EWATCH_PROTOCOL", "Native watcher did not acknowledge the upserted root manifest.");
            }
            root.directories = directories;
            this.applySnapshots(response.roots, "installed");
        });
    }

    private async removeRoot(rootId: string): Promise<void> {
        await this.request("watch.remove", { rootId }, response => {
            if (!Array.isArray(response.roots)) {
                throw watchError("EWATCH_PROTOCOL", "Native watcher ACK for watch.remove has no root observations.");
            }
            this.onActivity();
        });
    }

    private acknowledge(root: Root, observed: Pick<SourceObservationSnapshot, "generation" | "dirtyEpoch">) {
        const current = () => this.roots.get(root.rootId) === root && root.observation.ready
            && root.observation.generation === observed.generation
            && root.observation.dirtyEpoch === observed.dirtyEpoch;
        if (!current()) return Promise.resolve({ accepted: false, observation: { ...root.observation } });
        return this.change(async () => {
            try {
                if (!current()) return { accepted: false, observation: { ...root.observation } };
                if (root.verifiedManifestGeneration !== observed.generation) {
                    // A directory can appear after enumeration but before its parent watch is
                    // installed. Recheck once after each replacement; subsequent changes are
                    // covered by the installed kernel watches and their dirty epochs.
                    const policy = this.singlePolicy(root);
                    const directories = await this.selectDirectories(root);
                    if (JSON.stringify(directories) !== JSON.stringify(root.directories)) {
                        root.observation = { ...root.observation, coverageLost: true, ready: false };
                        await this.collectAndInstall(root);
                        return { accepted: false, observation: { ...root.observation } };
                    }
                    if (!current()) return { accepted: false, observation: { ...root.observation } };
                    root.verifiedManifestGeneration = observed.generation;
                    if (policy && this.singlePolicy(root) === policy) root.verifiedManifestPolicy = policy;
                }
                const accepted = await this.requestParity(root, observed) && current() && !root.observation.coverageLost;
                if (accepted) root.acknowledgedEpoch = observed.dirtyEpoch;
                return { accepted, observation: { ...root.observation } };
            } catch (error) {
                this.report(root, error);
                throw error;
            }
        });
    }

    private async requestParity(root: Root, observed: Pick<SourceObservationSnapshot, "generation" | "dirtyEpoch">): Promise<boolean> {
        return this.request("watch.ack", {
            stage: "parity", roots: [{
                rootId: root.rootId, generation: observed.generation, dirtyEpoch: observed.dirtyEpoch,
                acknowledgedEpoch: root.acknowledgedEpoch, coverageLost: root.observation.coverageLost,
            }],
        }, response => {
            this.applySnapshots(response.roots, "parity");
            return response.accepted === true;
        });
    }

    private applySnapshots(values: unknown, stage: "installed" | "parity"): void {
        if (!Array.isArray(values)) throw new Error("Native watcher ACK has no root observations.");
        for (const value of values) {
            if (!isRecord(value) || typeof value.rootId !== "string") throw new Error("Invalid native watch root identity.");
            const root = this.roots.get(value.rootId);
            if (!root) throw new Error("Native watcher ACK refers to an unowned root.");
            const observation = watchSnapshot(value);
            if (observation.dirtyEpoch < root.observation.dirtyEpoch
                || observation.generation < root.observation.generation) {
                throw new Error("Native watch observation moved backwards.");
            }
            root.observation = { ...observation, ready: stage === "installed" || root.observation.ready };
            if (Number.isSafeInteger(value.acknowledgedEpoch)) root.acknowledgedEpoch = value.acknowledgedEpoch as number;
            if (stage === "installed") {
                root.verifiedManifestGeneration = 0;
                delete root.verifiedManifestPolicy;
                for (const subscriber of root.subscribers) subscriber.onObservation({ ...root.observation, kind: "unknown" });
            }
        }
        this.onActivity();
    }

    private request<T>(type: string, payload: Record<string, unknown>, apply: (reply: Record<string, unknown>) => T): Promise<T> {
        if (this.closed) return Promise.reject(new Error("Native source observation driver is closed."));
        const requestId = "watch-" + (++this.sequence);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(watchError("EWATCH_TIMEOUT", "Native watcher control request timed out."));
                this.onActivity();
            }, WATCH_CONTROL_TIMEOUT_MS);
            // The channel can deliver an ACK and a newer event in one read. Apply
            // the ACK in wire order, before yielding to the promise continuation.
            this.pending.set(requestId, { reject, timer, resolve: reply => {
                try { resolve(apply(reply)); } catch (error) { reject(error); }
            } });
            void this.channel.send(type, payload, requestId).catch(error => {
                const pending = this.pending.get(requestId);
                if (!pending) return;
                this.pending.delete(requestId); clearTimeout(timer);
                reject(error); this.onActivity();
            });
        });
    }

    private receive(frame: NativeFrame): void {
        const { type, payload, requestId } = frame.envelope;
        if (requestId && (type === "watch.ack" || type === "error")) {
            const pending = this.pending.get(requestId);
            if (!pending) return;
            this.pending.delete(requestId); clearTimeout(pending.timer);
            if (type === "error") {
                const code = typeof payload.code === "string" && payload.code.length > 0 ? payload.code : "EWATCH_INSTALL";
                pending.reject(watchError(code, String(payload.message ?? "Native watch request failed.")));
            }
            else pending.resolve(payload);
            this.onActivity(); return;
        }
        if (type !== "watch.event") return;
        const root = typeof payload.rootId === "string" ? this.roots.get(payload.rootId) : undefined;
        if (!root) return; // A queued event for a root not yet restored is carried by restore's current stamp.
        try {
            const observation = watchSnapshot(payload);
            if (observation.dirtyEpoch < root.observation.dirtyEpoch || observation.generation < root.observation.generation) {
                throw new Error("Native watch event moved backwards.");
            }
            const relativePath = typeof payload.relativePath === "string" ? payload.relativePath : undefined;
            if (relativePath !== undefined && (path.isAbsolute(relativePath)
                || relativePath.split("/").some(part => part === ".." || part === ""))) {
                throw new Error("Native watch event escaped its authorized root.");
            }
            // The broker keeps coverageLost set after installation until parity.
            // A known file write in that generation advances only the dirty epoch.
            const previous = root.observation;
            const pendingParity = previous.coverageLost && previous.generation === observation.generation
                && relativePath !== undefined && (payload.kind === "add" || payload.kind === "change" || payload.kind === "remove");
            const lostCoverage = observation.coverageLost && !pendingParity;
            root.observation = { ...observation, ready: previous.ready && !lostCoverage };
            const kind = ["add", "change", "unlink", "addDir", "unlinkDir", "unknown"].includes(String(payload.kind))
                ? payload.kind as SourceObservationEvent["kind"] : "unknown";
            for (const subscriber of root.subscribers) {
                if (relativePath && subscriber.shouldIgnorePath(path.join(root.canonicalRoot, relativePath))) {
                    // The native epoch still advanced. Its semantic owner must prove parity before park.
                    subscriber.onObservation({ ...root.observation, kind: "unknown" });
                } else subscriber.onObservation({ ...root.observation, relativePath, kind });
            }
            if (lostCoverage && root.policy && !root.refreshQueued && !this.retainForPark) {
                root.refreshQueued = true;
                void this.change(async () => {
                    root.refreshQueued = false;
                    // A successful install ahead of us already restored the watches.
                    if (!root.observation.ready && root.policy) await this.collectAndInstall(root);
                }).catch(error => this.report(root, error));
            }
            this.onActivity();
        } catch (error) { this.report(root, error); }
    }

    private report(root: Root, error: unknown): void {
        root.observation = { ...root.observation, coverageLost: true, ready: false };
        for (const subscriber of root.subscribers) subscriber.onError(error);
        this.onActivity();
    }

    exportState(): unknown {
        return { roots: [...this.roots.values()].map(root => {
            const policy = root.verifiedManifestPolicy;
            const verifiedPolicy = policy && this.singlePolicy(root) === policy && root.observation.ready
                && !root.observation.coverageLost && root.acknowledgedEpoch === root.observation.dirtyEpoch
                && root.verifiedManifestGeneration === root.observation.generation;
            return {
                rootId: root.rootId, canonicalRoot: root.canonicalRoot, directories: root.directories,
                observation: root.observation, acknowledgedEpoch: root.acknowledgedEpoch,
                ...(verifiedPolicy ? { manifestPolicyFingerprint: policy.fingerprint } : {}),
            };
        }) };
    }

    restoreState(value: unknown, currentWatches: unknown): void {
        if (this.roots.size || !isRecord(value) || !Array.isArray(value.roots) || !Array.isArray(currentWatches)) {
            throw new Error("Invalid native watch custody restore.");
        }
        if (Buffer.byteLength(JSON.stringify(value)) > RESTORE_STATE_MAX_BYTES) {
            throw watchError("EWATCH_RESTORE_CAPACITY", "Native watch restore exceeded its byte bound.");
        }
        const current = new Map(currentWatches.map(watch => {
            if (!isRecord(watch) || typeof watch.rootId !== "string") throw new Error("Invalid current native watch identity.");
            return [watch.rootId, watch] as const;
        }));
        for (const stored of value.roots) {
            if (!isRecord(stored) || typeof stored.canonicalRoot !== "string" || !path.isAbsolute(stored.canonicalRoot)
                || typeof stored.rootId !== "string" || !Array.isArray(stored.directories)
                || stored.rootId !== crypto.createHash("sha256").update(stored.canonicalRoot).digest("hex")
                || stored.directories.some(directory => typeof directory !== "string"
                    || path.isAbsolute(directory) || directory.split("/").includes(".."))) {
                throw new Error("Invalid restored native watch manifest.");
            }
            const live = current.get(stored.rootId);
            if (!live || this.roots.has(stored.rootId)) throw new Error("Native watch custody has no unique live root.");
            const observation = watchSnapshot(live);
            const saved = stored.observation;
            const fingerprint = stored.manifestPolicyFingerprint;
            const reusable = typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint)
                && isRecord(saved) && saved.ready === true && saved.coverageLost === false
                && saved.generation === observation.generation && saved.dirtyEpoch === observation.dirtyEpoch
                && stored.acknowledgedEpoch === observation.dirtyEpoch && live.acknowledgedEpoch === observation.dirtyEpoch
                && !observation.coverageLost;
            this.roots.set(stored.rootId, {
                rootId: stored.rootId, canonicalRoot: stored.canonicalRoot, directories: stored.directories as string[],
                observation,
                ...(reusable ? { restoredManifest: { generation: observation.generation, dirtyEpoch: observation.dirtyEpoch, fingerprint } } : {}),
                acknowledgedEpoch: Number.isSafeInteger(live.acknowledgedEpoch)
                    ? live.acknowledgedEpoch as number : (stored.acknowledgedEpoch as number),
                verifiedManifestGeneration: 0, subscribers: new Set(),
            });
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true; this.unsubscribe();
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer); pending.reject(new Error("Native source observation driver closed."));
        }
        this.pending.clear();
        for (const root of this.roots.values()) root.subscribers.clear();
        this.roots.clear();
    }
}
