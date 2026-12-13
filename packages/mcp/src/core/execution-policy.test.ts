import test from 'node:test';
import assert from 'node:assert/strict';
import { assertExecutionPolicyAllowsRuntime } from '../config.js';

test('offline profile accepts only Potion with Native', () => {
    assert.doesNotThrow(() => assertExecutionPolicyAllowsRuntime({
        executionProfile: 'offline',
        encoderProvider: 'Potion',
        vectorStoreProvider: 'Native',
    }));

    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'offline',
            encoderProvider: 'VoyageAI' as unknown as 'Potion',
            vectorStoreProvider: 'Native',
        }),
        /Unsupported EMBEDDING_PROVIDER/,
    );
    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'offline',
            encoderProvider: 'Potion',
            vectorStoreProvider: 'Milvus' as unknown as 'Native',
        }),
        /Unsupported VECTOR_STORE_PROVIDER/,
    );
    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'connected' as unknown as 'offline',
            encoderProvider: 'Potion',
            vectorStoreProvider: 'Native',
        }),
        /Unsupported SATORI_RUNTIME_PROFILE/,
    );
});
