// Proof of the payout gate's ledger check on Stellar TESTNET: real USDC payments are ingested from the public RPC by the
// RevRecon evidence core and decide real gate outcomes. The Anchor Platform is a call recorder here and the payout events are
// built by this script; scripts/sep31-testnet.ts runs the same check behind the reference Anchor Platform 5.0.1.
// Run: node --env-file-if-exists=.env.local scripts/ledger-check-testnet.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { Asset, Operation } from '@stellar/stellar-sdk';
import { ingestOnce, stellarRpc, type EvidenceRpc } from '@revrecon/evidence-core';
import { regateOpenPayouts } from '../src/payouts.ts';
import type { Tenant } from '../src/server.ts';
import {
  account, assertNoSecrets, assertTestnet, buyUsdc, explorer, fundWithUsdcTrustline, payUsdc, rpc, rpcReached, startAShield, submit,
  HORIZON_URL, PROVIDER_DOUBLE, RPC_URL, USDC_CONTRACT, USDC_ID,
} from './testnet.ts';

const STREAM = 'ledger-check';
const UNREACHABLE_RPC = 'http://127.0.0.1:9/';
const TENANT: Tenant = {
  id: 'testnet-anchor', callbackApiKey: randomBytes(16).toString('hex'), platformUrl: 'http://recorded-platform.invalid/', platformApiKey: randomBytes(16).toString('hex'),
};

await assertTestnet();
const sender = account('TESTNET_SENDER_SECRET');
const anchor = account('TESTNET_ANCHOR_SECRET');
const other = account('TESTNET_OTHER_SECRET');
console.log('funding throwaway testnet accounts and buying test USDC on the testnet DEX...');
for (const kp of [sender, anchor, other]) await fundWithUsdcTrustline(kp);
await buyUsdc(sender, '5');

const platformCalls: { method: string; transactionId: string }[] = [];
const platformFetch = (async (_: unknown, init?: RequestInit) => {
  const [req] = JSON.parse(String(init?.body));
  platformCalls.push({ method: req.method, transactionId: req.params.transaction_id });
  return Response.json([{ jsonrpc: '2.0', id: req.id, result: {} }]);
}) as typeof fetch;
const a = await startAShield({ schema: 'ashield_testnet', tenant: TENANT, stream: STREAM, platformFetch });

const watch = { contractIds: [USDC_CONTRACT], addresses: [anchor.publicKey(), other.publicKey()] };
const ingestion: Record<string, unknown>[] = [];
async function ingest(step: string, url = RPC_URL, client: EvidenceRpc = rpc) {
  try {
    const r = await ingestOnce({ db: a.db, rpc: client, stream: STREAM, watch, startLedger: (await rpc.getHealth()).latestLedger });
    ingestion.push({ step, rpc: url, status: r.status, transfersInserted: r.inserted, throughLedger: r.lastLedger, gaps: r.gaps.length, issues: r.issues });
  } catch (e) {
    ingestion.push({ step, rpc: url, error: e instanceof Error ? e.message : String(e) });
  }
}
await ingest('start the stream at the current ledger');

const put = await a.api('PUT', '/customer', {
  account: anchor.publicKey(), type: 'sep31-receiver', 'organization.name': 'Global Legal Entity Identifier Foundation',
  'organization.address_country_code': 'CHE', 'organization.registration_number': 'CHE200595965', 'organization.lei': '506700GE1G29325QX363',
});
const receiverId = put.json.id as string;
const receiver = (await a.api('GET', `/customer?id=${receiverId}`)).json;

type Payment = { label: string; hash: string; ledger: number; link: string; from: string; to: string; amount: string; rpcStatus?: string };
const payments: Payment[] = [];
async function pay(label: string, to: string, amount: string, asset = 'USDC'): Promise<string> {
  const r = asset === 'USDC' ? await payUsdc(sender, to, amount) : await submit(sender, [Operation.payment({ destination: to, asset: Asset.native(), amount })]);
  payments.push({ label, hash: r.hash, ledger: r.ledger, link: explorer(r.hash), from: sender.publicKey(), to, amount: `${amount} ${asset}` });
  return r.hash;
}
console.log('making real testnet payments...');
const confirmedHash = await pay('1 USDC to the anchor account', anchor.publicKey(), '1');
const shortHash = await pay('0.5 USDC to the anchor account, for a payout that expects 1 USDC', anchor.publicKey(), '0.5');
const wrongHash = await pay('1 USDC to another account, not the anchor', other.publicKey(), '1');
const absentHash = await pay('1 XLM to the anchor account: a real transaction with no USDC transfer', anchor.publicKey(), '1', 'XLM');
const lateHash = await pay('1 USDC to the anchor account, gated before the evidence core has ingested it', anchor.publicKey(), '1');

type Step = { step: string; gate: string; reasons: string[]; ledger: unknown; platformCalls: string[]; callError: string | null; latencyMs: number };
type Payout = { label: string; expected: string; transactionId: string; stellarTransaction: string; link: string; amountExpected: string; steps: Step[] };
const payouts: Payout[] = [];
function payout(label: string, expected: string, hash: string): Payout {
  const p = { label, expected, transactionId: randomUUID(), stellarTransaction: hash, link: explorer(hash), amountExpected: '1 USDC', steps: [] };
  payouts.push(p);
  return p;
}
async function event(p: Payout, step: string) {
  const amount = { amount: '1', asset: `stellar:${USDC_ID}` };
  const transaction = {
    id: p.transactionId, sep: '31', kind: 'receive', status: 'pending_receiver', amount_expected: amount, amount_in: amount, updated_at: new Date().toISOString(),
    stellar_transactions: [{ id: p.stellarTransaction }], source_account: sender.publicKey(), destination_account: anchor.publicKey(),
    customers: { receiver: { id: receiverId }, sender: null },
  };
  await a.api('POST', '/event', { id: randomUUID(), timestamp: new Date().toISOString(), type: 'transaction_status_changed', payload: { transaction } });
  await record(p, step);
}
async function record(p: Payout, step: string) {
  const [d] = (await a.db.query('select * from gate_decisions where transaction_id = $1 order by id desc limit 1', [p.transactionId])).rows;
  p.steps.push({ step, gate: d.gate, reasons: d.reasons, ledger: d.snapshot.ledger, platformCalls: d.actions, callError: d.action_error, latencyMs: d.latency_ms });
}

console.log('gating...');
const late = payout('transfer not yet ingested (ledger source behind the payment)', 'HOLD, then RELEASE once ingested', lateHash);
await event(late, 'pending_receiver event before ingestion');
await ingest('ingestion while the RPC is unreachable', UNREACHABLE_RPC, stellarRpc(UNREACHABLE_RPC));
await regateOpenPayouts(a.deps);
await record(late, 're-gate after the failed ingestion (no new decision: outcome unchanged)');
await rpcReached(Math.max(...payments.map(p => p.ledger)));
await ingest('ingest the payments from the public RPC');
const confirmed = payout('transfer confirmed in a closed ledger', 'RELEASE', confirmedHash);
const short = payout('transfer short of amount_expected', 'HOLD', shortHash);
const wrong = payout('transfer to the wrong account', 'HOLD', wrongHash);
const absent = payout('no USDC transfer in the Stellar transaction', 'HOLD', absentHash);
for (const p of [confirmed, short, wrong, absent]) await event(p, 'pending_receiver event after ingestion');
await regateOpenPayouts(a.deps);
await record(late, 're-gate after ingestion');
for (const p of payments) p.rpcStatus = (await rpc.getTransaction(p.hash)).status;
const ingested = (await a.db.query('select tx_hash, ledger, to_addr, amount::text from transfers order by event_id')).rows;
await a.close();

const gates = (p: Payout) => p.steps.map(s => s.gate).join();
const ledgerOf = (p: Payout) => p.steps.at(-1)!.ledger as { status: string; received: string | null };
const released = (p: Payout) => platformCalls.filter(c => c.transactionId === p.transactionId && c.method === 'notify_offchain_funds_sent').length;
const failedIngest = ingestion.find(i => i.rpc === UNREACHABLE_RPC);
const checks: [string, boolean][] = [
  ['receiver business accepted by KYB', receiver.status === 'ACCEPTED'],
  ['every payment is a successful testnet transaction', payments.every(p => p.rpcStatus === 'SUCCESS')],
  ['the evidence core ingested the four USDC transfers and nothing else', ingested.length === 4 && [confirmedHash, shortHash, wrongHash, lateHash].every(h => ingested.some(t => t.tx_hash === h))],
  ['confirmed transfer released once', gates(confirmed) === 'RELEASE' && ledgerOf(confirmed).status === 'CONFIRMED' && released(confirmed) === 1],
  ['short transfer held', gates(short) === 'HOLD' && ledgerOf(short).status === 'MISMATCH' && ledgerOf(short).received === '5000000' && released(short) === 0],
  ['transfer to the wrong account held', gates(wrong) === 'HOLD' && ledgerOf(wrong).status === 'MISMATCH' && ledgerOf(wrong).received === '0' && released(wrong) === 0],
  ['transaction with no USDC transfer held', gates(absent) === 'HOLD' && ledgerOf(absent).status === 'NOT_FOUND' && released(absent) === 0],
  ['ingestion against an unreachable RPC failed and released nothing', typeof failedIngest?.error === 'string' && late.steps[1].gate === 'HOLD'],
  ['transfer gated before ingestion held, then released once after ingestion', gates(late) === 'HOLD,HOLD,RELEASE' && released(late) === 1],
  ['every hold carries LEDGER_UNCONFIRMED and no release carries a reason', payouts.every(p => p.steps.every(s => (s.gate === 'RELEASE' ? s.reasons.length === 0 : s.reasons.join() === 'LEDGER_UNCONFIRMED')))],
  ['every gate decision under 2 s', payouts.every(p => p.steps.every(s => s.latencyMs < 2000))],
];

const pack = {
  generatedAt: new Date().toISOString(),
  network: { passphrase: 'Test SDF Network ; September 2015', rpc: RPC_URL, horizon: HORIZON_URL },
  setup: {
    ledger: `@revrecon/evidence-core 0.1.0 (vendored tarball), stream "${STREAM}", watching the USDC contract and two accounts`,
    anchorPlatform: 'call recorder: payout events are built by this script from real transaction hashes; the reference platform run is sep31-testnet-run.json',
    kybProvider: PROVIDER_DOUBLE,
    registry: 'GLEIF API, live',
    sanctions: { source: 'OFAC SDN', version: a.list.list.version, checkedAt: a.list.checkedAt.toISOString() },
  },
  asset: { id: USDC_ID, contractId: USDC_CONTRACT },
  accounts: { sender: sender.publicKey(), anchor: anchor.publicKey(), other: other.publicKey() },
  watched: watch,
  receiver: { sep12Status: receiver.status },
  payments,
  ingestion,
  ingestedTransfers: ingested.map(t => ({ txHash: t.tx_hash, ledger: t.ledger, to: t.to_addr, amountStroops: t.amount })),
  payouts,
  platformCalls: platformCalls.map(c => ({ method: c.method, payout: payouts.find(p => p.transactionId === c.transactionId)?.label })),
  checks: checks.map(([name, ok]) => ({ name, ok })),
};
const text = JSON.stringify(pack, null, 2);
assertNoSecrets(text, [TENANT.callbackApiKey, TENANT.platformApiKey]);
mkdirSync(new URL('../docs/evidence/', import.meta.url), { recursive: true });
writeFileSync(new URL('../docs/evidence/ledger-check-testnet.json', import.meta.url), text + '\n');

for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
for (const p of payments) console.log(`${p.label}: ${p.link}`);
console.log('wrote docs/evidence/ledger-check-testnet.json');
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
