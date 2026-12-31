import assert from 'node:assert/strict';
import test from 'node:test';
import type { ResolutionClaim } from './resolution';
import { canonicalizeRelationshipAnalysisEvidence } from './shard-format';

test('relationship shard JSON preserves optional claim fields in canonical order and omits absent fields', () => {
    const span = { startByte: 0, endByte: 3, startLine: 1, endLine: 1, startColumn: 0, endColumn: 3 };
    const candidate = { file: 'b.ts', span, name: 'run' };
    for (const populated of [false, true]) {
        // The persisted order determines the shard checksum, including on a delta rewrite.
        const claim: ResolutionClaim = {
            providerId: 'fixture', providerVersion: '1', environmentConfigId: 'env', sourceFile: 'a.ts',
            ...(populated ? { sourceInstanceId: 'caller', targetInstanceId: 'target', targetSymbol: 'B.run' } : {}),
            callSpan: span,
            observation: {
                kind: 'call', calleeName: 'run', calleeText: 'b.run',
                ...(populated ? { receiverText: 'b', receiverType: 'B' } : {}),
                construct: 'member_call',
                candidates: [{ ...candidate, ...(populated ? { qualifiedName: 'B.run', symbolInstanceId: 'target' } : {}) }],
            },
            decision: populated ? 'resolved' : 'unresolved', relationshipType: 'CALLS',
            resolutionAuthority: populated ? 'origin_flow' : 'unresolved',
            proofSteps: [{ kind: 'flow_hop', subject: 'b', ...(populated ? { detail: '', span, hop: 1 } : {}) }],
            dependencyKeys: [], flowHops: populated ? 1 : 0,
        };
        const evidence = { moduleBindings: [], callSites: [], receiverTypeBindings: [], resolutionClaims: [claim] };
        assert.equal(JSON.stringify(canonicalizeRelationshipAnalysisEvidence(evidence)), JSON.stringify(evidence));
    }
});
