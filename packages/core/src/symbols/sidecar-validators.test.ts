import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MAX_PYTHON_FLOW_HOPS,
    NATIVE_PYTHON_PROVIDER_ID,
    NATIVE_PYTHON_PROVIDER_VERSION,
} from '../relationships/resolution';
import { isCanonicalResolutionClaim } from '../relationships/resolution-claim-validation';
import { isResolutionClaim } from './sidecar-validators';

function claim(providerId: string, providerVersion: string, flowHops: number) {
    return {
        providerId,
        providerVersion,
        environmentConfigId: 'fixture-environment',
        sourceFile: 'src/app.ts',
        callSpan: {
            startLine: 1,
            endLine: 1,
            startColumn: 1,
            endColumn: 5,
            startByte: 0,
            endByte: 4,
        },
        observation: {
            kind: 'call',
            calleeName: 'fixture',
            calleeText: 'fixture',
            construct: 'direct_call',
            candidates: [],
        },
        decision: 'unresolved',
        relationshipType: 'REFERENCES',
        resolutionAuthority: 'unresolved',
        proofSteps: [{ kind: 'call_site', subject: 'fixture()' }],
        dependencyKeys: ['fixture-dependency'],
        flowHops,
    };
}

test('generic resolution claim validation does not apply the Python-native hop bound', () => {
    assert.equal(
        isResolutionClaim(claim('fixture-typescript-provider', 'v1', MAX_PYTHON_FLOW_HOPS + 10)),
        true,
    );
});

test('Python-native resolution claims retain their bounded-flow safety limit at the sidecar boundary', () => {
    const overLimit = claim(
        NATIVE_PYTHON_PROVIDER_ID,
        NATIVE_PYTHON_PROVIDER_VERSION,
        MAX_PYTHON_FLOW_HOPS + 1,
    );
    assert.equal(isCanonicalResolutionClaim(overLimit), true);
    assert.equal(isResolutionClaim(overLimit), false);

    assert.equal(
        isResolutionClaim(claim(
            NATIVE_PYTHON_PROVIDER_ID,
            NATIVE_PYTHON_PROVIDER_VERSION,
            MAX_PYTHON_FLOW_HOPS,
        )),
        true,
    );
    assert.equal(
        isResolutionClaim(claim(
            NATIVE_PYTHON_PROVIDER_ID,
            NATIVE_PYTHON_PROVIDER_VERSION,
            MAX_PYTHON_FLOW_HOPS + 1,
        )),
        false,
    );
});

test('resolution records keep separate key sets for claims, observations, candidates and proof steps', () => {
    const base = claim('fixture', '1', 0);
    const candidate = { file: 'a.ts', span: base.callSpan, name: 'a' };
    const observation = { ...base.observation, candidates: [candidate] };
    const valid = { ...base, observation };
    assert.equal(isCanonicalResolutionClaim(valid), true);
    for (const invalid of [
        { ...valid, subject: 'x' },
        { ...valid, observation: { ...observation, sourceFile: 'a.ts' } },
        { ...valid, observation: { ...observation, candidates: [{ ...candidate, kind: 'call' }] } },
        { ...valid, proofSteps: [{ ...base.proofSteps[0], name: 'x' }] },
    ]) assert.equal(isCanonicalResolutionClaim(invalid), false);
});
