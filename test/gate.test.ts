import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateDecide, GATE_POLICY, type GateInput, type KybStanding } from '../src/gate.ts';

const now = new Date('2026-12-14T12:00:00Z');
const P = { ...GATE_POLICY, now };
const fresh = new Date(now.getTime() - 3600_000);
const ok = (o: Partial<GateInput> = {}): GateInput => ({
  kyb: [{ role: 'receiver', customerId: 'r', standing: 'APPROVED' }],
  names: { status: 'CLEAR', checkedAt: fresh },
  addresses: { status: 'CLEAR' },
  ledger: { status: 'CONFIRMED' },
  ...o,
});
const receiver = (standing: KybStanding) => [{ role: 'receiver' as const, customerId: 'r', standing }];

test('approved receiver, clear screens and a confirmed transfer release', () =>
  assert.deepEqual(gateDecide(ok(), P), { gate: 'RELEASE', reasons: [] }));

test('a rejected receiver rejects and keeps the other reasons', () =>
  assert.deepEqual(gateDecide(ok({ kyb: receiver('REJECTED'), ledger: { status: 'NOT_FOUND' } }), P),
    { gate: 'REJECT', reasons: ['KYB_REJECTED', 'LEDGER_UNCONFIRMED'] }));

test('a stale or missing sanctions list holds', () => {
  for (const checkedAt of [new Date(now.getTime() - 25 * 3600_000), null]) {
    assert.deepEqual(gateDecide(ok({ names: { status: 'CLEAR', checkedAt } }), P), { gate: 'HOLD', reasons: ['PROVIDER_UNAVAILABLE'] });
  }
});

test('an unconfirmed or unavailable ledger holds', () => {
  for (const status of ['NOT_FOUND', 'MISMATCH', 'UNAVAILABLE'] as const) {
    assert.deepEqual(gateDecide(ok({ ledger: { status } }), P), { gate: 'HOLD', reasons: ['LEDGER_UNCONFIRMED'] });
  }
});

test('an unavailable address screen holds', () =>
  assert.deepEqual(gateDecide(ok({ addresses: { status: 'UNAVAILABLE' } }), P), { gate: 'HOLD', reasons: ['PROVIDER_UNAVAILABLE'] }));

test('KYB under review or a possible match goes to REVIEW', () => {
  assert.deepEqual(gateDecide(ok({ kyb: receiver('REVIEW') }), P), { gate: 'REVIEW', reasons: ['KYB_REVIEW'] });
  assert.deepEqual(gateDecide(ok({ names: { status: 'POSSIBLE_MATCH', checkedAt: fresh } }), P), { gate: 'REVIEW', reasons: ['SANCTIONS_POSSIBLE_MATCH'] });
  assert.deepEqual(gateDecide(ok({ addresses: { status: 'POSSIBLE_MATCH' } }), P), { gate: 'REVIEW', reasons: ['SANCTIONS_POSSIBLE_MATCH'] });
});

test('a hold reason outranks review reasons and both stay visible in a fixed order', () =>
  assert.deepEqual(gateDecide(ok({ kyb: receiver('REVIEW'), names: { status: 'POSSIBLE_MATCH', checkedAt: null } }), P),
    { gate: 'HOLD', reasons: ['PROVIDER_UNAVAILABLE', 'KYB_REVIEW', 'SANCTIONS_POSSIBLE_MATCH'] }));

test('KYB that is pending, unavailable or needs info holds', () => {
  assert.deepEqual(gateDecide(ok({ kyb: receiver('PENDING') }), P), { gate: 'HOLD', reasons: ['KYB_PENDING'] });
  assert.deepEqual(gateDecide(ok({ kyb: receiver('UNAVAILABLE') }), P), { gate: 'HOLD', reasons: ['KYB_UNAVAILABLE'] });
  assert.deepEqual(gateDecide(ok({ kyb: receiver('NEEDS_INFO') }), P), { gate: 'HOLD', reasons: ['KYB_NEEDS_INFO'] });
});

test('no receiver KYB at all holds', () => {
  assert.deepEqual(gateDecide(ok({ kyb: [] }), P), { gate: 'HOLD', reasons: ['KYB_PENDING'] });
  assert.deepEqual(gateDecide(ok({ kyb: [{ role: 'sender', customerId: 's', standing: 'APPROVED' }] }), P), { gate: 'HOLD', reasons: ['KYB_PENDING'] });
});

test('a sender that is not approved holds too', () =>
  assert.equal(gateDecide(ok({ kyb: [...receiver('APPROVED'), { role: 'sender', customerId: 's', standing: 'UNAVAILABLE' }] }), P).gate, 'HOLD'));

test('only a fully clean input ever releases (exhaustive)', () => {
  const standings: KybStanding[] = ['APPROVED', 'REJECTED', 'NEEDS_INFO', 'PENDING', 'UNAVAILABLE', 'REVIEW'];
  const screens = ['CLEAR', 'POSSIBLE_MATCH', 'UNAVAILABLE'] as const;
  let releases = 0;
  for (const standing of standings) for (const n of screens) for (const checkedAt of [fresh, null]) for (const a of screens)
    for (const l of ['CONFIRMED', 'NOT_FOUND', 'MISMATCH', 'UNAVAILABLE'] as const) {
      const r = gateDecide({ kyb: receiver(standing), names: { status: n, checkedAt }, addresses: { status: a }, ledger: { status: l } }, P);
      const clean = standing === 'APPROVED' && n === 'CLEAR' && checkedAt && a === 'CLEAR' && l === 'CONFIRMED';
      assert.equal(r.gate === 'RELEASE', !!clean);
      assert.equal(r.reasons.length === 0, !!clean);
      if (r.gate === 'RELEASE') releases++;
    }
  assert.equal(releases, 1);
});
