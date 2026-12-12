import test from 'node:test';
import assert from 'node:assert/strict';
import { assertExecutionPolicyAllowsRuntime } from '../config.js';

test('offline profile accepts only Potion with LanceDB', () => {
    assert.doesNotThrow(() => assertExecutionPolicyAllowsRuntime({
        executionProfile: 'offline',
        encoderProvider: 'Potion',
        vectorStoreProvider: 'LanceDB',
    }));

    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'offline',
            encoderProvider: 'VoyageAI' as unknown as 'Potion',
            vectorStoreProvider: 'LanceDB',
        }),
        /Unsupported EMBEDDING_PROVIDER/,
    );
    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'offline',
            encoderProvider: 'Potion',
            vectorStoreProvider: 'Milvus' as unknown as 'LanceDB',
        }),
        /Unsupported VECTOR_STORE_PROVIDER/,
    );
    assert.throws(
        () => assertExecutionPolicyAllowsRuntime({
            executionProfile: 'connected' as unknown as 'offline',
            encoderProvider: 'Potion',
            vectorStoreProvider: 'LanceDB',
        }),
        /Unsupported SATORI_RUNTIME_PROFILE/,
    );
});
