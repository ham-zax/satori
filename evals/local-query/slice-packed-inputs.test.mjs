import test from 'node:test';
import assert from 'node:assert/strict';
import { exactPublicationReady } from './slice-packed-inputs.mjs';

test('a follow-up terminal no-op cannot hide the exact durable publication', () => {
  assert(exactPublicationReady({
    publication:{publicationId:'our-operation'}, operation:{id:'no-op',phase:'completed'},
  },'our-operation',()=> 'our-operation'));
});
test('an advertised id alone, an active write, and another generation cannot count', () => {
  const status={publication:{publicationId:'edit'}};
  assert(!exactPublicationReady(status,'edit',()=> 'other'));
  assert(!exactPublicationReady({...status,hints:{activeMutation:true}},'edit',()=> assert.fail()));
  assert(!exactPublicationReady(status,'other',()=> assert.fail()));
});
