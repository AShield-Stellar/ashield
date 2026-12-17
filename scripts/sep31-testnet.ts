// SEP-31 payments through the reference Anchor Platform 5.0.1 (Docker, localhost) on Stellar TESTNET, with AShield as the
// SEP-12 KYB callback and the payout gate: SEP-10 auth, SEP-12 customers, POST /sep31/transactions, a real USDC payment,
// the platform event reaching AShield, the gate decision applied through the Platform API.
// Run: node --env-file-if-exists=.env.local scripts/sep31-testnet.ts [--keep]   (--keep leaves the containers running)
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Keypair, Memo, Networks, WebAuth } from '@stellar/stellar-sdk';
import { ingestOnce } from '@revrecon/evidence-core';
import { regateOpenPayouts } from '../src/payouts.ts';
import type { Tenant } from '../src/server.ts';
import {
  account, assertNoSecrets, assertTestnet, buyUsdc, explorer, fundWithUsdcTrustline, payUsdc, rpc, secret, startAShield,
  HORIZON_URL, PROVIDER_DOUBLE, RPC_URL, USDC, USDC_CONTRACT, USDC_ID,
} from './testnet.ts';

const COMPOSE = fileURLToPath(new URL('../docker/compose.yaml', import.meta.url));
const SEP = 'http://localhost:8080';
const PLATFORM = 'http://127.0.0.1:8085/';
const HOME_DOMAIN = 'localhost:8080';
const CALLBACK_PORT = 8081;
const STREAM = 'sep31-run';
const IMAGES = ['stellar/anchor-platform:5.0.1', 'postgres:15.2-alpine', 'confluentinc/cp-kafka:7.4.3'];
const hex = () => randomBytes(32).toString('hex');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toISOString();

await assertTestnet();
const sender = account('TESTNET_SENDER_SECRET');
const anchor = account('TESTNET_ANCHOR_SECRET');
const signing = account('AP_SEP10_SIGNING_SEED');
const env = {
  AP_DB_PASSWORD: secret('AP_DB_PASSWORD', hex), AP_SEP10_JWT_SECRET: secret('AP_SEP10_JWT_SECRET', hex),
  AP_CALLBACK_API_KEY: secret('AP_CALLBACK_API_KEY', hex), AP_PLATFORM_API_KEY: secret('AP_PLATFORM_API_KEY', hex),
  AP_SEP10_SIGNING_SEED: signing.secret(), AP_SEP10_SIGNING_KEY: signing.publicKey(), AP_DISTRIBUTION_ACCOUNT: anchor.publicKey(),
};
const SECRETS = [env.AP_DB_PASSWORD, env.AP_SEP10_JWT_SECRET, env.AP_CALLBACK_API_KEY, env.AP_PLATFORM_API_KEY];
const TENANT: Tenant = { id: 'reference-ap-501', callbackApiKey: env.AP_CALLBACK_API_KEY, platformUrl: PLATFORM, platformApiKey: env.AP_PLATFORM_API_KEY };

function docker(...args: string[]): string {
  const r = spawnSync('docker', args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 4).join(' ')} failed with status ${r.status}`);
  return r.stdout;
}
const compose = (...args: string[]) => docker('compose', '-f', COMPOSE, ...args);

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, seconds = 180): Promise<T> {
  for (let i = 0; i < seconds; i++) {
    const v = await probe().catch(() => null);
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

console.log('funding throwaway testnet accounts...');
for (const kp of [sender, anchor]) await fundWithUsdcTrustline(kp);
await buyUsdc(sender, '3');

const a = await startAShield({ schema: 'ashield_sep31', tenant: TENANT, stream: STREAM });
const callbacks: Record<string, number> = {};
const rates: { sellAsset: string | null; sellAmount: string | null }[] = [];
function rate(url: URL, res: http.ServerResponse) {
  const amount = url.searchParams.get('sell_amount');
  rates.push({ sellAsset: url.searchParams.get('sell_asset'), sellAmount: amount });
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ rate: { price: '1', sell_amount: amount, buy_amount: amount } }));
}
const front = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const key = `${req.method} ${url.pathname.replace(/\/[0-9a-f-]{36}$/, '/:id')}`;
  callbacks[key] = (callbacks[key] ?? 0) + 1;
  if (url.pathname === '/rate') return rate(url, res);
  a.app.server.emit('request', req, res);
});
await new Promise<void>(r => front.listen(CALLBACK_PORT, '127.0.0.1', r));

console.log('starting the reference Anchor Platform 5.0.1 (docker compose up)...');
compose('up', '-d');
await until('the SEP server', async () => (await fetch(`${SEP}/.well-known/stellar.toml`)).ok, 240);

async function platformRpc(method: string, params: Record<string, unknown>): Promise<any> {
  const r = await fetch(PLATFORM, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.AP_PLATFORM_API_KEY },
    body: JSON.stringify([{ jsonrpc: '2.0', id: randomUUID(), method, params }]),
  });
  if (!r.ok) throw new Error(`platform ${method}: HTTP ${r.status}`);
  const [res] = await r.json() as any[];
  if (res.error) throw new Error(`platform ${method}: ${res.error.message}`);
  return res.result;
}
await until('the Platform API', async () => (await fetch(`${PLATFORM}health`)).ok, 120);

async function sep10(kp: Keypair): Promise<string> {
  const c = await (await fetch(`${SEP}/auth?account=${kp.publicKey()}&home_domain=${HOME_DOMAIN}`)).json() as any;
  if (c.network_passphrase !== Networks.TESTNET) throw new Error('SEP-10 challenge is not for Stellar testnet');
  const { tx } = WebAuth.readChallengeTx(c.transaction, signing.publicKey(), Networks.TESTNET, HOME_DOMAIN, HOME_DOMAIN);
  tx.sign(kp);
  const r = await fetch(`${SEP}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transaction: tx.toXDR() }) });
  const { token } = await r.json() as any;
  if (!token) throw new Error(`SEP-10 token request failed: HTTP ${r.status}`);
  return token;
}
const token = await sep10(sender);
const sepApi = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(SEP + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};

type Customer = {
  label: string; type: string; id: string; viaPlatformSep12: { putStatus: number; statusAfterPut: string; missingFields: string[] };
  outOfBandIntake: string[]; sep12StatusViaPlatform: string; decision: { state: string; reasons: string[]; policy: string; latencyMs: number } | null;
};
const customers: Customer[] = [];
let memo = 0;
async function business(label: string, type: string, fields: Record<string, string>): Promise<Customer> {
  const put = await sepApi('PUT', '/sep12/customer', { account: sender.publicKey(), memo: String(++memo), memo_type: 'id', type, ...fields });
  if (put.status >= 300 || !put.json?.id) throw new Error(`SEP-12 PUT /customer through the platform failed: HTTP ${put.status} ${JSON.stringify(put.json)}`);
  const id = put.json.id as string;
  const afterPut = (await sepApi('GET', `/sep12/customer?id=${id}&type=${type}`)).json;
  await a.api('PUT', '/customer', { id, ...fields });
  const after = (await sepApi('GET', `/sep12/customer?id=${id}&type=${type}`)).json;
  const [d] = (await a.db.query('select dd.state, dd.reasons, dd.policy_version, dd.latency_ms from customers c join decisions dd on dd.id = c.decision_id where c.id = $1', [id])).rows;
  const c: Customer = {
    label, type, id, viaPlatformSep12: { putStatus: put.status, statusAfterPut: afterPut?.status, missingFields: Object.keys(afterPut?.fields ?? {}) },
    outOfBandIntake: Object.keys(fields), sep12StatusViaPlatform: after?.status,
    decision: d ? { state: d.state, reasons: d.reasons, policy: d.policy_version, latencyMs: d.latency_ms } : null,
  };
  customers.push(c);
  return c;
}

console.log('SEP-12: registering the businesses through the platform...');
const sdn = a.list.list.entries.find(e => e.type === 'Entity' && e.names.some(n => n.kind === 'primary' && /^[A-Za-z][A-Za-z .,&-]+$/.test(n.name) && n.name.split(' ').length >= 3));
if (!sdn) throw new Error('no Latin-script SDN entity found to drive the stopped payout');
const sendingBusiness = await business('sending business', 'sep31-sender', { 'organization.name': 'Demo Sending Anchor GmbH', 'organization.address_country_code': 'DEU' });
const cleanReceiver = await business('receiving business with an LEI (GLEIF itself)', 'sep31-receiver', {
  'organization.name': 'Global Legal Entity Identifier Foundation', 'organization.address_country_code': 'CHE',
  'organization.registration_number': 'CHE200595965', 'organization.lei': '506700GE1G29325QX363',
});
const listedReceiver = await business('receiving business whose name is on the OFAC SDN list', 'sep31-receiver', {
  'organization.name': sdn.names.find(n => n.kind === 'primary')!.name, 'organization.address_country_code': 'DEU',
});

const watch = { contractIds: [USDC_CONTRACT], addresses: [anchor.publicKey()] };
const ingestErrors: string[] = [];
async function ledgerJob() {
  try {
    await ingestOnce({ db: a.db, rpc, stream: STREAM, watch, startLedger: (await rpc.getHealth()).latestLedger });
  } catch (e) {
    ingestErrors.push(e instanceof Error ? e.message : String(e));
  }
  await regateOpenPayouts(a.deps);
}
await ledgerJob();

type Payout = {
  label: string; expected: string; platformTransactionId: string; receiver: string;
  deposit: { account: string; memoType: string; memo: string } | null; payment: { hash: string; ledger: number; link: string; amount: string } | null;
  platformStatuses: { at: string; status: string }[]; review: Record<string, unknown> | null; gateDecisions: unknown[]; platformTransaction: unknown; bypassFlagged: boolean;
};
const payouts: Payout[] = [];
const status = async (p: Payout) => {
  const s = (await platformRpc('get_transaction', { transaction_id: p.platformTransactionId })).status as string;
  if (p.platformStatuses.at(-1)?.status !== s) p.platformStatuses.push({ at: now(), status: s });
  return s;
};
const latestGate = async (p: Payout) =>
  (await a.db.query('select gate from gate_decisions where transaction_id = $1 order by id desc limit 1', [p.platformTransactionId])).rows[0]?.gate as string | undefined;

async function startPayout(label: string, expected: string, receiver: Customer): Promise<Payout> {
  const post = await sepApi('POST', '/sep31/transactions', {
    amount: '1', asset_code: USDC.code, asset_issuer: USDC.issuer, sender_id: sendingBusiness.id, receiver_id: receiver.id, funding_method: 'SEPA', fields: { transaction: {} },
  });
  if (!post.json?.id) throw new Error(`POST /sep31/transactions failed: HTTP ${post.status} ${JSON.stringify(post.json)}`);
  const p: Payout = {
    label, expected, platformTransactionId: post.json.id, receiver: receiver.label, deposit: null, payment: null,
    platformStatuses: [], review: null, gateDecisions: [], platformTransaction: null, bypassFlagged: false,
  };
  payouts.push(p);
  await status(p);
  await until('the transaction_created event at AShield', () => latestGate(p), 60);
  await platformRpc('request_onchain_funds', {
    transaction_id: p.platformTransactionId, message: 'anchor business-server stand-in: funds requested',
    destination_account: anchor.publicKey(), memo: String(randomInt(1, 2 ** 31)), memo_type: 'id',
  });
  await until('pending_sender', async () => (await status(p)) === 'pending_sender', 60);
  const t = (await sepApi('GET', `/sep31/transactions/${p.platformTransactionId}`)).json.transaction;
  p.deposit = { account: t.stellar_account_id, memoType: t.stellar_memo_type, memo: t.stellar_memo };
  if (p.deposit.account !== anchor.publicKey() || p.deposit.memoType !== 'id') throw new Error(`unexpected deposit instructions: ${JSON.stringify(p.deposit)}`);
  const paid = await payUsdc(sender, p.deposit.account, '1', Memo.id(p.deposit.memo));
  p.payment = { hash: paid.hash, ledger: paid.ledger, link: explorer(paid.hash), amount: `1 ${USDC_ID}` };
  return p;
}
async function finish(p: Payout) {
  await status(p);
  const { rows } = await a.db.query('select * from gate_decisions where transaction_id = $1 order by id', [p.platformTransactionId]);
  p.gateDecisions = rows.map(d => ({
    at: d.decided_at.toISOString(), gate: d.gate, reasons: d.reasons, policy: d.policy_version, platformCalls: d.actions, callError: d.action_error, latencyMs: d.latency_ms,
    platformStatusSeen: d.snapshot.transaction.status, kyb: d.snapshot.kyb, names: { status: d.snapshot.names.status, matches: d.snapshot.names.matches.length },
    ledger: d.snapshot.ledger, reviewer: d.snapshot.reviewer ?? null,
  }));
  const t = await platformRpc('get_transaction', { transaction_id: p.platformTransactionId });
  p.platformTransaction = {
    id: t.id, sep: t.sep, kind: t.kind, status: t.status, amount_expected: t.amount_expected, amount_in: t.amount_in, amount_out: t.amount_out,
    destination_account: t.destination_account, memo: t.memo, memo_type: t.memo_type, started_at: t.started_at, transfer_received_at: t.transfer_received_at,
    completed_at: t.completed_at, message: t.message, stellar_transactions: (t.stellar_transactions ?? []).map((s: any) => s.id),
  };
  p.bypassFlagged = (await a.db.query('select bypass_detected_at from payouts where transaction_id = $1', [p.platformTransactionId])).rows[0]?.bypass_detected_at != null;
}

console.log('SEP-31: a payout to the clean business...');
const released = await startPayout('approved businesses, clean screening, transfer confirmed on testnet', 'RELEASE, platform transaction completed', cleanReceiver);
await until('the release to complete', async () => { await ledgerJob(); return (await status(released)) === 'completed'; });
await until('the completed event at AShield', async () => (await a.db.query(`select 1 from payouts where transaction_id = $1 and status = 'completed'`, [released.platformTransactionId])).rowCount);
await finish(released);

console.log('SEP-31: a payout to the SDN-listed business...');
const stopped = await startPayout('receiver under KYB review for an SDN name match', 'HOLD, then REVIEW, then REJECT after the reviewer rejects the business; platform transaction error', listedReceiver);
await until('the gate to reach REVIEW', async () => { await ledgerJob(); return (await status(stopped)) === 'pending_receiver' && (await latestGate(stopped)) === 'REVIEW'; });
const reviewRequestedAt = now();
const review = await a.api('POST', `/reviews/kyb/${listedReceiver.id}`, { state: 'REJECTED', reviewer: 'demo-compliance-officer', note: 'name matches the SDN entry' });
stopped.review = { requestedAt: reviewRequestedAt, route: 'POST /reviews/kyb/:customerId', httpStatus: review.status, state: review.json?.state };
await until('the rejection to reach the platform', async () => (await status(stopped)) === 'error');
await sleep(3000);
await finish(stopped);

const images = IMAGES.map(i => {
  const [id, size] = docker('image', 'inspect', i, '--format', '{{index .RepoDigests 0}} {{.Size}}').trim().split(' ');
  return { image: i, digest: id.split('@')[1], sizeMB: Math.round(Number(size) / 1e6) };
});
const containers = compose('ps', '--format', '{{.Service}} {{.State}}').trim().split('\n');
const ingested = (await a.db.query('select tx_hash, ledger, to_addr, amount::text, memo_type, memo from transfers order by event_id')).rows;
front.close();
await a.close();
if (!process.argv.includes('--keep')) compose('down', '-v');

const gatesOf = (p: Payout) => (p.gateDecisions as { gate: string; reasons: string[]; platformCalls: string[]; callError: string | null }[]);
const statusesOf = (p: Payout) => p.platformStatuses.map(s => s.status).join();
const checks: [string, boolean][] = [
  ['SEP-10 token issued by the platform for the sending account', token.split('.').length === 3],
  ['5.0.1 drops organization.* on SEP-12 PUT: every business was NEEDS_INFO at AShield until the out-of-band intake', customers.every(c => c.viaPlatformSep12.statusAfterPut === 'NEEDS_INFO')],
  ['sending and clean receiving business ACCEPTED through the platform SEP-12', sendingBusiness.sep12StatusViaPlatform === 'ACCEPTED' && cleanReceiver.sep12StatusViaPlatform === 'ACCEPTED'],
  ['SDN-listed business in review (SEP-12 PROCESSING) with SANCTIONS_POSSIBLE_MATCH', listedReceiver.sep12StatusViaPlatform === 'PROCESSING' && !!listedReceiver.decision?.reasons.includes('SANCTIONS_POSSIBLE_MATCH')],
  ['release path: pending_receiver, pending_sender, pending_receiver, completed', statusesOf(released) === 'pending_receiver,pending_sender,pending_receiver,completed'],
  ['release path: gate HOLD (no transfer yet) then RELEASE with a confirmed transfer, applied by notify_offchain_funds_sent',
    gatesOf(released).map(g => g.gate).join() === 'HOLD,RELEASE' && gatesOf(released)[1].platformCalls.join() === 'notify_offchain_funds_sent' && gatesOf(released)[1].callError === null],
  ['release path: the confirmed transfer is the real payment', (released.platformTransaction as any).stellar_transactions.join() === released.payment?.hash],
  ['release path: not flagged as a gate bypass', !released.bypassFlagged],
  ['the evidence core ingested exactly the two payments', ingested.map(t => t.tx_hash).sort().join() === payouts.map(p => p.payment!.hash).sort().join()],
  ['stopped path: never completed, ends in error', !statusesOf(stopped).includes('completed') && statusesOf(stopped).endsWith('error')],
  ['stopped path: gate HOLD, REVIEW, then REJECT applied by notify_transaction_error',
    gatesOf(stopped).map(g => g.gate).join() === 'HOLD,REVIEW,REJECT' && gatesOf(stopped)[2].platformCalls.join() === 'notify_transaction_error' && gatesOf(stopped)[2].callError === null],
  ['no release carries a reason', payouts.every(p => gatesOf(p).every(g => g.gate !== 'RELEASE' || g.reasons.length === 0))],
];

const pack = {
  generatedAt: now(),
  network: { passphrase: Networks.TESTNET, rpc: RPC_URL, horizon: HORIZON_URL },
  setup: {
    anchorPlatform: 'reference stellar/anchor-platform:5.0.1 in Docker on localhost (SEP server, Platform API, event processor, Stellar observer), compose file docker/compose.yaml',
    images,
    containersDuringRun: containers,
    aShield: `in-process AShield app behind 127.0.0.1:${CALLBACK_PORT} as callback_api.base_url; Platform API ${PLATFORM} with api_key auth`,
    anchorBusinessServerStandIn: 'AShield is not a whole business server. Two things 5.0.1 needs for SEP-31 are done by this script, standing in for the anchor: '
      + 'GET /rate on the callback URL (answered price 1, no fee) and the request_onchain_funds RPC after transaction_created.',
    companyDataIntake: 'out-of-band: 5.0.1 drops SEP-9 organization.* on SEP-12 PUT /customer, so each business was registered through the platform (id, account, memo, type) '
      + 'and its organization.* fields were then sent to AShield PUT /customer directly',
    kybProvider: PROVIDER_DOUBLE,
    registry: 'GLEIF API, live',
    sanctions: { source: 'OFAC SDN', version: a.list.list.version, checkedAt: a.list.checkedAt.toISOString() },
    ledger: `@revrecon/evidence-core 0.1.0 ingesting ${USDC_ID} transfers to the distribution account from ${RPC_URL}`,
  },
  accounts: { sendingAnchor: sender.publicKey(), distribution: anchor.publicKey(), sep10SigningKey: signing.publicKey() },
  callbacksReceived: callbacks,
  rateRequestsAnsweredByStandIn: rates,
  customers,
  payouts,
  ingestedTransfers: ingested.map(t => ({ txHash: t.tx_hash, ledger: t.ledger, to: t.to_addr, amountStroops: t.amount, memoType: t.memo_type, memo: t.memo })),
  ledgerIngestionErrors: ingestErrors,
  checks: checks.map(([name, ok]) => ({ name, ok })),
};
const text = JSON.stringify(pack, null, 2);
const md = [
  '# SEP-31 on the reference Anchor Platform 5.0.1, Stellar testnet',
  '',
  `Generated ${pack.generatedAt} by \`scripts/sep31-testnet.ts\`. Full data: \`sep31-testnet-run.json\`.`,
  '',
  '## Setup',
  '',
  `- Platform: \`stellar/anchor-platform:5.0.1\` in Docker on localhost, with ${IMAGES.slice(1).map(i => `\`${i}\``).join(' and ')}.`,
  '- AShield: SEP-12 callbacks, events and the payout gate, with the RevRecon evidence core as the ledger check.',
  `- KYB provider: ${PROVIDER_DOUBLE}.`,
  `- ${pack.setup.anchorBusinessServerStandIn}`,
  `- Company data: ${pack.setup.companyDataIntake}.`,
  '',
  '## Payouts',
  '',
  ...payouts.flatMap(p => [
    `### ${p.label}`,
    '',
    `- Platform transaction: \`${p.platformTransactionId}\``,
    `- Payment: ${p.payment?.amount}, [${p.payment?.hash}](${p.payment?.link})`,
    `- Platform statuses: ${p.platformStatuses.map(s => s.status).join(' → ')}`,
    `- Gate decisions: ${gatesOf(p).map(g => `${g.gate}${g.reasons.length ? ` (${g.reasons.join(', ')})` : ''}${g.platformCalls.length ? ` via ${g.platformCalls.join(', ')}` : ''}`).join(' → ')}`,
    '',
  ]),
  '## Checks',
  '',
  ...checks.map(([name, ok]) => `- ${ok ? 'PASS' : 'FAIL'}: ${name}`),
  '',
].join('\n');
for (const out of [text, md]) assertNoSecrets(out, [...SECRETS, token]);
mkdirSync(new URL('../docs/evidence/', import.meta.url), { recursive: true });
writeFileSync(new URL('../docs/evidence/sep31-testnet-run.json', import.meta.url), text + '\n');
writeFileSync(new URL('../docs/evidence/sep31-testnet-run.md', import.meta.url), md);

for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
for (const p of payouts) console.log(`${p.label}: platform transaction ${p.platformTransactionId}, ${p.payment?.link}`);
console.log('wrote docs/evidence/sep31-testnet-run.json and sep31-testnet-run.md');
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
