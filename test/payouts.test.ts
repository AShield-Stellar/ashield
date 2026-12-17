import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { migrate as migrateLedger, writePage, type Transfer } from '@revrecon/evidence-core';
import { migrate, withTx } from '../src/db.ts';
import { parseSdn, type SanctionsList } from '../src/sanctions.ts';
import { evidenceLedger, regateOpenPayouts, type LedgerLookup, type LedgerTransfer, type AddressScreen } from '../src/payouts.ts';
import type { gleif, RegistryEvidence } from '../src/gleif.ts';
import type { KybProvider, ProviderEvidence } from '../src/sumsub.ts';
import type { AppDeps, Tenant } from '../src/server.ts';
import { testDb } from './helpers.ts';
import { startApp } from './http.ts';

const sdnXml = readFileSync(new URL('./fixtures/ofac-sdn-excerpt.xml', import.meta.url), 'utf8');
const baseList = parseSdn(Buffer.from(sdnXml));
const TEMPLATE = JSON.parse(readFileSync(new URL('./fixtures/ap501-event-sep31-pending-receiver.json', import.meta.url), 'utf8'));
const HASH = TEMPLATE.payload.transaction.stellar_transactions[0].id;
const SENDER_G = 'GCSENDERANCHORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DEST_G = TEMPLATE.payload.transaction.destination_account;
const USDC = TEMPLATE.payload.transaction.amount_expected.asset.replace('stellar:', '');
const STREAM = 'test-stream';
const paid = (o: Partial<LedgerTransfer> = {}): LedgerTransfer => ({ from: SENDER_G, to: DEST_G, asset: USDC, amount: 1_000_000_000n, ...o });
const A: Tenant = { id: 'anchor-a', callbackApiKey: 'key-a-0123456789', platformUrl: 'http://platform-a.test/', platformApiKey: 'pk-a' };
const B: Tenant = { id: 'anchor-b', callbackApiKey: 'key-b-0123456789', platformUrl: 'http://platform-b.test/', platformApiKey: 'pk-b' };
const NOT_FOUND_LEI = '529900ZZZZZZZZZZZZ46';

type RpcSeen = { url: string; key: string | null; method: string; params: Record<string, unknown> };
const s = {
  provider: 'GREEN' as ProviderEvidence['status'],
  list: baseList as SanctionsList | null,
  checkedAt: () => new Date(),
  platform: 'ok' as 'ok' | 'http500' | 'rpcError',
  rpc: [] as RpcSeen[],
  ledger: { [HASH]: [paid()] } as Record<string, LedgerTransfer[]>,
  ledgerMode: 'ok' as 'ok' | 'throw' | 'none' | 'core',
  analytics: null as null | 'throw' | 'match',
};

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
  provider: { source: 'sumsub', status: s.provider, reviewId: `rev-${s.provider}`, providerTimestamp: new Date(), message: null, labels: [], mode: 'sandbox', error: null, raw: {} },
  ownership: { source: 'sumsub', status: 'RESOLVED', uboCount: 1, error: null, raw: {} },
});
const platformFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  const [req] = JSON.parse(String(init?.body));
  s.rpc.push({ url: String(input), key: headers.get('x-api-key'), method: req.method, params: req.params });
  if (s.platform === 'http500') return new Response('oops', { status: 500 });
  if (s.platform === 'rpcError') return Response.json([{ jsonrpc: '2.0', id: req.id, error: { code: -32600, message: 'invalid status' } }]);
  return Response.json([{ jsonrpc: '2.0', id: req.id, result: { id: req.params.transaction_id } }]);
}) as typeof fetch;
const ledger: LedgerLookup = async hash => {
  if (s.ledgerMode === 'throw') throw new Error('evidence core unreachable');
  return s.ledger[hash] ?? [];
};
const analytics: AddressScreen = async () => {
  if (s.analytics === 'throw') throw new Error('analytics 503');
  return { source: 'fake-analytics', status: s.analytics === 'match' ? 'POSSIBLE_MATCH' : 'CLEAR', matches: [] };
};

let db: pg.Pool;
let core: LedgerLookup;
let drop: () => Promise<void>;
let h: Awaited<ReturnType<typeof startApp>>;
const deps: AppDeps = {
  db: undefined as unknown as pg.Pool,
  tenants: [A, B],
  kyb: { gleif: fakeGleif, provider, sanctions: async () => (s.list ? { list: s.list, checkedAt: s.checkedAt() } : null) },
  gate: {
    platformFetch,
    get ledger() { return s.ledgerMode === 'none' ? undefined : s.ledgerMode === 'core' ? core : ledger; },
    get analytics() { return s.analytics ? analytics : undefined; },
  },
  log: () => {},
};
before(async () => {
  ({ db, drop } = await testDb());
  await migrate(db);
  await migrateLedger(db);
  core = evidenceLedger(db, STREAM, 300_000);
  deps.db = db;
  h = await startApp(deps);
});
after(async () => { await h.close(); await drop(); });
beforeEach(async () => {
  await db.query('truncate customers, kyb_cases, events, payouts, transfers, checkpoints cascade');
  Object.assign(s, { provider: 'GREEN', list: baseList, checkedAt: () => new Date(), platform: 'ok', rpc: [], ledgerMode: 'ok', analytics: null });
  s.ledger = { [HASH]: [paid()] };
});

let accountSeq = 0;
const business = async (name: string, extra: Record<string, string> = {}, t: Tenant = A) => {
  const r = await h.call('PUT', '/customer', {
    key: t.callbackApiKey,
    body: { account: `GACCOUNT${++accountSeq}`, type: 'sep31-receiver', 'organization.name': name, 'organization.address_country_code': 'DEU', ...extra },
  });
  assert.equal(r.status, 200);
  await h.app.idle();
  return r.json.id as string;
};
const tx = (o: { id?: string; status?: string; sender?: string | null; receiver?: string | null; updatedAt?: string; sep?: string } = {}) => {
  const t = structuredClone(TEMPLATE.payload.transaction);
  t.id = o.id ?? t.id;
  t.status = o.status ?? t.status;
  t.sep = o.sep ?? t.sep;
  t.updated_at = o.updatedAt ?? t.updated_at;
  t.customers = { sender: o.sender ? { id: o.sender } : null, receiver: o.receiver ? { id: o.receiver } : null };
  return t;
};
const event = async (transaction: unknown, o: { id?: string; type?: string; key?: string } = {}) => {
  const r = await h.call('POST', '/event', {
    key: o.key ?? A.callbackApiKey,
    body: { id: o.id ?? randomUUID(), timestamp: new Date().toISOString(), type: o.type ?? 'transaction_status_changed', payload: { transaction } },
  });
  await h.app.idle();
  return r;
};
const decisions = async (txId = TEMPLATE.payload.transaction.id, tenant = A.id) =>
  (await db.query('select * from gate_decisions where tenant_id = $1 and transaction_id = $2 order by id', [tenant, txId])).rows;
const last = async (txId?: string) => (await decisions(txId)).at(-1);
const methods = () => s.rpc.map(r => r.method);
const review = (kind: 'kyb' | 'payout', id: string, body: unknown, key = A.callbackApiKey) => h.call('POST', `/reviews/${kind}/${id}`, { key, body });

test('an approved business with clear screening and a confirmed transfer is released once', async () => {
  const receiver = await business('Receiver GmbH');
  const sender = await business('Sender AG');
  const r = await event(tx({ receiver, sender }));
  assert.equal(r.status, 200);
  const d = await last();
  assert.equal(d.gate, 'RELEASE');
  assert.deepEqual(d.reasons, []);
  assert.deepEqual(d.actions, ['notify_offchain_funds_sent']);
  assert.equal(d.action_error, null);
  assert.ok(d.latency_ms >= 0);
  assert.equal(d.snapshot.names.listVersion, baseList.version);
  assert.equal(d.snapshot.ledger.status, 'CONFIRMED');
  assert.deepEqual(s.rpc, [{ url: A.platformUrl, key: 'pk-a', method: 'notify_offchain_funds_sent', params: s.rpc[0].params }]);
  assert.equal(s.rpc[0].params.transaction_id, TEMPLATE.payload.transaction.id);
});

test('a receiver that still needs data is held and the platform is told to ask for it', async () => {
  const receiver = (await h.call('PUT', '/customer', { key: A.callbackApiKey, body: { account: 'GNEEDS', 'organization.name': 'Half Data Ltd' } })).json.id;
  await h.app.idle();
  await event(tx({ receiver }));
  const d = await last();
  assert.equal(d.gate, 'HOLD');
  assert.deepEqual(d.reasons, ['KYB_NEEDS_INFO']);
  assert.deepEqual(s.rpc.map(r => [r.method, r.params.customer_id]), [['notify_customer_info_updated', receiver]]);
  await event(tx({ receiver, status: 'pending_customer_info_update', updatedAt: '2026-12-14T10:01:00Z' }));
  s.rpc = [];
  await h.call('PUT', '/customer', { key: A.callbackApiKey, body: { id: receiver, 'organization.address_country_code': 'DEU' } });
  await h.app.idle();
  assert.equal((await last()).gate, 'RELEASE');
  assert.deepEqual(methods(), ['notify_customer_info_updated', 'notify_offchain_funds_sent']);
});

test('KYB under review holds the payout in REVIEW; approving the case releases it', async () => {
  const receiver = await business('Unknown Registry GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await event(tx({ receiver }));
  assert.deepEqual([(await last()).gate, (await last()).reasons], ['REVIEW', ['KYB_REVIEW']]);
  assert.deepEqual(s.rpc, []);
  const r = await review('kyb', receiver, { state: 'APPROVED', reviewer: 'alice@anchor', note: 'registry extract checked' });
  assert.equal(r.status, 200);
  await h.app.idle();
  assert.equal((await last()).gate, 'RELEASE');
  assert.deepEqual(methods(), ['notify_offchain_funds_sent']);
  const manual = (await db.query(`select state, policy_version, snapshot from decisions where policy_version = 'manual-review'`)).rows[0];
  assert.equal(manual.state, 'APPROVED');
  assert.equal(manual.snapshot.reviewer, 'alice@anchor');
  assert.equal((await review('kyb', receiver, { state: 'APPROVED', reviewer: 'bob' })).status, 409);
});

test('a payout reviewer cannot release past an open KYB review', async () => {
  const receiver = await business('Unknown Registry GmbH', { 'organization.lei': NOT_FOUND_LEI });
  await event(tx({ receiver }));
  const r = await review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE', reviewer: 'alice' });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /KYB/);
  assert.deepEqual(s.rpc, []);
});

test('a counterparty on a newer list version goes to REVIEW with the match explained; a reviewer can release it', async () => {
  s.list = parseSdn(Buffer.from(sdnXml.replace('<firstName>Sang Man</firstName>', '<firstName>Chol Su</firstName>')));
  const receiver = await business('Receiver GmbH');
  const sender = await business('Kim Sang Man Trading');
  s.list = parseSdn(Buffer.from(sdnXml.replace('12/02/2026', '12/09/2026')));
  await event(tx({ receiver, sender }));
  const d = await last();
  assert.equal(d.gate, 'REVIEW');
  assert.ok(d.reasons.includes('SANCTIONS_POSSIBLE_MATCH'));
  assert.equal(d.snapshot.names.listVersion, s.list!.version);
  assert.equal(d.snapshot.names.matches[0].uid, 43377);
  const r = await review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE', reviewer: 'alice@anchor', note: 'different entity, DOB mismatch' });
  assert.equal(r.status, 200);
  const m = await last();
  assert.deepEqual([m.gate, m.policy_version, m.snapshot.reviewer], ['RELEASE', 'manual-review', 'alice@anchor']);
  assert.deepEqual(methods(), ['notify_offchain_funds_sent']);
});

test('a sender address on the SDN digital-currency list goes to REVIEW', async () => {
  s.list = parseSdn(Buffer.from(sdnXml.replace('Digital Currency Address - XBT', 'Digital Currency Address - XLM').replace('1D6gG9iKEhPitTcWRJiniuj1jYM2hNeAfJ', SENDER_G)));
  const receiver = await business('Receiver GmbH');
  await event(tx({ receiver }));
  const d = await last();
  assert.deepEqual([d.gate, d.reasons], ['REVIEW', ['SANCTIONS_POSSIBLE_MATCH']]);
  assert.deepEqual(d.snapshot.addresses.sdnMatches[0].currencies, ['XLM']);
});

test('a rejected receiver rejects the payout through notify_transaction_error', async () => {
  s.provider = 'RED_FINAL';
  const receiver = await business('Rejected Ltd');
  await event(tx({ receiver }));
  assert.equal((await last()).gate, 'REJECT');
  assert.deepEqual(methods(), ['notify_transaction_error']);
});

test('an applied REJECT or info request is not sent again by the re-gate job', async () => {
  s.provider = 'RED_FINAL';
  const rejected = await business('Rejected Ltd');
  await event(tx({ receiver: rejected }));
  const needs = (await h.call('PUT', '/customer', { key: A.callbackApiKey, body: { account: 'GNEEDS2', 'organization.name': 'Half Data Ltd' } })).json.id;
  await h.app.idle();
  await event(tx({ id: 'tx-needs', receiver: needs }));
  s.rpc = [];
  await regateOpenPayouts(deps);
  await regateOpenPayouts(deps);
  assert.deepEqual(s.rpc, []);
  assert.equal((await decisions()).length, 1);
  assert.equal((await decisions('tx-needs')).length, 1);
});

test('non-SEP-31 and non-gateable events are acknowledged without a gate decision', async () => {
  const receiver = await business('Receiver GmbH');
  assert.equal((await event(tx({ receiver, sep: '24' }))).status, 200);
  assert.equal(Number((await db.query('select count(*) from payouts')).rows[0].count), 0);
  assert.equal((await event(tx({ receiver, status: 'pending_sender' }), { type: 'transaction_created' })).status, 200);
  assert.equal((await db.query('select status from payouts')).rows[0].status, 'pending_sender');
  assert.equal((await event({ id: 'x' }, { type: 'quote_created' })).status, 200);
  assert.equal((await decisions()).length, 0);
});

test('a stale or missing sanctions list holds and never releases', async () => {
  const receiver = await business('Receiver GmbH');
  s.checkedAt = () => new Date(Date.now() - 25 * 3600_000);
  await event(tx({ receiver }));
  assert.deepEqual([(await last()).gate, (await last()).reasons], ['HOLD', ['PROVIDER_UNAVAILABLE']]);
  s.list = null;
  await event(tx({ receiver, updatedAt: '2026-12-14T10:02:00Z' }));
  assert.equal((await last()).gate, 'HOLD');
  assert.deepEqual(s.rpc, []);
});

test('no evidence core, an unreachable one, or no closed-ledger transfer holds with LEDGER_UNCONFIRMED', async () => {
  const receiver = await business('Receiver GmbH');
  for (const setup of [() => { s.ledgerMode = 'none'; }, () => { s.ledgerMode = 'throw'; }, () => { s.ledgerMode = 'ok'; s.ledger = {}; }]) {
    setup();
    await event(tx({ receiver }));
    const d = await last();
    assert.deepEqual([d.gate, d.reasons], ['HOLD', ['LEDGER_UNCONFIRMED']]);
  }
  assert.deepEqual(s.rpc, []);
});

test('a transfer that is short, in another asset or to another account holds with LEDGER_UNCONFIRMED', async () => {
  const receiver = await business('Receiver GmbH');
  const wrong: [string, Partial<LedgerTransfer>, string][] = [
    ['short', { amount: 999_999_999n }, '999999999'],
    ['other-asset', { asset: 'EURC:GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO' }, '0'],
    ['other-account', { to: 'GOTHERACCOUNTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }, '0'],
  ];
  for (const [id, o, received] of wrong) {
    s.ledger = { [HASH]: [paid(o)] };
    await event(tx({ receiver, id }));
    const d = await last(id);
    assert.deepEqual([d.gate, d.reasons, d.snapshot.ledger.status], ['HOLD', ['LEDGER_UNCONFIRMED'], 'MISMATCH'], id);
    assert.deepEqual(d.snapshot.ledger.expected, { asset: USDC, to: DEST_G, amount: '1000000000' });
    assert.equal(d.snapshot.ledger.received, received);
  }
  assert.deepEqual(s.rpc, []);
});

test('the amount is compared exactly in stroops and several transfers add up', async () => {
  const receiver = await business('Receiver GmbH');
  const cases: [string, string, bigint[], string][] = [
    ['exact', '0.1', [1_000_000n], 'RELEASE'],
    ['one-stroop-short', '0.1', [999_999n], 'HOLD'],
    ['two-transfers', '100', [600_000_000n, 400_000_000n], 'RELEASE'],
    ['overpaid', '100.0000000', [1_000_000_001n], 'RELEASE'],
  ];
  for (const [id, amount, amounts, gate] of cases) {
    s.ledger = { [HASH]: amounts.map(a => paid({ amount: a })) };
    const t = tx({ receiver, id });
    t.amount_expected.amount = amount;
    await event(t);
    assert.equal((await last(id)).gate, gate, id);
  }
});

test('a transaction with no usable amount, destination or Stellar transaction cannot be confirmed', async () => {
  const receiver = await business('Receiver GmbH');
  const broken: [string, (t: Record<string, any>) => void, string][] = [
    ['no-destination', t => { delete t.destination_account; }, 'MISMATCH'],
    ['bad-amount', t => { t.amount_expected.amount = '1e2'; }, 'MISMATCH'],
    ['zero-amount', t => { t.amount_expected.amount = '0'; }, 'MISMATCH'],
    ['no-stellar-transaction', t => { t.stellar_transactions = []; }, 'NOT_FOUND'],
  ];
  for (const [id, breakIt, status] of broken) {
    const t = tx({ receiver, id });
    breakIt(t);
    await event(t);
    const d = await last(id);
    assert.deepEqual([d.gate, d.reasons, d.snapshot.ledger.status], ['HOLD', ['LEDGER_UNCONFIRMED'], status], id);
  }
  assert.deepEqual(s.rpc, []);
});

test('the evidence core confirms an ingested transfer; before ingestion and while it lags the payout holds', async () => {
  const HASH2 = 'b'.repeat(64);
  const ingested = (txHash: string, n: number): Transfer => ({
    eventId: `000000000000000000${n}-0000000001`, ledger: 100 + n, closedAt: new Date(), txHash, opIndex: 0,
    contractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', kind: 'transfer', asset: USDC, from: SENDER_G, to: DEST_G,
    amount: 1_000_000_000n, toMuxedId: null, memoType: 'none', memo: null, feePayer: SENDER_G, feeCharged: 100n, authNonce: null,
  });
  const held = async (id: string, error: RegExp) => {
    const d = await last(id);
    assert.deepEqual([d.gate, d.reasons, d.snapshot.ledger.status], ['HOLD', ['LEDGER_UNCONFIRMED'], 'UNAVAILABLE'], id);
    assert.match(d.snapshot.ledger.error, error);
  };
  s.ledgerMode = 'core';
  const receiver = await business('Receiver GmbH');
  await event(tx({ receiver, id: 'early' }));
  await held('early', /ingested nothing/);
  await withTx(db, c => writePage(c, { transfers: [ingested(HASH, 1), ingested(HASH2, 2)], issues: [], checkpoint: { stream: STREAM, lastLedger: 200, cursor: null } }));
  await db.query(`update checkpoints set updated_at = now() - interval '10 minutes'`);
  const lagging = tx({ receiver, id: 'lagging' });
  lagging.stellar_transactions[0].id = HASH2;
  await event(lagging);
  await held('lagging', /lagging/);
  assert.deepEqual(s.rpc, []);
  await db.query('update checkpoints set updated_at = now()');
  assert.equal(await regateOpenPayouts(deps), 2);
  for (const id of ['early', 'lagging']) {
    const d = await last(id);
    assert.deepEqual([d.gate, d.snapshot.ledger.status, d.snapshot.ledger.received], ['RELEASE', 'CONFIRMED', '1000000000'], id);
    assert.ok(d.latency_ms < 2000);
  }
  assert.deepEqual(methods(), ['notify_offchain_funds_sent', 'notify_offchain_funds_sent']);
  s.rpc = [];
  await regateOpenPayouts(deps);
  assert.deepEqual(s.rpc, []);
});

test('the pluggable analytics provider: an outage holds, a match reviews', async () => {
  const receiver = await business('Receiver GmbH');
  s.analytics = 'throw';
  await event(tx({ receiver }));
  assert.deepEqual([(await last()).gate, (await last()).reasons], ['HOLD', ['PROVIDER_UNAVAILABLE']]);
  s.analytics = 'match';
  await event(tx({ receiver }));
  assert.deepEqual([(await last()).gate, (await last()).reasons], ['REVIEW', ['SANCTIONS_POSSIBLE_MATCH']]);
});

test('a platform failure on RELEASE is recorded and retried by the re-gate job', async () => {
  const receiver = await business('Receiver GmbH');
  s.platform = 'http500';
  await event(tx({ receiver }));
  const d = await last();
  assert.equal(d.gate, 'RELEASE');
  assert.match(d.action_error, /HTTP 500/);
  s.platform = 'ok';
  s.rpc = [];
  assert.equal(await regateOpenPayouts(deps), 1);
  assert.equal((await last()).action_error, null);
  assert.deepEqual(methods(), ['notify_offchain_funds_sent']);
  s.rpc = [];
  await regateOpenPayouts(deps);
  assert.deepEqual(s.rpc, []);
});

test('a JSON-RPC error from the platform is recorded without failing the event', async () => {
  const receiver = await business('Receiver GmbH');
  s.platform = 'rpcError';
  assert.equal((await event(tx({ receiver }))).status, 200);
  assert.match((await last()).action_error, /-32600.*invalid status/);
});

test('the same event delivered twice is processed once', async () => {
  const receiver = await business('Receiver GmbH');
  const t = tx({ receiver });
  await event(t, { id: 'evt-1' });
  await event(t, { id: 'evt-1' });
  assert.equal((await decisions()).length, 1);
  assert.deepEqual(methods(), ['notify_offchain_funds_sent']);
});

test('two events for one payout at once release it once', async () => {
  const receiver = await business('Receiver GmbH');
  await Promise.all([event(tx({ receiver }), { id: 'evt-a' }), event(tx({ receiver }), { id: 'evt-b' })]);
  assert.deepEqual(methods(), ['notify_offchain_funds_sent']);
  assert.equal((await decisions()).filter(d => d.gate === 'RELEASE').length, 1);
});

test('an older status event does not roll the payout back', async () => {
  const receiver = await business('Receiver GmbH');
  s.ledgerMode = 'none';
  await event(tx({ receiver, updatedAt: '2026-12-14T10:00:04Z' }));
  await event(tx({ receiver, status: 'pending_sender', updatedAt: '2026-12-14T09:59:00Z' }), { type: 'transaction_created' });
  assert.equal((await db.query('select status from payouts')).rows[0].status, 'pending_receiver');
});

test('a failed RELEASE is not retried once KYB has moved to REVIEW', async () => {
  const receiver = await business('Receiver GmbH');
  s.platform = 'http500';
  await event(tx({ receiver }));
  s.platform = 'ok';
  s.rpc = [];
  await h.call('PUT', '/customer', { key: A.callbackApiKey, body: { id: receiver, 'organization.lei': NOT_FOUND_LEI } });
  await h.app.idle();
  await regateOpenPayouts(deps);
  assert.equal((await last()).gate, 'REVIEW');
  assert.deepEqual(s.rpc, []);
});

test('two reviewers resolving one payout: one wins, the other gets 409', async () => {
  const receiver = await business('Receiver GmbH');
  s.analytics = 'match';
  await event(tx({ receiver }));
  const [r1, r2] = await Promise.all([
    review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE', reviewer: 'alice' }),
    review('payout', TEMPLATE.payload.transaction.id, { gate: 'REJECT', reviewer: 'bob' }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.equal(s.rpc.length, 1);
});

test('an event sent with another tenant key never touches the first tenant', async () => {
  const receiver = await business('Receiver GmbH');
  await event(tx({ receiver }), { key: B.callbackApiKey });
  const bd = await decisions(TEMPLATE.payload.transaction.id, B.id);
  assert.deepEqual([bd[0].gate, bd[0].reasons], ['HOLD', ['KYB_PENDING']]);
  assert.equal((await decisions()).length, 0);
  assert.ok(s.rpc.every(r => r.url === B.platformUrl));
  assert.equal((await review('kyb', receiver, { state: 'APPROVED', reviewer: 'mallory' }, B.callbackApiKey)).status, 404);
});

test('a payout completed without a RELEASE is flagged as a gate bypass', async () => {
  const receiver = await business('Receiver GmbH');
  s.ledgerMode = 'none';
  await event(tx({ receiver }));
  await event(tx({ receiver, status: 'completed', updatedAt: '2026-12-14T10:05:00Z' }));
  assert.ok((await db.query('select bypass_detected_at from payouts')).rows[0].bypass_detected_at);
});

test('a payout completed after our RELEASE is not a bypass', async () => {
  const receiver = await business('Receiver GmbH');
  await event(tx({ receiver }));
  await event(tx({ receiver, status: 'completed', updatedAt: '2026-12-14T10:05:00Z' }));
  assert.equal((await db.query('select bypass_detected_at from payouts')).rows[0].bypass_detected_at, null);
});

test('a reviewer cannot release a HOLD, and must name themselves', async () => {
  const receiver = await business('Receiver GmbH');
  s.ledgerMode = 'none';
  await event(tx({ receiver }));
  assert.equal((await review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE', reviewer: 'alice' })).status, 409);
  s.ledgerMode = 'ok';
  s.analytics = 'match';
  await event(tx({ receiver }));
  assert.equal((await review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE' })).status, 400);
  assert.equal((await review('payout', TEMPLATE.payload.transaction.id, { gate: 'APPROVE', reviewer: 'alice' })).status, 400);
  assert.equal((await review('payout', 'no-such-tx', { gate: 'RELEASE', reviewer: 'alice' })).status, 404);
  s.analytics = null;
  s.checkedAt = () => new Date(Date.now() - 25 * 3600_000);
  assert.equal((await review('payout', TEMPLATE.payload.transaction.id, { gate: 'RELEASE', reviewer: 'alice' })).status, 409);
  assert.deepEqual(s.rpc, []);
});

test('gate latency is recorded and stays low against a full-size list', async () => {
  const entries = Array.from({ length: 20_000 }, (_, i) => ({ ...baseList.entries[i % 3], uid: 1_000_000 + i }));
  s.list = { ...baseList, version: 'synthetic-20k', recordCount: entries.length, entries };
  const receiver = await business('Receiver GmbH');
  await event(tx({ receiver }));
  const d = await last();
  assert.equal(d.gate, 'RELEASE');
  assert.ok(d.latency_ms < 2000, `gate took ${d.latency_ms} ms`);
});

test('an event that fails mid-processing is not marked seen and is processed on redelivery', async () => {
  const receiver = await business('Receiver GmbH');
  await db.query('alter table gate_decisions rename to gate_decisions_off');
  try {
    assert.equal((await event(tx({ receiver }), { id: 'evt-retry' })).status, 500);
  } finally {
    await db.query('alter table gate_decisions_off rename to gate_decisions');
  }
  assert.equal(Number((await db.query(`select count(*) from events where id = 'evt-retry'`)).rows[0].count), 0);
  assert.equal((await event(tx({ receiver }), { id: 'evt-retry' })).status, 200);
  assert.equal((await last()).gate, 'RELEASE');
});

test('malformed events are 400', async () => {
  assert.equal((await h.call('POST', '/event', { key: A.callbackApiKey, body: { type: 'transaction_created', payload: {} } })).status, 400);
  assert.equal((await event({ sep: '31', status: 'pending_receiver' })).status, 400);
});
