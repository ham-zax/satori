import { isDeepStrictEqual } from "node:util";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { Server, type JSONRPCMessage, type MessageExtraInfo, type Transport } from "@modelcontextprotocol/server";
import { SHARED_RUNTIME_MESSAGE_MAX_BYTES } from "./shared-runtime-identity.js";
import type { NativeRuntimeChannel } from "./native-runtime-channel.js";

type RequestHandler = ReturnType<Server["_wrapHandler"]>;

export class NativeSessionServer extends Server {
    protected override _wrapHandler(method: string, handler: RequestHandler): RequestHandler {
        const wrapped = super._wrapHandler(method, handler);
        return (request, context) => {
            const transport = this.transport;
            return transport instanceof NativeSessionTransport
                ? transport.runRequest(request.id, context.mcpReq.signal, () => wrapped(request, context))
                : wrapped(request, context);
        };
    }
}

type PendingRequest = {
    token: string;
    drained: boolean;
    removeAbortListener?: () => void;
};

export type NativeInitialization = {
    request: unknown; response: unknown; initialized: unknown | null;
} | null;

/** The SDK, including modern request-carried negotiation, stays inside the engine. */
export class NativeSessionTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
    private started = false;
    private closed = false;
    private readonly requests = new Map<string | number, PendingRequest>();
    private replay: {
        id: string | number; expected: JSONRPCMessage;
        resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout;
    } | null = null;

    constructor(
        readonly sessionId: string,
        private readonly channel: Pick<NativeRuntimeChannel, "send">,
        private readonly onClosed: () => void,
    ) {}

    async start(): Promise<void> {
        if (this.started) throw new Error("Native session transport already started.");
        this.started = true;
    }

    receive(value: unknown, requestToken?: unknown): void {
        if (this.closed || !this.started) throw new Error("Native session transport is not open.");
        const message = JSONRPCMessageSchema.parse(value);
        if ("id" in message && "method" in message) {
            if (typeof requestToken !== "string" || !/^[a-f0-9]{48}$/.test(requestToken)) {
                throw new Error("Invalid native request token.");
            }
            if (this.requests.has(message.id)) throw new Error("Native request ID is already pending.");
            this.requests.set(message.id, { token: requestToken, drained: false });
        } else if (requestToken !== undefined) {
            throw new Error("Unexpected native request token.");
        }
        this.onmessage?.(message);
    }

    async runRequest<T>(id: string | number, signal: AbortSignal, handler: () => Promise<T>): Promise<T> {
        const request = this.requests.get(id);
        if (!request) return handler(); // A private initialization replay has no broker ledger entry.
        const reportCancellation = () => {
            if (!request.drained || !signal.aborted || this.requests.get(id) !== request) return;
            this.releaseRequest(id);
            // The SDK suppresses its JSON-RPC response after abort. The broker needs the handler's completion.
            void this.channel.send("session.settled", {
                sessionId: this.sessionId, requestId: id, requestToken: request.token, reason: "cancelled",
            }).catch(error => {
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
                return this.close();
            });
        };
        signal.addEventListener("abort", reportCancellation, { once: true });
        request.removeAbortListener = () => signal.removeEventListener("abort", reportCancellation);
        try {
            return await handler();
        } finally {
            request.drained = true;
            reportCancellation();
        }
    }

    private releaseRequest(id: string | number): void {
        this.requests.get(id)?.removeAbortListener?.();
        this.requests.delete(id);
    }

    async send(message: JSONRPCMessage): Promise<void> {
        if (this.closed) throw new Error("Native session transport is closed.");
        if (this.replay && "id" in message && !("method" in message) && message.id === this.replay.id) {
            const replay = this.replay; this.replay = null; clearTimeout(replay.timer);
            if (!isDeepStrictEqual(message, replay.expected)) {
                const error = new Error("Restored MCP initialization differs from the original negotiation.");
                replay.reject(error); throw error;
            }
            replay.resolve(); return;
        }
        let bounded = message;
        if (Buffer.byteLength(JSON.stringify(message)) > SHARED_RUNTIME_MESSAGE_MAX_BYTES) {
            if ("id" in message && !("method" in message)) {
                bounded = { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Response exceeds size limit." } };
            } else throw new Error("Native session message exceeds the byte limit.");
        }
        if ("id" in message && message.id !== undefined && !("method" in message)) this.releaseRequest(message.id);
        await this.channel.send("session.message", { sessionId: this.sessionId, message: bounded });
    }

    async restoreInitialization(value: NativeInitialization): Promise<void> {
        if (value === null) return; // Modern SDK requests negotiate on their own carried protocol metadata.
        if (!value || typeof value !== "object" || this.replay) throw new Error("Invalid MCP initialization replay.");
        const request = JSONRPCMessageSchema.parse(value.request);
        const response = JSONRPCMessageSchema.parse(value.response);
        if (!("method" in request) || request.method !== "initialize" || !("id" in request)
            || !("id" in response) || !("result" in response) || response.id !== request.id) {
            throw new Error("MCP initialization transcript is not a successful matched exchange.");
        }
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.replay = null; reject(new Error("Restored MCP initialization timed out."));
            }, 10_000);
            this.replay = { id: request.id, expected: response, resolve, reject, timer };
            try { this.onmessage?.(request); } catch (error) {
                this.replay = null; clearTimeout(timer); reject(error);
            }
        });
        if (value.initialized !== null) {
            const notification = JSONRPCMessageSchema.parse(value.initialized);
            if (!("method" in notification) || notification.method !== "notifications/initialized" || "id" in notification) {
                throw new Error("Invalid MCP initialized notification.");
            }
            this.receive(notification);
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        for (const id of this.requests.keys()) this.releaseRequest(id);
        if (this.replay) {
            clearTimeout(this.replay.timer); this.replay.reject(new Error("MCP session closed during restore.")); this.replay = null;
        }
        this.onclose?.();
        this.onClosed();
    }
}
