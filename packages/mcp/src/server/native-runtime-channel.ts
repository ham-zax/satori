import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION } from "@satori-code/core/runtime-contract";
import { NativeFrameDecoder, encodeNativeHeader, type NativeFrame } from "./native-runtime-protocol.js";

const MAX_PENDING_WRITE_BYTES = 32 * 1024 * 1024;
type PendingWrite = { bytes: number; reject(error: Error): void };

/** One inherited private fd; all engine sessions share its bounded write accountant. */
export class NativeRuntimeChannel extends EventEmitter {
    private readonly decoder: NativeFrameDecoder;
    private readonly writes = new Set<PendingWrite>();
    private writeBytes = 0;
    private closed = false;

    constructor(private readonly socket: Socket, readonly epoch: number) {
        super();
        this.decoder = new NativeFrameDecoder(epoch);
        socket.on("data", (chunk: Buffer) => {
            try {
                for (const frame of this.decoder.push(chunk)) this.emit("frame", frame);
            } catch (error) { this.fail(error); }
        });
        socket.on("end", () => {
            try { this.decoder.finish(); } catch (error) { this.fail(error); }
        });
        socket.on("error", error => this.fail(error));
        socket.on("close", () => {
            if (!this.closed) this.fail(new Error("Native broker control channel closed."));
            this.emit("close");
        });
    }

    get pendingWriteBytes(): number { return this.writeBytes; }
    get partialBytes(): number { return this.decoder.bufferedBytes; }

    send(type: string, payload: Record<string, unknown>, requestId: string | null = null, body?: Buffer): Promise<void> {
        if (this.closed) return Promise.reject(new Error("Native control channel is closed."));
        let header: Buffer;
        try {
            header = encodeNativeHeader({
                protocolVersion: SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION,
                engineEpoch: this.epoch, requestId, type, payload,
            });
            const checkpoint = type === "hibernate_prepared" ? payload.checkpoint : payload;
            const rawType = type === "hibernate_prepared" || type === "restore_checkpoint";
            if (rawType && (!body || !checkpoint || typeof checkpoint !== "object"
                || !("byteLength" in checkpoint) || checkpoint.byteLength !== body.length)) {
                throw new Error("Native checkpoint bytes do not match its declared body length.");
            }
            if (!rawType && body !== undefined) throw new Error("Unexpected native control body.");
        } catch (error) {
            return Promise.reject(error);
        }
        const bytes = header.length + (body?.length ?? 0);
        if (this.writeBytes + bytes > MAX_PENDING_WRITE_BYTES) {
            const error = new Error("Native control output exceeded its aggregate byte bound.");
            this.fail(error);
            return Promise.reject(error);
        }
        return new Promise<void>((resolve, reject) => {
            const pending: PendingWrite = { bytes, reject };
            this.writes.add(pending);
            this.writeBytes += bytes;
            const complete = (error?: Error | null) => {
                if (!this.writes.delete(pending)) return;
                this.writeBytes -= bytes;
                if (error) reject(error); else resolve();
            };
            try {
                this.socket.cork();
                if (body) {
                    this.socket.write(header);
                    this.socket.write(body, complete);
                } else this.socket.write(header, complete);
            } catch (error) {
                complete(error instanceof Error ? error : new Error(String(error)));
                this.fail(error);
            } finally { this.socket.uncork(); }
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        const error = new Error("Native control channel closed.");
        for (const pending of this.writes) pending.reject(error);
        this.writes.clear();
        this.writeBytes = 0;
        this.socket.destroy();
    }

    private fail(value: unknown): void {
        if (this.closed) return;
        const error = value instanceof Error ? value : new Error(String(value));
        this.close();
        this.emit("failure", error);
    }

    onFrame(listener: (frame: NativeFrame) => void): () => void {
        this.on("frame", listener);
        return () => this.off("frame", listener);
    }
}
