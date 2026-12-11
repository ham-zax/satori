import { CancelledNotificationSchema, JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import {
    ProtocolErrorCode,
    type JSONRPCMessage,
    type MessageExtraInfo,
    type Transport,
} from "@modelcontextprotocol/server";
import type { Socket } from "node:net";
import {
    SHARED_RUNTIME_MAX_PENDING_REQUESTS,
    SHARED_RUNTIME_MESSAGE_MAX_BYTES,
} from "./shared-runtime-identity.js";

function requestKey(message: JSONRPCMessage): string | null {
    if (!("method" in message) || !("id" in message)) return null;
    return `${typeof message.id}:${String(message.id)}`;
}

function responseKey(message: JSONRPCMessage): string | null {
    if (
        !("id" in message)
        || (!("result" in message) && !("error" in message))
    ) {
        return null;
    }
    return `${typeof message.id}:${String(message.id)}`;
}

type PendingWrite = {
    bytes: number;
    completedRequest: string | null;
    resolve: () => void;
    reject: (error: Error) => void;
};

export class BoundedSocketTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
    private buffer = Buffer.alloc(0);
    private bufferedBytes = 0;
    private initialBytes?: Buffer;
    private readonly pendingRequests = new Set<string>();
    private readonly pendingWrites = new Set<PendingWrite>();
    private pendingWriteBytes = 0;
    private started = false;
    private closed = false;

    constructor(
        private readonly socket: Socket,
        private readonly onSocketClosed: () => void,
        initialBytes?: Buffer,
        private readonly maximumMessageBytes = SHARED_RUNTIME_MESSAGE_MAX_BYTES,
        private readonly maximumPendingRequests = SHARED_RUNTIME_MAX_PENDING_REQUESTS,
    ) {
        if (initialBytes && initialBytes.length > 0) {
            this.initialBytes = Buffer.from(initialBytes);
        }
    }

    async start(): Promise<void> {
        if (this.started) {
            throw new Error("Bounded socket transport is already started.");
        }
        this.started = true;
        this.socket.on("data", this.handleData);
        this.socket.on("error", this.handleError);
        this.socket.on("close", this.handleClose);
        if (this.initialBytes) {
            const initialBytes = this.initialBytes;
            this.initialBytes = undefined;
            this.handleData(initialBytes);
        }
        this.socket.resume();
    }

    async send(message: JSONRPCMessage): Promise<void> {
        if (this.closed || this.socket.destroyed) {
            const error = new Error("Shared runtime session transport is closed.");
            if (!this.closed) void this.close();
            throw error;
        }
        const completedRequest = responseKey(message);
        let serialized: string;
        try {
            serialized = `${JSON.stringify(message)}\n`;
            if (
                Buffer.byteLength(serialized) - 1 > this.maximumMessageBytes
                && completedRequest !== null
                && "id" in message
            ) {
                serialized = `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: {
                        code: ProtocolErrorCode.InternalError,
                        message: "Response exceeds size limit.",
                    },
                })}\n`;
            }
        } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
        const frameBytes = Buffer.byteLength(serialized) - 1;
        if (frameBytes > this.maximumMessageBytes) {
            const error = new Error(
                `Shared runtime outgoing JSON-RPC frame exceeds ${this.maximumMessageBytes} bytes.`,
            );
            this.fail(error);
            throw error;
        }
        const writeBytes = frameBytes + 1;
        const maximumPendingWriteBytes = this.maximumPendingRequests * (this.maximumMessageBytes + 1);
        if (
            this.pendingWrites.size >= this.maximumPendingRequests
            || this.pendingWriteBytes + writeBytes > maximumPendingWriteBytes
        ) {
            const error = new Error(
                `Shared runtime session exceeds its outgoing writes limit (${this.maximumPendingRequests}).`,
            );
            this.fail(error);
            throw error;
        }

        await new Promise<void>((resolve, reject) => {
            const write: PendingWrite = {
                bytes: writeBytes,
                completedRequest,
                resolve,
                reject,
            };
            this.pendingWrites.add(write);
            this.pendingWriteBytes += writeBytes;
            try {
                this.socket.write(serialized, (error) => {
                    if (!this.settleWrite(write, error ?? undefined)) return;
                    if (error) this.fail(error);
                });
            } catch (error) {
                const writeError = error instanceof Error ? error : new Error(String(error));
                this.settleWrite(write, writeError);
                this.fail(writeError);
            }
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.detach();
        if (!this.socket.destroyed) {
            this.socket.destroy();
        }
        this.onSocketClosed();
        this.onclose?.();
    }

    private readonly handleData = (chunk: Buffer): void => {
        if (this.closed) return;
        let offset = 0;
        while (offset < chunk.length && !this.closed) {
            const newline = chunk.indexOf(0x0a, offset);
            const end = newline < 0 ? chunk.length : newline;
            const segment = chunk.subarray(offset, end);
            if (this.bufferedBytes + segment.length > this.maximumMessageBytes) {
                this.fail(new Error(
                    `Shared runtime JSON-RPC frame exceeds ${this.maximumMessageBytes} bytes.`,
                ));
                return;
            }
            if (newline < 0) {
                this.appendFragment(segment);
                return;
            }
            if (this.bufferedBytes === 0) {
                this.processCompleteLine(segment);
            } else {
                this.appendFragment(segment);
                const line = this.buffer.subarray(0, this.bufferedBytes);
                this.buffer = Buffer.alloc(0);
                this.bufferedBytes = 0;
                this.processCompleteLine(line);
            }
            offset = newline + 1;
        }
    };

    private appendFragment(segment: Buffer): void {
        const size = this.bufferedBytes + segment.length;
        if (size > this.buffer.length) {
            // The frame limit is checked before appending. Grow geometrically so
            // fragmented frames do not recopy the pending prefix on every read.
            const capacity = Math.min(this.maximumMessageBytes, Math.max(size, this.buffer.length * 2));
            const buffer = Buffer.alloc(capacity);
            this.buffer.copy(buffer, 0, 0, this.bufferedBytes);
            this.buffer = buffer;
        }
        segment.copy(this.buffer, this.bufferedBytes);
        this.bufferedBytes = size;
    }

    private processCompleteLine(line: Buffer): void {
        const serialized = line.toString("utf8").replace(/\r$/, "");
        if (!serialized) return;
        try {
            const message = JSONRPCMessageSchema.parse(JSON.parse(serialized));
            if (!("id" in message) && "method" in message && message.method === "notifications/cancelled") {
                const cancelled = CancelledNotificationSchema.safeParse(message);
                if (cancelled.success) {
                    const id = cancelled.data.params.requestId;
                    // The protocol suppresses responses for cancelled requests.
                    this.pendingRequests.delete(`${typeof id}:${String(id)}`);
                }
            }
            const pendingRequest = requestKey(message);
            if (pendingRequest !== null) {
                if (
                    this.pendingRequests.has(pendingRequest)
                    || this.pendingRequests.size >= this.maximumPendingRequests
                ) {
                    this.fail(new Error(
                        `Shared runtime session exceeds ${this.maximumPendingRequests} pending requests.`,
                    ));
                    return;
                }
                this.pendingRequests.add(pendingRequest);
            }
            this.onmessage?.(message);
        } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
        }
    }

    private readonly handleError = (error: Error): void => {
        this.onerror?.(error);
    };

    private readonly handleClose = (): void => {
        if (this.closed) return;
        this.closed = true;
        this.detach();
        this.onSocketClosed();
        this.onclose?.();
    };

    private fail(error: Error): void {
        this.onerror?.(error);
        void this.close();
    }

    private detach(): void {
        this.socket.off("data", this.handleData);
        this.socket.off("error", this.handleError);
        this.socket.off("close", this.handleClose);
        this.buffer = Buffer.alloc(0);
        this.bufferedBytes = 0;
        this.initialBytes = undefined;
        this.pendingRequests.clear();
        this.rejectPendingWrites(new Error("Shared runtime session transport is closed."));
    }

    private settleWrite(write: PendingWrite, error?: Error): boolean {
        if (!this.pendingWrites.delete(write)) return false;
        this.pendingWriteBytes -= write.bytes;
        if (error) {
            write.reject(error);
        } else {
            if (write.completedRequest !== null) {
                this.pendingRequests.delete(write.completedRequest);
            }
            write.resolve();
        }
        return true;
    }

    private rejectPendingWrites(error: Error): void {
        for (const write of this.pendingWrites) {
            this.settleWrite(write, error);
        }
    }
}
