import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { runCase, type CaseDeps, type CaseInput } from '../src/cases.ts';
import { migrate } from '../src/db.ts';
import { parseSdn, loadLatestList } from '../src/sanctions.ts';
import type { gleif, RegistryEvidence, ParentEvidence } from '../src/gleif.ts';
import type { KybProvider, ProviderEvidence, OwnershipEvidence } from '../src/sumsub.ts';
import { testDb } from './helpers.ts';

const LEI = '506700GE1G29325QX363';
const NOW = new Date('2026-12-07T12:00:00Z');
const GOLDEN = new Date('2026-12-07T08:00:00Z');
const REVIEWED = new Date('2026-12-07T11:30:00Z');
const list = parseSdn(readFileSync(new URL('./fixtures/ofac-sdn-excerpt.xml', import.meta.url)));

const registry = (o: Partial<RegistryEvidence> = {}): RegistryEvidence => ({
  source: 'gleif', status: 'FOUND_ACTIVE', lei: LEI, legalName: 'Global Legal Entity Identifier Foundation', jurisdiction: 'CH',
  registeredAt: 'RA000548', registeredAs: 'CHE200595965', providerTimestamp: GOLDEN, error: null, raw: { r: 1 }, ...o,
});
const parent: ParentEvidence = {
  source: 'gleif', kind: 'exception', parentLei: null, parentName: null, exceptionReason: 'NO_KNOWN_PERSON', providerTimestamp: GOLDEN, error: null, raw: {},
};
type G = ReturnType<typeof gleif>;
const fakeGleif = (o: Partial<G> = {}): G => ({
  lookupLei: async () => registry(),
  directParent: async () => parent,
  findByName: async () => registry({ status: 'NOT_APPLICABLE', lei: null, providerTimestamp: null }),
  ...o,
});
const providerEv = (o: Partial<ProviderEvidence> = {}): ProviderEvidence => ({
  source: 'sumsub', status: 'GREEN', reviewId: 'rev1', providerTimestamp: REVIEWED, message: null, labels: [], mode: 'sandbox', error: null, raw: {}, ...o,
});
const ownershipEv = (o: Partial<OwnershipEvidence> = {}): OwnershipEvidence => ({ source: 'sumsub', status: 'RESOLVED', uboCount: 1, error: null, raw: {}, ...o });
const seenApplicantIds: (string | null | undefined)[] = [];
const okProvider: KybProvider = async c => {
  seenApplicantIds.push(c.applicantId);
  return { applicantId: 'app1', provider: providerEv(), ownership: ownershipEv() };
};

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); });
after(() => drop());
beforeEach(async () => { await db.query('truncate kyb_cases, sanctions_lists cascade'); seenApplicantIds.length = 0; });

const deps = (o: Partial<CaseDeps> = {}): CaseDeps => ({
  db, gleif: fakeGleif(), provider: okProvider,
  sanctions: async () => ({ list, checkedAt: new Date(NOW.getTime() - 3600_000) }),
  now: () => NOW, ...o,
});
const input = (o: Partial<CaseInput> = {}): CaseInput => ({
  tenantId: 'demo', customerId: 'c1', legalName: 'Global Legal Entity Identifier Foundation', country: 'CHE',
  registrationNumber: 'CHE200595965', lei: LEI, parties: [], ...o,
});
const count = async (table: string) => Number((await db.query(`select count(*) from ${table}`)).rows[0].count);
const decisionRow = async (id: number | null) => (await db.query('select * from decisions where id = $1', [id])).rows[0];

test('a complete case is decided and stored with its evidence ids', async () => {
  const r = await runCase(deps(), input());
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'APPROVED', reasons: [] });
  assert.equal(r.sep12Status, 'ACCEPTED');
  const d = await decisionRow(r.decisionId);
  assert.equal(d.state, 'APPROVED');
  assert.equal(d.evidence_ids.length, 5);
  assert.deepEqual(d.evidence_ids.map(Number), r.evidenceIds);
  assert.ok(d.latency_ms >= 0);
  assert.equal(d.policy_version, 'kyb-policy-1');
  const ev = (await db.query('select source, kind, provider_timestamp from evidence order by id')).rows;
  assert.deepEqual(ev.map(e => `${e.source}/${e.kind}`), ['gleif/registry', 'gleif/parent', 'sumsub/provider_review', 'sumsub/ownership', 'ofac_sdn/sanctions']);
  assert.ok(ev.every(e => e.provider_timestamp));
  assert.equal((await db.query('select provider_applicant_id from kyb_cases')).rows[0].provider_applicant_id, 'app1');
});

test('an adapter that throws gives a recorded UNAVAILABLE decision', async () => {
  const r = await runCase(deps({ provider: async () => { throw new Error('boom'); } }), input());
  assert.equal(r.outcome.kind === 'decision' && r.outcome.state, 'UNAVAILABLE');
  assert.equal((await decisionRow(r.decisionId)).state, 'UNAVAILABLE');
  const errs = (await db.query(`select error from evidence where source = 'sumsub'`)).rows.map(x => x.error);
  assert.deepEqual(errs, ['boom', 'boom']);
});

test('GLEIF unavailable gives UNAVAILABLE with PROVIDER_UNAVAILABLE', async () => {
  const r = await runCase(deps({ gleif: fakeGleif({ lookupLei: async () => registry({ status: 'UNAVAILABLE', providerTimestamp: null, error: 'GLEIF HTTP 503' }) }) }), input());
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] });
});

test('Sumsub unavailable gives UNAVAILABLE with PROVIDER_UNAVAILABLE', async () => {
  const provider: KybProvider = async () => ({
    applicantId: null, provider: providerEv({ status: 'UNAVAILABLE', reviewId: null, providerTimestamp: null, error: 'Sumsub HTTP 503' }),
    ownership: ownershipEv({ status: 'UNAVAILABLE', uboCount: 0, error: 'Sumsub HTTP 503' }),
  });
  const r = await runCase(deps({ provider }), input());
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] });
});

test('missing legalName returns NEEDS_INFO without writing', async () => {
  const r = await runCase(deps(), input({ legalName: undefined, country: 'CH' }));
  assert.deepEqual(r.outcome, { kind: 'needs_info', fields: ['legalName', 'country'], message: null });
  assert.equal(r.sep12Status, 'NEEDS_INFO');
  assert.equal(r.caseId, null);
  assert.equal(await count('kyb_cases'), 0);
});

test('a malformed LEI is asked for again without writing', async () => {
  const r = await runCase(deps(), input({ lei: '../etc/passwd' }));
  assert.deepEqual(r.outcome, { kind: 'needs_info', fields: ['lei'], message: null });
  assert.equal(await count('kyb_cases'), 0);
});

test('two concurrent runs for one customer make one case', async () => {
  const [a, b] = await Promise.all([runCase(deps(), input()), runCase(deps(), input())]);
  assert.equal(a.caseId, b.caseId);
  assert.equal(await count('kyb_cases'), 1);
});

test('re-running a case links the decision to the existing evidence ids', async () => {
  const first = await runCase(deps(), input());
  const rows = await count('evidence');
  const second = await runCase(deps(), input());
  assert.equal(await count('evidence'), rows);
  assert.deepEqual((await decisionRow(second.decisionId)).evidence_ids, (await decisionRow(first.decisionId)).evidence_ids);
  assert.deepEqual(seenApplicantIds, [null, 'app1']);
});

test('same customer id under two tenants makes two cases', async () => {
  const a = await runCase(deps(), input({ tenantId: 'a' }));
  const b = await runCase(deps(), input({ tenantId: 'b' }));
  assert.notEqual(a.caseId, b.caseId);
  assert.equal(await count('kyb_cases'), 2);
});

test('first case on a fresh database', async () => {
  const r = await runCase(deps({ sanctions: () => loadLatestList(db) }), input());
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] });
  assert.ok(r.decisionId);
});

test('a party on the SDN list is REVIEW and the match explanation is stored', async () => {
  const r = await runCase(deps(), input({ parties: ['Sang Man Kim'] }));
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'REVIEW', reasons: ['SANCTIONS_POSSIBLE_MATCH'] });
  const ex = (await db.query(`select explanation from evidence where source = 'ofac_sdn'`)).rows[0].explanation;
  assert.equal(ex[0].uid, 43377);
  assert.equal(ex[0].rule, 'exact');
});

test('an unexpected pipeline error is recorded as UNAVAILABLE, never APPROVED', async () => {
  const provider: KybProvider = async () => ({ applicantId: 'app1', provider: providerEv({ raw: { n: 1n } }), ownership: ownershipEv() });
  const r = await runCase(deps({ provider }), input());
  assert.deepEqual(r.outcome, { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] });
  const d = await decisionRow(r.decisionId);
  assert.equal(d.state, 'UNAVAILABLE');
  assert.match(d.snapshot.error, /BigInt/);
});
