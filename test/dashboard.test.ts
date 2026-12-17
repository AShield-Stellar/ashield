import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { migrate } from '../src/db.ts';
import { parseSdn } from '../src/sanctions.ts';
import type { gleif, RegistryEvidence } from '../src/gleif.ts';
import type { KybProvider } from '../src/sumsub.ts';
import type { AppDeps, Tenant } from '../src/server.ts';
import { testDb } from './helpers.ts';
import { startApp } from './http.ts';

const list = parseSdn(readFileSync(new URL('./fixtures/ofac-sdn-excerpt.xml', import.meta.url)));
const TEMPLATE = JSON.parse(readFileSync(new URL('./fixtures/ap501-event-sep31-pending-receiver.json', import.meta.url), 'utf8'));
const HASH = TEMPLATE.payload.transaction.stellar_transactions[0].id;
const A: Tenant = { id: 'anchor-a', callbackApiKey: 'key-a-0123456789', platformUrl: 'http://platform-a.test/', platformApiKey: 'pk-a' };
const B: Tenant = { id: 'anchor-b', callbackApiKey: 'key-b-0123456789', platformUrl: 'http://platform-b.test/', platformApiKey: 'pk-b' };
const NOT_FOUND_LEI = '529900ZZZZZZZZZZZZ46';

const registry = (status: RegistryEvidence['status']): RegistryEvidence => ({
  source: 'gleif', status, lei: null, legalName: null, jurisdiction: null, registeredAt: null, registeredAs: null,
  providerTimestamp: new Date('2026-12-07T08:00:00Z'), error: null, raw: {},
});
const fakeGleif: ReturnType<typeof gleif> = {
  lookupLei: async lei => registry(lei === NOT_FOUND_LEI ? 'NOT_FOUND' : 'FOUND_ACTIVE'),
  directParent: async () => ({ source: 'gleif', kind: 'none', parentLei: null, parentName: null, exceptionReason: null, providerTimestamp: null, error: null, raw: {} }),
  findByName: async () => registry('NOT_APPLICABLE'),
};
const provider: KybProvider = async () => ({
  applicantId: 'app1',
  provider: { source: 'sumsub', status: 'GREEN', reviewId: 'rev1', providerTimestamp: new Date(), message: null, labels: [], mode: 'sandbox', error: null, raw: {} },
  ownership: { source: 'sumsub', status: 'RESOLVED', uboCount: 1, error: null, raw: {} },
});
const platformFetch = (async (_: unknown, init?: RequestInit) => {
  const [req] = JSON.parse(String(init?.body));
  return Response.json([{ jsonrpc: '2.0', id: req.id, result: {} }]);
}) as typeof fetch;
let ledgerOn = true;

let db: pg.Pool;
let drop: () => Promise<void>;
let h: Awaited<ReturnType<typeof startApp>>;
const deps: AppDeps = {
  db: undefined as unknown as pg.Pool,
  tenants: [A, B],
  kyb: { gleif: fakeGleif, provider, sanctions: async () => ({ list, checkedAt: new Date() }) },
  gate: { platformFetch, get ledger() { return ledgerOn ? async (hash: string) => (hash === HASH ? [{ from: 'GSENDER', to: TEMPLATE.payload.transaction.destination_account, asset: TEMPLATE.payload.transaction.amount_expected.asset.replace('stellar:', ''), amount: 1_000_000_000n }] : []) : undefined; } },
  log: () => {},
};
before(async () => { ({ db, drop } = await testDb()); await migrate(db); deps.db = db; h = await startApp(deps); });
after(async () => { await h.close(); await drop(); });
beforeEach(async () => { await db.query('truncate customers, kyb_cases, events, payouts cascade'); ledgerOn = true; });

const basic = (t: Tenant, password = t.callbackApiKey) => ({ Authorization: `Basic ${Buffer.from(`${t.id}:${password}`).toString('base64')}` });
const page = (path: string, t: Tenant = A) => h.call('GET', path, { headers: basic(t) });
let seq = 0;
const business = async (name: string, extra: Record<string, string> = {}, t: Tenant = A) => {
  const r = await h.call('PUT', '/customer', { key: t.callbackApiKey, body: { account: `GACC${++seq}`, 'organization.name': name, 'organization.address_country_code': 'DEU', ...extra } });
  await h.app.idle();
  return r.json.id as string;
};
const payout = async (receiver: string, o: { status?: string; updatedAt?: string; t?: Tenant } = {}) => {
  const transaction = { ...structuredClone(TEMPLATE.payload.transaction), customers: { receiver: { id: receiver }, sender: null } };
  if (o.status) transaction.status = o.status;
  if (o.updatedAt) transaction.updated_at = o.updatedAt;
  await h.call('POST', '/event', { key: (o.t ?? A).callbackApiKey, body: { id: randomUUID(), type: 'transaction_status_changed', payload: { transaction } } });
  await h.app.idle();
};
const ids = async (table: 'decisions' | 'gate_decisions') => (await db.query(`select id from ${table} order by id`)).rows.map(r => String(r.id));

test('the dashboard needs Basic auth with the tenant key', async () => {
  const none = await h.call('GET', '/dashboard');
  assert.equal(none.status, 401);
  assert.match(none.headers.get('www-authenticate') ?? '', /^Basic realm="AShield"/);
  assert.equal((await h.call('GET', '/dashboard', { headers: basic(A, 'wrong') })).status, 401);
  assert.equal((await h.call('GET', '/dashboard', { key: A.callbackApiKey })).status, 401);
  assert.equal((await page('/dashboard')).status, 200);
});

test('a fresh tenant sees empty states, not empty tables', async () => {
  const r = await page('/dashboard');
  assert.equal(r.status, 200);
  assert.match(r.text, /No KYB decisions yet/);
  assert.match(r.text, /No payout decisions yet/);
  assert.match(r.text, /No exceptions waiting for review/);
  assert.match(r.text, /No gate bypasses detected/);
});

test('decisions are listed with reason codes and link to their audit snapshot', async () => {
  const receiver = await business('Unknown Registry GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await payout(receiver);
  const r = await page('/dashboard');
  assert.match(r.text, /REGISTRY_NOT_FOUND/);
  assert.match(r.text, /KYB_REVIEW/);
  const [kybId] = await ids('decisions');
  const [gateId] = await ids('gate_decisions');
  assert.ok(r.text.includes(`href="/dashboard/kyb/${kybId}"`));
  assert.ok(r.text.includes(`href="/dashboard/gate/${gateId}"`));
  const kyb = await page(`/dashboard/kyb/${kybId}`);
  assert.equal(kyb.status, 200);
  assert.match(kyb.text, /kyb-policy-1/);
  assert.match(kyb.text, /REGISTRY_NOT_FOUND/);
  assert.ok(kyb.text.includes(list.version));
  const gate = await page(`/dashboard/gate/${gateId}`);
  assert.equal(gate.status, 200);
  assert.match(gate.text, /gate-policy-2/);
  assert.ok(gate.text.includes(TEMPLATE.payload.transaction.id));
  assert.equal((await page('/dashboard/gate/999999')).status, 404);
  assert.equal((await page('/dashboard/kyb/not-a-number')).status, 404);
});

test('the review queue lists KYB cases and payouts waiting for a person', async () => {
  const receiver = await business('Unknown Registry GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await payout(receiver);
  const queue = (await page('/dashboard')).text.split('id="queue"')[1].split('</section>')[0];
  assert.ok(queue.includes(receiver));
  assert.ok(queue.includes(TEMPLATE.payload.transaction.id));
  assert.doesNotMatch(queue, /No exceptions waiting for review/);
});

test('a gate bypass is shown as an alert', async () => {
  const receiver = await business('Receiver GmbH');
  ledgerOn = false;
  await payout(receiver);
  await payout(receiver, { status: 'completed', updatedAt: '2026-12-14T10:05:00Z' });
  const alerts = (await page('/dashboard')).text.split('id="alerts"')[1].split('</section>')[0];
  assert.match(alerts, /role="alert"/);
  assert.ok(alerts.includes(TEMPLATE.payload.transaction.id));
});

test('names are escaped and the page is locked down', async () => {
  await business('<script>alert(1)</script> & Sons');
  const r = await page('/dashboard');
  assert.ok(!r.text.includes('<script>'));
  assert.ok(r.text.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Sons'));
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('one tenant never sees another tenant on the dashboard', async () => {
  const receiver = await business('Tenant A Secret GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await payout(receiver);
  const b = await page('/dashboard', B);
  assert.ok(!b.text.includes('Tenant A Secret GmbH'));
  assert.ok(!b.text.includes(TEMPLATE.payload.transaction.id));
  const [kybId] = await ids('decisions');
  const [gateId] = await ids('gate_decisions');
  assert.equal((await page(`/dashboard/kyb/${kybId}`, B)).status, 404);
  assert.equal((await page(`/dashboard/gate/${gateId}`, B)).status, 404);
});

test('pages are accessible: language, titles, captions, header scope, skip link, states in text', async () => {
  const receiver = await business('Unknown Registry GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await payout(receiver);
  const [kybId] = await ids('decisions');
  const [gateId] = await ids('gate_decisions');
  for (const path of ['/dashboard', `/dashboard/kyb/${kybId}`, `/dashboard/gate/${gateId}`]) {
    const { text } = await page(path);
    assert.match(text, /^<!doctype html>\n<html lang="en">/);
    assert.match(text, /<title>[^<]+ — AShield<\/title>/);
    assert.match(text, /<a class="skip" href="#main">Skip to main content<\/a>/);
    assert.match(text, /<main id="main">/);
    assert.equal((text.match(/<table>/g) ?? []).length, (text.match(/<caption>/g) ?? []).length);
    assert.equal((text.match(/<th[ >]/g) ?? []).length, (text.match(/<th scope="(col|row)">/g) ?? []).length);
    assert.ok(!/<script/i.test(text));
  }
  const titles = await Promise.all(['/dashboard', `/dashboard/kyb/${kybId}`].map(async p => (await page(p)).text.match(/<title>([^<]+)<\/title>/)![1]));
  assert.notEqual(titles[0], titles[1]);
  const main = (await page('/dashboard')).text;
  assert.match(main, />REVIEW</);
});
