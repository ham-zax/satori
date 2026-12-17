import {
    DIAGNOSTIC_OFFSETS,
    DIAGNOSTIC_STRUCT_SIZE,
    RawSemanticDiagnostic,
    RawSemanticResult,
    ReceiverBindingKind,
    SemanticDecision,
    SemanticStrategy,
    RESULT_STRUCT_SIZE,
    STRUCT_OFFSETS,
    TargetKind,
} from './wasm-types';
import { loadSemanticEngine, type NativeSemanticEngine } from './wasm-loader';

function allocateBytes(native: NativeSemanticEngine, bytes: Uint8Array): number {
    const ptr = native._malloc(bytes.length + 1);
    if (ptr === 0) {
        throw new Error('Out of memory allocating buffer in WASM runtime');
    }
    try {
        native.HEAPU8.set(bytes, ptr);
        native.HEAPU8[ptr + bytes.length] = 0;
        return ptr;
    } catch (error) {
        // Ownership transfers to the caller only after the copy completes.
        native._free(ptr);
        throw error;
    }
}

function freePtr(native: NativeSemanticEngine, ptr: number): void {
    if (ptr !== 0) {
        native._free(ptr);
    }
}

export class WasmSemanticSession {
    private isDestroyed = false;

    constructor(
        private readonly native: NativeSemanticEngine,
        private readonly handle: number,
    ) {}

    get handleId(): number {
        return this.handle;
    }

    addSource(filePath: string, source: string): void {
        this.assertNotDestroyed();
        const pathBytes = Buffer.from(filePath, 'utf8');
        const srcBytes = Buffer.from(source, 'utf8');

        let pathPtr = 0;
        let srcPtr = 0;
        try {
            pathPtr = allocateBytes(this.native, pathBytes);
            srcPtr = allocateBytes(this.native, srcBytes);
            const rc = this.native._satori_semantic_add_source(
                this.handle,
                pathPtr,
                pathBytes.length,
                srcPtr,
                srcBytes.length,
            );
            if (rc !== 0) {
                const errPtr = this.native._satori_semantic_last_error(this.handle);
                const errMsg = this.native.UTF8ToString(errPtr) || `addSource failed with code ${rc}`;
                throw new Error(errMsg);
            }
        } finally {
            freePtr(this.native, pathPtr);
            freePtr(this.native, srcPtr);
        }
    }

    addAuxiliary(role: string, filePath: string, source: string): void {
        this.assertNotDestroyed();
        const roleBytes = Buffer.from(role, 'utf8');
        const pathBytes = Buffer.from(filePath, 'utf8');
        const srcBytes = Buffer.from(source, 'utf8');

        let rolePtr = 0;
        let pathPtr = 0;
        let srcPtr = 0;
        try {
            rolePtr = allocateBytes(this.native, roleBytes);
            pathPtr = allocateBytes(this.native, pathBytes);
            srcPtr = allocateBytes(this.native, srcBytes);
            const rc = this.native._satori_semantic_add_auxiliary(
                this.handle,
                rolePtr,
                roleBytes.length,
                pathPtr,
                pathBytes.length,
                srcPtr,
                srcBytes.length,
            );
            if (rc !== 0) {
                const errPtr = this.native._satori_semantic_last_error(this.handle);
                const errMsg = this.native.UTF8ToString(errPtr) || `addAuxiliary failed with code ${rc}`;
                throw new Error(errMsg);
            }
        } finally {
            freePtr(this.native, rolePtr);
            freePtr(this.native, pathPtr);
            freePtr(this.native, srcPtr);
        }
    }

    async prepare(): Promise<void> {
        this.assertNotDestroyed();
        const rc = await this.native._satori_semantic_prepare(this.handle);
        if (rc !== 0) {
            const errPtr = this.native._satori_semantic_last_error(this.handle);
            const errMsg = this.native.UTF8ToString(errPtr) || `prepare failed with code ${rc}`;
            throw new Error(errMsg);
        }
    }

    async resolve(): Promise<RawSemanticResult[]> {
        this.assertNotDestroyed();
        const rc = await this.native._satori_semantic_resolve(this.handle);
        if (rc !== 0) {
            const errPtr = this.native._satori_semantic_last_error(this.handle);
            const errMsg = this.native.UTF8ToString(errPtr) || `resolve failed with code ${rc}`;
            throw new Error(errMsg);
        }

        const count = this.native._satori_semantic_relationship_count(this.handle);
        if (count === 0) return [];

        const resultsPtr = this.native._satori_semantic_relationships(this.handle);
        const strTablePtr = this.native._satori_semantic_string_table(this.handle, 0);

        return decodeResults(this.native, count, resultsPtr, strTablePtr);
    }

    diagnostics(): RawSemanticDiagnostic[] {
        this.assertNotDestroyed();
        const count = this.native._satori_semantic_diagnostic_count(this.handle);
        if (count === 0) return [];

        const diagnosticsPtr = this.native._satori_semantic_diagnostics(this.handle);
        const strTablePtr = this.native._satori_semantic_string_table(this.handle, 0);

        return decodeDiagnostics(this.native, count, diagnosticsPtr, strTablePtr);
    }

    destroy(): void {
        if (!this.isDestroyed) {
            this.native._satori_semantic_free(this.handle);
            this.isDestroyed = true;
        }
    }

    private assertNotDestroyed(): void {
        if (this.isDestroyed) {
            throw new Error(`Semantic session ${this.handle} is already destroyed`);
        }
    }
}

export class WasmSemanticEngine {
    constructor(private readonly native: NativeSemanticEngine) {}

    static async create(): Promise<WasmSemanticEngine> {
        const native = await loadSemanticEngine();
        return new WasmSemanticEngine(native);
    }

    async createSession(language: string): Promise<WasmSemanticSession> {
        const langBytes = Buffer.from(language, 'utf8');
        const langPtr = allocateBytes(this.native, langBytes);
        const outHandlePtr = this.native._malloc(4);
        if (outHandlePtr === 0) {
            freePtr(this.native, langPtr);
            throw new Error('Out of memory allocating handle pointer in WASM');
        }

        try {
            const rc = this.native._satori_semantic_create(langPtr, langBytes.length, outHandlePtr);
            if (rc !== 0) {
                const errPtr = this.native._satori_semantic_global_last_error_message();
                const errMsg = this.native.UTF8ToString(errPtr) || `createSession failed with code ${rc}`;
                throw new Error(errMsg);
            }

            const handle = this.native.getValue(outHandlePtr, 'i32');
            return new WasmSemanticSession(this.native, handle);
        } finally {
            freePtr(this.native, langPtr);
            freePtr(this.native, outHandlePtr);
        }
    }
}

export function decodeResults(
    memory: Pick<NativeSemanticEngine, 'getValue' | 'UTF8ToString'>,
    count: number, resultsPtr: number, strTablePtr: number,
): RawSemanticResult[] {
    const results: RawSemanticResult[] = [];

    for (let i = 0; i < count; i++) {
        const offset = resultsPtr + i * RESULT_STRUCT_SIZE;

        const srcFileOff = memory.getValue(offset + STRUCT_OFFSETS.SOURCE_FILE_OFFSET, 'i32');
        const srcFileLen = memory.getValue(offset + STRUCT_OFFSETS.SOURCE_FILE_LENGTH, 'i32');
        const callStart = memory.getValue(offset + STRUCT_OFFSETS.CALL_START_BYTE, 'i32');
        const callEnd = memory.getValue(offset + STRUCT_OFFSETS.CALL_END_BYTE, 'i32');

        const tgtFileOff = memory.getValue(offset + STRUCT_OFFSETS.TARGET_FILE_OFFSET, 'i32');
        const tgtFileLen = memory.getValue(offset + STRUCT_OFFSETS.TARGET_FILE_LENGTH, 'i32');
        const tgtNameOff = memory.getValue(offset + STRUCT_OFFSETS.TARGET_NAME_OFFSET, 'i32');
        const tgtNameLen = memory.getValue(offset + STRUCT_OFFSETS.TARGET_NAME_LENGTH, 'i32');
        const tgtStart = memory.getValue(offset + STRUCT_OFFSETS.TARGET_START_BYTE, 'i32');
        const tgtEnd = memory.getValue(offset + STRUCT_OFFSETS.TARGET_END_BYTE, 'i32');

        const recvTypeOff = memory.getValue(offset + STRUCT_OFFSETS.RECEIVER_TYPE_OFFSET, 'i32');
        const recvTypeLen = memory.getValue(offset + STRUCT_OFFSETS.RECEIVER_TYPE_LENGTH, 'i32');
        const impPathOff = memory.getValue(offset + STRUCT_OFFSETS.IMPORT_PATH_OFFSET, 'i32');
        const impPathLen = memory.getValue(offset + STRUCT_OFFSETS.IMPORT_PATH_LENGTH, 'i32');

        const recvBindingKind = memory.getValue(offset + STRUCT_OFFSETS.RECEIVER_BINDING_KIND, 'i8') as ReceiverBindingKind;
        const targetKind = memory.getValue(offset + STRUCT_OFFSETS.TARGET_KIND, 'i8') as TargetKind;
        const decision = memory.getValue(offset + STRUCT_OFFSETS.DECISION, 'i8') as SemanticDecision;
        const strategy = memory.getValue(offset + STRUCT_OFFSETS.STRATEGY, 'i8') as SemanticStrategy;
        const confidence = memory.getValue(offset + STRUCT_OFFSETS.CONFIDENCE, 'float');

        const sourceFile = srcFileLen > 0 ? memory.UTF8ToString(strTablePtr + srcFileOff) : '';
        const targetFile = tgtFileLen > 0 ? memory.UTF8ToString(strTablePtr + tgtFileOff) : undefined;
        const targetName = tgtNameLen > 0 ? memory.UTF8ToString(strTablePtr + tgtNameOff) : undefined;
        const receiverType = recvTypeLen > 0 ? memory.UTF8ToString(strTablePtr + recvTypeOff) : undefined;
        const importPath = impPathLen > 0 ? memory.UTF8ToString(strTablePtr + impPathOff) : undefined;

        results.push({
            sourceFile,
            callStartByte: callStart,
            callEndByte: callEnd,
            targetFile,
            targetName,
            targetStartByte: tgtEnd > tgtStart ? tgtStart : undefined,
            targetEndByte: tgtEnd > tgtStart ? tgtEnd : undefined,
            receiverType,
            importPath,
            receiverBindingKind: recvBindingKind,
            targetKind,
            decision,
            strategy,
            confidence,
        });
    }

    return results;
}

export function decodeDiagnostics(
    memory: Pick<NativeSemanticEngine, 'getValue' | 'UTF8ToString'>,
    count: number, diagnosticsPtr: number, strTablePtr: number,
): RawSemanticDiagnostic[] {
    const diagnostics: RawSemanticDiagnostic[] = [];

    for (let i = 0; i < count; i++) {
        const offset = diagnosticsPtr + i * DIAGNOSTIC_STRUCT_SIZE;

        const messageOff = memory.getValue(offset + DIAGNOSTIC_OFFSETS.MESSAGE_OFFSET, 'i32');
        const messageLen = memory.getValue(offset + DIAGNOSTIC_OFFSETS.MESSAGE_LENGTH, 'i32');
        const fileOff = memory.getValue(offset + DIAGNOSTIC_OFFSETS.FILE_OFFSET, 'i32');
        const fileLen = memory.getValue(offset + DIAGNOSTIC_OFFSETS.FILE_LENGTH, 'i32');
        const spanStart = memory.getValue(offset + DIAGNOSTIC_OFFSETS.SPAN_START_BYTE, 'i32');
        const spanEnd = memory.getValue(offset + DIAGNOSTIC_OFFSETS.SPAN_END_BYTE, 'i32');
        const severity = memory.getValue(offset + DIAGNOSTIC_OFFSETS.SEVERITY, 'i8');
        const code = memory.getValue(offset + DIAGNOSTIC_OFFSETS.CODE, 'i8');

        diagnostics.push({
            message: messageLen > 0 ? memory.UTF8ToString(strTablePtr + messageOff) : '',
            file: fileLen > 0 ? memory.UTF8ToString(strTablePtr + fileOff) : '',
            spanStartByte: spanStart,
            spanEndByte: spanEnd,
            severity,
            code,
        });
    }

    return diagnostics;
}
