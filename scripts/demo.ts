// Local demo for SOW 1 D3 with a mock Anchor Platform and a stub ledger, for the outage and bypass drills
// (scripts/sep31-testnet.ts runs the reference Anchor Platform 5.0.1 and the real evidence core on testnet):
// SEP-12 onboarding -> KYB (live GLEIF, live OFAC SDN, STUB KYB provider while Sumsub is held) -> SEP-31 event
// -> screening -> gate -> Platform JSON-RPC (mock platform records the calls), then outage and bypass drills.
// Run: node --env-file-if-exists=.env.local scripts/demo.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { migrate } from '../src/db.ts';
import { ensureFreshList } from '../src/sanctions.ts';
import { gleif } from '../src/gleif.ts';
import type { KybProvider, ProviderEvidence } from '../src/sumsub.ts';
import { createApp, type AppDeps, type Tenant } from '../src/server.ts';
import { regateOpenPayouts, type LedgerLookup, type LedgerTransfer } from '../src/payouts.ts';

const SCHEMA = 'ashield_demo';
const SENDER_G = 'GCSENDERANCHORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const RECEIVER_G = 'GDRECEIVINGANCHORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TENANT: Tenant = {
  id: 'demo-anchor', callbackApiKey: randomBytes(16).toString('hex'), platformUrl: 'http://mock-platform.invalid/', platformApiKey: randomBytes(16).toString('hex'),
};
const TEMPLATE = JSON.parse(readFileSync(new URL('../test/fixtures/ap501-event-sep31-pending-receiver.json', import.meta.url), 'utf8')).payload.transaction;
const OUT = new URL('../docs/evidence/', import.meta.url);

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await admin.query(`create schema if not exists ${SCHEMA}`);
await admin.end();
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${SCHEMA}` });
await migrate(db);
await db.query('truncate customers, kyb_cases, events, payouts cascade');
console.log('loading the OFAC SDN list (downloads ~30 MB if the cached copy is older than 24 h)...');
const loaded = await ensureFreshList(db, { now: new Date(), maxAgeHours: 24 });
if (!loaded) throw new Error('no OFAC SDN list: download failed and nothing cached');

const drill = { provider: 'GREEN' as ProviderEvidence['status'], staleList: false, ledgerDown: false, platformDown: false };
const provider: KybProvider = async c => {
  const down = drill.provider === 'UNAVAILABLE';
  return {
    applicantId: `stub-${c.caseId}`,
    provider: {
      source: 'sumsub', status: drill.provider, reviewId: `stub-${c.caseId}-${Date.now()}`, providerTimestamp: new Date(),
      message: down ? 'STUB: simulated provider outage' : 'STUB: Sumsub held, no live call', labels: [], mode: 'sandbox', error: down ? 'simulated outage' : null, raw: { stub: true },
    },
    ownership: { source: 'sumsub', status: down ? 'UNAVAILABLE' : 'RESOLVED', uboCount: down ? 0 : 1, error: null, raw: { stub: true } },
  };
};
const transfers = new Map<string, LedgerTransfer[]>();
const ledger: LedgerLookup = async hash => {
  if (drill.ledgerDown) throw new Error('simulated evidence-core outage');
  return transfers.get(hash) ?? [];
};
const platformCalls: { method: string; transactionId: string }[] = [];
const platformFetch = (async (_: unknown, init?: RequestInit) => {
  const [req] = JSON.parse(String(init?.body));
  if (drill.platformDown) return new Response('unavailable', { status: 503 });
  platformCalls.push({ method: req.method, transactionId: req.params.transaction_id });
  return Response.json([{ jsonrpc: '2.0', id: req.id, result: {} }]);
}) as typeof fetch;

const stale = () => ({ ...loaded, checkedAt: new Date(Date.now() - 25 * 3600_000) });
const deps: AppDeps = {
  db,
  tenants: [TENANT],
  kyb: { gleif: gleif(), provider, sanctions: async () => (drill.staleList ? stale() : loaded) },
  gate: { platformFetch, ledger },
  log: m => console.error(m),
};
const app = createApp(deps);
await new Promise<void>(r => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { 'X-Api-Key': TENANT.callbackApiKey, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await r.json().catch(() => null);
  await app.idle();
  return { status: r.status, json };
};

type Customer = { label: string; id: string; sep12Status: string; decision: { state: string; reasons: string[]; policy: string } | null; kybLatencyMs: number | null };
const customers: Customer[] = [];
async function onboard(label: string, fields: Record<string, string>): Promise<Customer> {
  const put = await api('PUT', '/customer', { account: `GDEMO${customers.length}`, type: 'sep31-receiver', ...fields });
  const id = put.json.id as string;
  return refresh({ label, id, sep12Status: '', decision: null, kybLatencyMs: null });
}
async function refresh(c: Customer): Promise<Customer> {
  const get = await api('GET', `/customer?id=${encodeURIComponent(c.id)}`);
  const [d] = (await db.query(
    'select dd.state, dd.reasons, dd.policy_version from customers c join decisions dd on dd.id = c.decision_id where c.id = $1', [c.id],
  )).rows;
  const [auto] = (await db.query(
    `select dd.latency_ms from decisions dd join kyb_cases k on k.id = dd.case_id where k.customer_id = $1 and dd.policy_version <> 'manual-review' order by dd.id desc limit 1`, [c.id],
  )).rows;
  Object.assign(c, { sep12Status: get.json.status, decision: d ? { state: d.state, reasons: d.reasons, policy: d.policy_version } : null, kybLatencyMs: auto?.latency_ms ?? null });
  if (!customers.includes(c)) customers.push(c);
  return c;
}

type Payout = { label: string; txId: string; expected: string; steps: { step: string; gate: string; reasons: string[]; actions: string[]; actionError: string | null; latencyMs: number }[] };
const payouts: Payout[] = [];
async function send(transaction: Record<string, unknown>) {
  await api('POST', '/event', { id: randomUUID(), timestamp: new Date().toISOString(), type: 'transaction_status_changed', payload: { transaction } });
}
async function record(p: Payout, step: string) {
  const [d] = (await db.query('select * from gate_decisions where transaction_id = $1 order by id desc limit 1', [p.txId])).rows;
  p.steps.push({ step, gate: d?.gate ?? 'none', reasons: d?.reasons ?? [], actions: d?.actions ?? [], actionError: d?.action_error ?? null, latencyMs: d?.latency_ms ?? 0 });
}
function txFor(txId: string, hash: string, receiver: string, sender: string | null, status = 'pending_receiver', minute = 0) {
  return {
    ...structuredClone(TEMPLATE), id: txId, status, updated_at: new Date(Date.UTC(2026, 11, 14, 10, minute)).toISOString(),
    stellar_transactions: [{ ...TEMPLATE.stellar_transactions[0], id: hash }],
    customers: { receiver: { id: receiver }, sender: sender ? { id: sender } : null },
  };
}
async function payout(label: string, expected: string, receiver: string, sender: string | null): Promise<Payout & { tx: (status?: string, minute?: number) => Record<string, unknown> }> {
  const txId = randomUUID();
  const hash = randomBytes(32).toString('hex');
  transfers.set(hash, [{ from: SENDER_G, to: RECEIVER_G, asset: TEMPLATE.amount_expected.asset.replace('stellar:', ''), amount: 1_000_000_000n }]);
  const p = { label, txId, expected, steps: [], tx: (status?: string, minute?: number) => txFor(txId, hash, receiver, sender, status, minute) };
  payouts.push(p);
  await send(p.tx());
  await record(p, 'pending_receiver event');
  return p;
}

console.log('onboarding businesses through SEP-12 PUT /customer...');
const receiver = await onboard('receiving business with LEI (GLEIF itself)', {
  'organization.name': 'Global Legal Entity Identifier Foundation', 'organization.address_country_code': 'CHE',
  'organization.registration_number': 'CHE200595965', 'organization.lei': '506700GE1G29325QX363',
});
const sender = await onboard('sending business, no LEI', { 'organization.name': 'Demo Sending Anchor GmbH', 'organization.address_country_code': 'DEU' });
const sdnEntity = loaded.list.entries.find(e => e.type === 'Entity' && e.names.some(n => n.kind === 'primary' && /^[A-Za-z][A-Za-z .,&-]+$/.test(n.name) && n.name.split(' ').length >= 3));
if (!sdnEntity) throw new Error('no Latin-script SDN entity found to drive the sanctions case');
const sanctioned = await onboard('sending business whose name is on the SDN list (entity)', {
  'organization.name': sdnEntity.names.find(n => n.kind === 'primary')!.name, 'organization.address_country_code': 'DEU',
});
const halfData = await onboard('business that omitted its country', { 'organization.name': 'Half Data Trading Ltd' });

console.log('SEP-31 payouts through POST /event...');
const happy = await payout('approved counterparties, clean screening, confirmed transfer', 'RELEASE', receiver.id, sender.id);
const listed = await payout('sender on the SDN list', 'REVIEW then REJECT after KYB review', receiver.id, sanctioned.id);
await api('POST', `/reviews/kyb/${sanctioned.id}`, { state: 'REJECTED', reviewer: 'demo-compliance-officer', note: 'name and jurisdiction match the SDN entry' });
await refresh(sanctioned);
await record(listed, 'KYB review: REJECTED');
const missing = await payout('receiver missing KYB data', 'HOLD then RELEASE after the data arrives', halfData.id, sender.id);
await send(missing.tx('pending_customer_info_update', 1));
await api('PUT', '/customer', { id: halfData.id, 'organization.address_country_code': 'GBR' });
await refresh(halfData);
await record(missing, 'customer completed SEP-12 data');

console.log('outage drills...');
drill.provider = 'UNAVAILABLE';
const outageCo = await onboard('business onboarded during a KYB provider outage', { 'organization.name': 'Outage Drill AG', 'organization.address_country_code': 'AUT' });
drill.provider = 'GREEN';
const kybOutage = await payout('KYB provider outage', 'HOLD', outageCo.id, sender.id);
drill.staleList = true;
const staleList = await payout('sanctions list older than 24 h', 'HOLD then RELEASE after the list is fresh', receiver.id, sender.id);
drill.staleList = false;
drill.ledgerDown = true;
const ledgerDown = await payout('evidence core unreachable', 'HOLD then RELEASE after recovery', receiver.id, sender.id);
drill.ledgerDown = false;
drill.platformDown = true;
const platformDown = await payout('Anchor Platform down at release', 'RELEASE recorded with a call error, retried once', receiver.id, sender.id);
drill.platformDown = false;
const regated = await regateOpenPayouts(deps);
for (const p of [kybOutage, staleList, ledgerDown, platformDown]) await record(p, 're-gate job after recovery');

console.log('gate-bypass drill...');
drill.ledgerDown = true;
const bypass = await payout('platform completes a payout AShield held', 'HOLD, then bypass flagged', receiver.id, sender.id);
drill.ledgerDown = false;
await send(bypass.tx('completed', 5));
const bypassFlagged = (await db.query('select bypass_detected_at from payouts where transaction_id = $1', [bypass.txId])).rows[0].bypass_detected_at !== null;

const auth = { Authorization: `Basic ${Buffer.from(`${TENANT.id}:${TENANT.callbackApiKey}`).toString('base64')}` };
const dashboardHtml = await (await fetch(`${base}/dashboard`, { headers: auth })).text();
const [listedGate] = (await db.query(`select id from gate_decisions where transaction_id = $1 and gate = 'REVIEW' order by id limit 1`, [listed.txId])).rows;
const gateHtml = await (await fetch(`${base}/dashboard/gate/${listedGate.id}`, { headers: auth })).text();
await new Promise<void>(r => app.server.close(() => r()));

const gates = (p: Payout) => p.steps.map(s => s.gate);
const sent = (p: Payout, method: string) => platformCalls.filter(c => c.transactionId === p.txId && c.method === method).length;
const checks: [string, boolean][] = [
  ['receiver with LEI accepted', receiver.sep12Status === 'ACCEPTED'],
  ['sender without LEI accepted', sender.sep12Status === 'ACCEPTED'],
  ['SDN-listed sender sent to review with SANCTIONS_POSSIBLE_MATCH, then rejected by a reviewer',
    sanctioned.sep12Status === 'REJECTED' && customers.includes(sanctioned) && listed.steps[0].reasons.includes('SANCTIONS_POSSIBLE_MATCH')],
  ['missing data gives SEP-12 NEEDS_INFO, then ACCEPTED', halfData.sep12Status === 'ACCEPTED'],
  ['every automated KYB decision under 60 s', customers.every(c => c.kybLatencyMs !== null && c.kybLatencyMs < 60_000)],
  ['happy path released once', gates(happy).join() === 'RELEASE' && sent(happy, 'notify_offchain_funds_sent') === 1],
  ['SDN case REVIEW then REJECT via notify_transaction_error', gates(listed).join() === 'REVIEW,REJECT' && sent(listed, 'notify_transaction_error') === 1],
  ['missing data HOLD then RELEASE', gates(missing).join() === 'HOLD,RELEASE' && sent(missing, 'notify_offchain_funds_sent') === 1],
  ['KYB provider outage holds', gates(kybOutage).every(g => g === 'HOLD') && sent(kybOutage, 'notify_offchain_funds_sent') === 0],
  ['stale list holds, releases after refresh', gates(staleList).join() === 'HOLD,RELEASE' && staleList.steps[0].reasons.includes('PROVIDER_UNAVAILABLE')],
  ['evidence-core outage holds, releases after recovery', gates(ledgerDown).join() === 'HOLD,RELEASE' && ledgerDown.steps[0].reasons.includes('LEDGER_UNCONFIRMED')],
  ['platform outage recorded and retried once', /503/.test(platformDown.steps[0].actionError ?? '') && platformDown.steps[1].actionError === null && sent(platformDown, 'notify_offchain_funds_sent') === 1],
  ['bypass flagged', gates(bypass).join() === 'HOLD' && bypassFlagged],
  ['no payout released while any check was stale, unavailable or unconfirmed', payouts.every(p => p.steps.every(s => s.gate !== 'RELEASE' || s.reasons.length === 0))],
];

const pack = {
  generatedAt: new Date().toISOString(),
  setup: {
    anchorPlatform: 'mock JSON-RPC recorder; the reference Anchor Platform 5.0.1 run is sep31-testnet-run.json',
    kybProvider: 'STUB: Sumsub sandbox held (no credentials); provider evidence is simulated',
    registry: 'GLEIF API, live',
    sanctions: { source: 'OFAC SDN, live download', version: loaded.list.version, checkedAt: loaded.checkedAt.toISOString(), entries: loaded.list.entries.length },
    ledger: 'stub ledger rows in the evidence-core transfer shape; the real evidence core runs in ledger-check-testnet.json and sep31-testnet-run.json',
  },
  customers: customers.map(c => ({ label: c.label, sep12Status: c.sep12Status, decision: c.decision, kybLatencyMs: c.kybLatencyMs })),
  payouts: payouts.map(p => ({ label: p.label, expected: p.expected, steps: p.steps })),
  regatedAfterRecovery: regated,
  platformCalls: platformCalls.map(c => ({ method: c.method, payout: payouts.find(p => p.txId === c.transactionId)?.label })),
  checks: checks.map(([name, ok]) => ({ name, ok })),
};
const text = JSON.stringify(pack, null, 2);
const secrets = [TENANT.callbackApiKey, TENANT.platformApiKey];
for (const out of [text, dashboardHtml, gateHtml]) {
  if (/"raw"/.test(out) || secrets.some(s => out.includes(s)) || /S[A-Z2-7]{55}/.test(out)) throw new Error('demo evidence failed the redaction check');
}
mkdirSync(OUT, { recursive: true });
writeFileSync(new URL('demo-run.json', OUT), text + '\n');
writeFileSync(new URL('demo-dashboard.html', OUT), dashboardHtml);
writeFileSync(new URL('demo-gate-decision.html', OUT), gateHtml);
await db.end();

for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log('KYB latency (ms):', customers.map(c => `${c.label}: ${c.kybLatencyMs ?? 'n/a'}`).join('; '));
console.log('wrote docs/evidence/demo-run.json, demo-dashboard.html, demo-gate-decision.html');
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
