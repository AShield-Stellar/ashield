import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { migrate } from '../src/db.ts';
import { parseSdn } from '../src/sanctions.ts';
import { sweepCustomers } from '../src/customers.ts';
import type { gleif, RegistryEvidence } from '../src/gleif.ts';
import type { KybProvider, ProviderEvidence } from '../src/sumsub.ts';
import type { AppDeps, Tenant } from '../src/server.ts';
import { testDb } from './helpers.ts';
import { startApp } from './http.ts';

const list = parseSdn(readFileSync(new URL('./fixtures/ofac-sdn-excerpt.xml', import.meta.url)));
const A: Tenant = { id: 'anchor-a', callbackApiKey: 'key-a-0123456789', platformUrl: 'http://platform-a.test', platformApiKey: 'pk-a' };
const B: Tenant = { id: 'anchor-b', callbackApiKey: 'key-b-0123456789', platformUrl: 'http://platform-b.test', platformApiKey: 'pk-b' };
const ACCOUNT = 'GBXFOLMTGPKPW2BSGJXFX2VRRS3GPP4WUSIXHZDG4SKCU6TTMQRDFUOR';
const ORG = { 'organization.name': 'Global Legal Entity Identifier Foundation', 'organization.address_country_code': 'CHE' };

const state = { gleifDown: false, provider: 'GREEN' as ProviderEvidence['status'] | 'THROW', delays: [] as number[] };
const registry = (status: RegistryEvidence['status']): RegistryEvidence => ({
  source: 'gleif', status, lei: null, legalName: null, jurisdiction: null, registeredAt: null, registeredAs: null,
  providerTimestamp: status === 'UNAVAILABLE' ? null : new Date('2026-12-07T08:00:00Z'), error: status === 'UNAVAILABLE' ? 'GLEIF HTTP 503' : null, raw: {},
});
const fakeGleif: ReturnType<typeof gleif> = {
  lookupLei: async () => registry(state.gleifDown ? 'UNAVAILABLE' : 'FOUND_ACTIVE'),
  directParent: async () => ({ source: 'gleif', kind: 'none', parentLei: null, parentName: null, exceptionReason: null, providerTimestamp: null, error: null, raw: {} }),
  findByName: async () => registry(state.gleifDown ? 'UNAVAILABLE' : 'NOT_APPLICABLE'),
};
const provider: KybProvider = async () => {
  const wait = state.delays.shift() ?? 0;
  const status = state.provider;
  if (wait) await new Promise(r => setTimeout(r, wait));
  if (status === 'THROW') throw new Error('provider down');
  return {
    applicantId: 'app1',
    provider: { source: 'sumsub', status, reviewId: `rev-${status}`, providerTimestamp: new Date(), message: status === 'RED_RETRY' ? 'Upload the certificate of incorporation' : null, labels: [], mode: 'sandbox', error: null, raw: {} },
    ownership: { source: 'sumsub', status: 'RESOLVED', uboCount: 1, error: null, raw: {} },
  };
};

let db: pg.Pool;
let drop: () => Promise<void>;
let h: Awaited<ReturnType<typeof startApp>>;
const deps = (): AppDeps => ({
  db, tenants: [A, B],
  kyb: { gleif: fakeGleif, provider, sanctions: async () => ({ list, checkedAt: new Date() }) },
  gate: { platformFetch: (async () => new Response('[]')) as typeof fetch },
  log: () => {},
});
before(async () => { ({ db, drop } = await testDb()); await migrate(db); h = await startApp(deps()); });
after(async () => { await h.close(); await drop(); });
beforeEach(async () => {
  await db.query('truncate customers, kyb_cases cascade');
  Object.assign(state, { gleifDown: false, provider: 'GREEN', delays: [] });
});

const put = (body: unknown, key = A.callbackApiKey) => h.call('PUT', '/customer', { key, body });
const get = (q: string, key = A.callbackApiKey) => h.call('GET', `/customer?${q}`, { key });
const onboard = async (extra: Record<string, unknown> = {}) => {
  const r = await put({ account: ACCOUNT, type: 'sep31-receiver', ...ORG, ...extra });
  assert.equal(r.status, 200);
  await h.app.idle();
  return r.json.id as string;
};
const count = async (table: string) => Number((await db.query(`select count(*) from ${table}`)).rows[0].count);

test('business onboarding is decided ACCEPTED under 60 s with an audit snapshot', async () => {
  const id = await onboard();
  const r = await get(`id=${id}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.id, id);
  assert.equal(r.json.status, 'ACCEPTED');
  assert.equal(r.json.provided_fields['organization.name'].status, 'ACCEPTED');
  const d = (await db.query('select d.state, d.latency_ms, d.snapshot from customers c join decisions d on d.id = c.decision_id where c.id = $1', [id])).rows[0];
  assert.equal(d.state, 'APPROVED');
  assert.ok(d.latency_ms < 60_000);
  assert.equal(d.snapshot.outcome.state, 'APPROVED');
});

test('missing company fields give NEEDS_INFO with the missing fields and no case', async () => {
  const r = await put({ account: ACCOUNT, 'organization.name': 'Acme' });
  await h.app.idle();
  const g = await get(`id=${r.json.id}`);
  assert.equal(g.json.status, 'NEEDS_INFO');
  assert.ok(g.json.fields['organization.address_country_code']);
  assert.equal(g.json.fields['organization.address_country_code'].optional, undefined);
  assert.equal(g.json.fields['organization.name'], undefined);
  assert.equal(g.json.provided_fields['organization.name'].status, 'PROCESSING');
  assert.equal(await count('kyb_cases'), 0);
});

test('an unknown account gets NEEDS_INFO with every field and no id', async () => {
  const g = await get(`account=${ACCOUNT}&memo=42&memo_type=id&type=sep31-receiver`);
  assert.equal(g.status, 200);
  assert.equal(g.json.status, 'NEEDS_INFO');
  assert.equal(g.json.id, undefined);
  assert.ok(g.json.fields['organization.name'] && g.json.fields['organization.address_country_code']);
  assert.equal(g.json.fields['organization.lei'].optional, true);
});

test('an unknown id is 404', async () => {
  assert.equal((await get('id=00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await get('')).status, 400);
});

test('PUT by id merges fields and re-runs KYB; lookups by account find the same customer', async () => {
  const first = await put({ account: ACCOUNT, type: 'sep31-receiver', 'organization.name': ORG['organization.name'] });
  await h.app.idle();
  const second = await put({ id: first.json.id, 'organization.address_country_code': 'che' });
  assert.equal(second.json.id, first.json.id);
  await h.app.idle();
  assert.equal((await get(`id=${first.json.id}`)).json.status, 'ACCEPTED');
  assert.equal((await get(`account=${ACCOUNT}&type=sep31-receiver`)).json.id, first.json.id);
  assert.equal((await put({ id: '00000000-0000-0000-0000-000000000000', ...ORG })).status, 404);
});

test('a provider resubmission request is NEEDS_INFO with the provider message', async () => {
  state.provider = 'RED_RETRY';
  const id = await onboard();
  const g = await get(`id=${id}`);
  assert.equal(g.json.status, 'NEEDS_INFO');
  assert.equal(g.json.message, 'Upload the certificate of incorporation');
});

test('a final provider rejection is REJECTED', async () => {
  state.provider = 'RED_FINAL';
  const id = await onboard();
  assert.equal((await get(`id=${id}`)).json.status, 'REJECTED');
});

test('GLEIF down keeps the customer PROCESSING; the sweep decides after recovery', async () => {
  state.gleifDown = true;
  const id = await onboard({ 'organization.lei': '506700GE1G29325QX363' });
  assert.equal((await get(`id=${id}`)).json.status, 'PROCESSING');
  const d = (await db.query('select d.state, d.reasons from customers c join decisions d on d.id = c.decision_id where c.id = $1', [id])).rows[0];
  assert.deepEqual([d.state, d.reasons], ['UNAVAILABLE', ['PROVIDER_UNAVAILABLE']]);
  state.gleifDown = false;
  assert.equal(await sweepCustomers({ ...deps(), now: () => new Date(Date.now() + 600_000) }), 1);
  assert.equal((await get(`id=${id}`)).json.status, 'ACCEPTED');
});

test('a provider that throws never yields ACCEPTED', async () => {
  state.provider = 'THROW';
  const id = await onboard();
  assert.equal((await get(`id=${id}`)).json.status, 'PROCESSING');
});

test('a run that never finished is re-run by the sweep', async () => {
  const r = await put({ account: ACCOUNT, ...ORG });
  await h.app.idle();
  await db.query(`update customers set status = 'PROCESSING', decision_id = null, outcome_at = null, run_requested_at = now() - interval '1 hour' where id = $1`, [r.json.id]);
  assert.equal(await sweepCustomers(deps()), 1);
  assert.equal((await get(`id=${r.json.id}`)).json.status, 'ACCEPTED');
  assert.equal(await sweepCustomers(deps()), 0);
});

test('a REVIEW case waits for a person and is not swept', async () => {
  const id = await onboard({ 'organization.director_name': 'Sang Man Kim' });
  assert.equal((await get(`id=${id}`)).json.status, 'PROCESSING');
  assert.equal(await sweepCustomers({ ...deps(), now: () => new Date(Date.now() + 600_000) }), 0);
});

test('racing PUTs for one customer make one row and the newest run wins', async () => {
  state.delays = [150, 0];
  state.provider = 'RED_FINAL';
  const p1 = put({ account: ACCOUNT, ...ORG });
  await new Promise(r => setTimeout(r, 20));
  state.provider = 'GREEN';
  const p2 = put({ account: ACCOUNT, ...ORG });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.json.id, r2.json.id);
  await h.app.idle();
  assert.equal(await count('customers'), 1);
  assert.equal((await get(`id=${r1.json.id}`)).json.status, 'ACCEPTED');
});

test('malformed JSON is 400', async () => {
  const r = await h.call('PUT', '/customer', { key: A.callbackApiKey, raw: '{"account":', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
});

test('missing or wrong API key is 401 on every callback route', async () => {
  for (const key of [undefined, 'wrong-key', A.callbackApiKey + 'x']) {
    assert.equal((await h.call('GET', `/customer?account=${ACCOUNT}`, { key })).status, 401);
    assert.equal((await h.call('PUT', '/customer', { key, body: ORG })).status, 401);
    assert.equal((await h.call('DELETE', '/customer/x', { key })).status, 401);
    assert.equal((await h.call('POST', '/event', { key, body: { id: 'e', type: 'x', payload: {} } })).status, 401);
  }
});

test('another tenant cannot read, update or delete a customer', async () => {
  const id = await onboard();
  assert.equal((await get(`id=${id}`, B.callbackApiKey)).status, 404);
  assert.equal((await put({ id, ...ORG }, B.callbackApiKey)).status, 404);
  assert.equal((await h.call('DELETE', `/customer/${id}`, { key: B.callbackApiKey })).status, 404);
  assert.equal((await get(`account=${ACCOUNT}&type=sep31-receiver`, B.callbackApiKey)).json.id, undefined);
  assert.equal((await get(`id=${id}`)).status, 200);
});

test('DELETE removes the customer', async () => {
  const id = await onboard();
  assert.equal((await h.call('DELETE', `/customer/${id}`, { key: A.callbackApiKey })).status, 204);
  assert.equal((await get(`id=${id}`)).status, 404);
});

test('oversized bodies are 413 and non-JSON bodies are 415', async () => {
  const big = await h.call('PUT', '/customer', { key: A.callbackApiKey, raw: JSON.stringify({ x: 'a'.repeat(1_100_000) }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(big.status, 413);
  const text = await h.call('PUT', '/customer', { key: A.callbackApiKey, raw: 'organization.name=Acme', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(text.status, 415);
});

test('only KYB fields are stored; bank and ID numbers are dropped', async () => {
  const id = await onboard({ bank_account_number: '12345678', id_number: 'X1', first_name: 'Ann', 'organization.registration_number': 'CHE200595965' });
  const { fields } = (await db.query('select fields from customers where id = $1', [id])).rows[0];
  assert.deepEqual(Object.keys(fields).sort(), ['organization.address_country_code', 'organization.name', 'organization.registration_number']);
});

test('field values are validated at the boundary', async () => {
  for (const bad of [
    { 'organization.name': 42 },
    { 'organization.name': 'a'.repeat(513) },
    { 'organization.address_country_code': 'CH' },
  ]) {
    const r = await put({ account: ACCOUNT, ...ORG, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 60));
    assert.ok(r.json.error);
  }
  assert.equal((await put({ ...ORG })).status, 400);
});

test('PUT /customer answers before the KYB run finishes (platform callback timeout is 10-15 s)', async () => {
  state.delays = [400];
  const t0 = performance.now();
  const r = await put({ account: ACCOUNT, ...ORG });
  assert.ok(performance.now() - t0 < 300, 'PUT waited for the provider');
  assert.equal((await get(`id=${r.json.id}`)).json.status, 'PROCESSING');
  await h.app.idle();
  assert.equal((await get(`id=${r.json.id}`)).json.status, 'ACCEPTED');
});
