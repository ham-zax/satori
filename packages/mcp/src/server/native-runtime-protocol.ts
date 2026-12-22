import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION } from "@satori-code/core/runtime-contract";
import { MAX_RESULT_SET_CHECKPOINT_BYTES } from "../core/search-result-set-cache.js";
import { SHARED_RUNTIME_MESSAGE_MAX_BYTES } from "./shared-runtime-identity.js";

export const NATIVE_CONTROL_MAX_HEADER_BYTES = SHARED_RUNTIME_MESSAGE_MAX_BYTES + 64 * 1024;
export const NATIVE_CONTROL_MAX_METADATA_BYTES = 64 * 1024;
export const NATIVE_CONTROL_MAX_WATCH_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const NATIVE_CONTROL_TYPES = new Set([
    "engine.ready", "engine.plan", "engine.shutdown", "session.open", "session.restore", "session.ready", "session.message",
    "session.close", "session.settled", "error", "prepare_hibernate", "hibernate_prepared", "commit_hibernate",
    "abort_hibernate", "hibernate_committed", "restore_checkpoint", "restored", "watch.replace", "watch.upsert", "watch.remove",
    "watch.event", "watch.ack",
]);

export type NativeEnvelope = {
    protocolVersion: number;
    engineEpoch: number;
    requestId: string | null;
    type: string;
    payload: Record<string, unknown>;
};
export type NativeFrame = { envelope: NativeEnvelope; body?: Buffer };

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateNativeEnvelope(value: unknown, epoch?: number): NativeEnvelope {
    if (!record(value)
        || value.protocolVersion !== SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION
        || !Number.isSafeInteger(value.engineEpoch) || (value.engineEpoch as number) <= 0
        || (epoch !== undefined && value.engineEpoch !== epoch)
        || (value.requestId !== null && (typeof value.requestId !== "string"
            || value.requestId.length === 0 || value.requestId.length > 128))
        || typeof value.type !== "string" || !NATIVE_CONTROL_TYPES.has(value.type)
        || !record(value.payload)) {
        throw new Error("Invalid native control envelope, protocol version or engine epoch.");
    }
    return value as NativeEnvelope;
}

function checkpointByteLength(envelope: NativeEnvelope): number | undefined {
    if (envelope.type !== "restore_checkpoint" && envelope.type !== "hibernate_prepared") return undefined;
    const checkpoint = envelope.type === "hibernate_prepared" ? envelope.payload.checkpoint : envelope.payload;
    if (!record(checkpoint) || !Number.isSafeInteger(checkpoint.byteLength)
        || (checkpoint.byteLength as number) < 0
        || (checkpoint.byteLength as number) > MAX_RESULT_SET_CHECKPOINT_BYTES) {
        throw new Error("Native checkpoint body length exceeds its bound or is invalid.");
    }
    return checkpoint.byteLength as number;
}

function headerLimitForType(type: string): number {
    if (type === "session.message" || type === "session.settled") {
        return NATIVE_CONTROL_MAX_HEADER_BYTES;
    }
    if (
        type === "watch.replace"
        || type === "watch.upsert"
        || type === "watch.remove"
        || type === "watch.ack"
        || type === "hibernate_prepared"
        || type === "restore_checkpoint"
    ) {
        return NATIVE_CONTROL_MAX_WATCH_PAYLOAD_BYTES;
    }
    return NATIVE_CONTROL_MAX_METADATA_BYTES;
}

export function encodeNativeHeader(value: unknown): Buffer {
    const envelope = validateNativeEnvelope(value);
    checkpointByteLength(envelope);
    const header = Buffer.from(JSON.stringify(envelope) + "\n", "utf8");
    const limit = headerLimitForType(envelope.type);
    if (header.length - 1 > limit) throw new Error("Native control header exceeded its byte limit.");
    return header;
}

/** Incremental line/raw-body decoder. Never concatenates or JSON-escapes checkpoint bodies. */
export class NativeFrameDecoder {
    private headerChunks: Buffer[] = [];
    private headerBytes = 0;
    private pending: { envelope: NativeEnvelope; body: Buffer; written: number } | null = null;
    private failed = false;
    private readonly maxHeaderBytes: number;
    private readonly utf8 = new TextDecoder("utf-8", { fatal: true });

    constructor(private readonly epoch: number, options: { maxHeaderBytes?: number } = {}) {
        this.maxHeaderBytes = options.maxHeaderBytes ?? NATIVE_CONTROL_MAX_HEADER_BYTES;
    }

    get bufferedBytes(): number {
        return this.headerBytes + (this.pending?.body.length ?? 0);
    }

    push(chunk: Buffer): NativeFrame[] {
        if (this.failed) throw new Error("Native control decoder is closed after a framing error.");
        try {
            return this.consume(chunk);
        } catch (error) {
            this.failed = true;
            this.headerChunks = [];
            this.headerBytes = 0;
            this.pending = null;
            throw error;
        }
    }

    private consume(chunk: Buffer): NativeFrame[] {
        const frames: NativeFrame[] = [];
        let offset = 0;
        while (offset < chunk.length) {
            if (this.pending) {
                const count = Math.min(chunk.length - offset, this.pending.body.length - this.pending.written);
                chunk.copy(this.pending.body, this.pending.written, offset, offset + count);
                this.pending.written += count;
                offset += count;
                if (this.pending.written === this.pending.body.length) {
                    frames.push({ envelope: this.pending.envelope, body: this.pending.body });
                    this.pending = null;
                }
                continue;
            }
            const newline = chunk.indexOf(10, offset);
            const end = newline < 0 ? chunk.length : newline;
            const segment = chunk.subarray(offset, end);
            if (this.headerBytes + segment.length > this.maxHeaderBytes) {
                throw new Error("Native control header exceeded its byte limit.");
            }
            if (segment.length) {
                this.headerChunks.push(Buffer.from(segment));
                this.headerBytes += segment.length;
            }
            offset = newline < 0 ? chunk.length : newline + 1;
            if (newline < 0) break;
            if (this.headerBytes === 0) throw new Error("Empty native control header.");
            const serialized = this.headerChunks.length === 1
                ? this.headerChunks[0]! : Buffer.concat(this.headerChunks, this.headerBytes);
            const headerBytes = this.headerBytes;
            this.headerChunks = [];
            this.headerBytes = 0;
            const envelope = validateNativeEnvelope(JSON.parse(this.utf8.decode(serialized)), this.epoch);
            if (headerBytes > headerLimitForType(envelope.type)) {
                throw new Error("Native control metadata header exceeded its byte limit.");
            }
            const bodyLength = checkpointByteLength(envelope);
            if (bodyLength === undefined) frames.push({ envelope });
            else if (bodyLength === 0) frames.push({ envelope, body: Buffer.alloc(0) });
            else this.pending = { envelope, body: Buffer.allocUnsafe(bodyLength), written: 0 };
        }
        return frames;
    }

    finish(): void {
        if (this.failed || this.pending || this.headerBytes !== 0) {
            throw new Error("Native control channel ended with a truncated frame.");
        }
    }
}
