import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, toSep12Status, snapshot, DEFAULT_POLICY, type CaseEvidence, type Policy } from '../src/decision.ts';

const now = new Date('2026-12-07T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);
const P: Policy = { ...DEFAULT_POLICY, now };
const ok = (o: Partial<CaseEvidence> = {}): CaseEvidence => ({
  registry: { status: 'FOUND_ACTIVE' },
  ownership: { status: 'RESOLVED' },
  sanctions: { status: 'CLEAR', listVersion: '2026-12-02:9f16afc9ae4af5bd', checkedAt: hoursAgo(1) },
  provider: { status: 'GREEN', message: null },
  missingFields: [],
  ...o,
});
const decision = (state: string, reasons: string[]) => ({ kind: 'decision', state, reasons });

test('complete supported company is APPROVED with no reasons', () =>
  assert.deepEqual(decide(ok(), P), decision('APPROVED', [])));

test('no LEI and no name hit is not a registry problem', () =>
  assert.deepEqual(decide(ok({ registry: { status: 'NOT_APPLICABLE' } }), P), decision('APPROVED', [])));

test('unknown LEI is REVIEW with REGISTRY_NOT_FOUND', () =>
  assert.deepEqual(decide(ok({ registry: { status: 'NOT_FOUND' } }), P), decision('REVIEW', ['REGISTRY_NOT_FOUND'])));

test('inactive entity is REVIEW with REGISTRY_INACTIVE', () =>
  assert.deepEqual(decide(ok({ registry: { status: 'FOUND_INACTIVE' } }), P), decision('REVIEW', ['REGISTRY_INACTIVE'])));

test('missing fields give NEEDS_INFO and no decision', () =>
  assert.deepEqual(decide(ok({ missingFields: ['legalName'] }), P), { kind: 'needs_info', fields: ['legalName'], message: null }));

test('several review reasons come back in a fixed order', () => {
  const e = ok({
    ownership: { status: 'UNRESOLVED' },
    registry: { status: 'NOT_FOUND' },
    sanctions: { status: 'POSSIBLE_MATCH', listVersion: 'v', checkedAt: hoursAgo(1) },
  });
  assert.deepEqual(decide(e, P), decision('REVIEW', ['SANCTIONS_POSSIBLE_MATCH', 'REGISTRY_NOT_FOUND', 'UBO_UNRESOLVED']));
});

test('a pending provider review is not a decision', () => {
  const o = decide(ok({ provider: { status: 'PENDING', message: null } }), P);
  assert.deepEqual(o, { kind: 'pending' });
  assert.equal(toSep12Status(o), 'PROCESSING');
});

test('a stale sanctions list can never approve', () =>
  assert.deepEqual(decide(ok({ sanctions: { status: 'CLEAR', listVersion: 'v', checkedAt: hoursAgo(25) } }), P),
    decision('UNAVAILABLE', ['PROVIDER_UNAVAILABLE'])));

test('stale means checkedAt, not publishDate', () =>
  assert.deepEqual(decide(ok({ sanctions: { status: 'CLEAR', listVersion: '2026-11-28:0123456789abcdef', checkedAt: hoursAgo(1) } }), P),
    decision('APPROVED', [])));

test('final provider rejection is REJECTED; retry is NEEDS_INFO', () => {
  assert.deepEqual(decide(ok({ provider: { status: 'RED_FINAL', message: 'fraud' } }), P), decision('REJECTED', ['PROVIDER_REJECTED']));
  assert.deepEqual(decide(ok({ provider: { status: 'RED_RETRY', message: 'upload certificate' } }), P),
    { kind: 'needs_info', fields: [], message: 'upload certificate' });
  assert.deepEqual(decide(ok({ provider: { status: 'RED_RETRY', message: null } }), P),
    { kind: 'needs_info', fields: [], message: 'provider requested resubmission' });
});

test('a possible sanctions match is REVIEW only', () => {
  const sanctions = { status: 'POSSIBLE_MATCH' as const, listVersion: 'v', checkedAt: hoursAgo(1) };
  assert.deepEqual(decide(ok({ sanctions }), P), decision('REVIEW', ['SANCTIONS_POSSIBLE_MATCH']));
});

test('an unavailable source keeps the other reasons visible', () => {
  const e = ok({
    provider: { status: 'UNAVAILABLE', message: null },
    sanctions: { status: 'POSSIBLE_MATCH', listVersion: 'v', checkedAt: hoursAgo(1) },
  });
  assert.deepEqual(decide(e, P), decision('UNAVAILABLE', ['PROVIDER_UNAVAILABLE', 'SANCTIONS_POSSIBLE_MATCH']));
});

test('no sanctions list loaded means no approval', () =>
  assert.deepEqual(decide(ok({ sanctions: { status: 'CLEAR', listVersion: null, checkedAt: null } }), P),
    decision('UNAVAILABLE', ['PROVIDER_UNAVAILABLE'])));

test('same evidence and policy give an identical snapshot', () => {
  const e = ok();
  assert.equal(JSON.stringify(snapshot(e, P, decide(e, P))), JSON.stringify(snapshot(ok(), { ...P }, decide(ok(), P))));
  assert.equal(JSON.parse(JSON.stringify(snapshot(e, P, decide(e, P)))).evidence.sanctions.checkedAt, '2026-12-07T11:00:00.000Z');
});

test('SEP-12 status mapping', () => {
  assert.equal(toSep12Status({ kind: 'needs_info', fields: ['x'], message: null }), 'NEEDS_INFO');
  assert.equal(toSep12Status({ kind: 'pending' }), 'PROCESSING');
  assert.equal(toSep12Status({ kind: 'decision', state: 'APPROVED', reasons: [] }), 'ACCEPTED');
  assert.equal(toSep12Status({ kind: 'decision', state: 'REVIEW', reasons: ['UBO_UNRESOLVED'] }), 'PROCESSING');
  assert.equal(toSep12Status({ kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] }), 'PROCESSING');
  assert.equal(toSep12Status({ kind: 'decision', state: 'REJECTED', reasons: ['PROVIDER_REJECTED'] }), 'REJECTED');
});
