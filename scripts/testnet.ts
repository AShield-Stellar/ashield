// Shared helpers for the Stellar TESTNET evidence runs (ledger-check-testnet.ts, sep31-testnet.ts).
// Throwaway keys live only in .env.local (mode 600) and are never printed.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { Asset, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder, rpc as sorobanRpc, type xdr } from '@stellar/stellar-sdk';
import { migrate as migrateLedger, stellarRpc } from '@revrecon/evidence-core';
import { migrate } from '../src/db.ts';
import { ensureFreshList } from '../src/sanctions.ts';
import { gleif } from '../src/gleif.ts';
import type { KybProvider } from '../src/sumsub.ts';
import { createApp, type AppDeps, type Tenant } from '../src/server.ts';
import { evidenceLedger } from '../src/payouts.ts';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
export const USDC_ID = `${USDC.code}:${USDC.issuer}`;
export const USDC_CONTRACT = USDC.contractId(Networks.TESTNET);
export const LEDGER_MAX_LAG_MS = 5 * 60_000;
export const PROVIDER_DOUBLE = 'recorded provider double, not a live provider: no Sumsub sandbox account exists, so every review answers GREEN with one resolved owner';
export const horizon = new Horizon.Server(HORIZON_URL);
export const rpc = stellarRpc(RPC_URL);
export const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

const ENV_FILE = new URL('../.env.local', import.meta.url);

export async function assertTestnet(): Promise<void> {
  const root = await (await fetch(HORIZON_URL)).json() as { network_passphrase: string };
  const net = await new sorobanRpc.Server(RPC_URL).getNetwork();
  for (const p of [root.network_passphrase, net.passphrase]) {
    if (p !== Networks.TESTNET) throw new Error(`refusing to write: network passphrase is "${p}", not Stellar testnet`);
  }
}

export function secret(name: string, make: () => string): string {
  const existing = process.env[name];
  if (existing) return existing;
  const value = make();
  writeFileSync(ENV_FILE, `${readFileSync(ENV_FILE, 'utf8').replace(/\n*$/, '\n')}${name}=${value}\n`, { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
  process.env[name] = value;
  return value;
}

export const account = (name: string) => Keypair.fromSecret(secret(name, () => Keypair.random().secret()));

const holdsUsdc = (a: Horizon.AccountResponse) => a.balances.find(b => 'asset_code' in b && b.asset_code === USDC.code && b.asset_issuer === USDC.issuer);

export async function submit(kp: Keypair, ops: xdr.Operation[], memo: Memo = Memo.none()): Promise<{ hash: string; ledger: number }> {
  const builder = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), { fee: '1000', networkPassphrase: Networks.TESTNET, memo });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(60).build();
  tx.sign(kp);
  const r = await horizon.submitTransaction(tx);
  return { hash: r.hash, ledger: r.ledger };
}

export async function fundWithUsdcTrustline(kp: Keypair): Promise<void> {
  const exists = await horizon.loadAccount(kp.publicKey()).then(() => true, () => false);
  if (!exists) {
    const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot ${r.status} for ${kp.publicKey()}`);
  }
  if (!holdsUsdc(await horizon.loadAccount(kp.publicKey()))) await submit(kp, [Operation.changeTrust({ asset: USDC })]);
}

export async function buyUsdc(kp: Keypair, want: string): Promise<void> {
  if (Number(holdsUsdc(await horizon.loadAccount(kp.publicKey()))?.balance ?? 0) >= Number(want)) return;
  await submit(kp, [Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '500', destination: kp.publicKey(), destAsset: USDC, destAmount: want })]);
}

export async function rpcReached(ledger: number): Promise<void> {
  while ((await rpc.getHealth()).latestLedger < ledger) await new Promise(r => setTimeout(r, 2000));
}

export const payUsdc = (from: Keypair, to: string, amount: string, memo?: Memo) =>
  submit(from, [Operation.payment({ destination: to, asset: USDC, amount })], memo);

const providerDouble: KybProvider = async c => ({
  applicantId: `double-${c.caseId}`,
  provider: {
    source: 'sumsub', status: 'GREEN', reviewId: `double-${c.caseId}-${Date.now()}`, providerTimestamp: new Date(),
    message: 'provider double: no live Sumsub call', labels: [], mode: 'sandbox', error: null, raw: { double: true },
  },
  ownership: { source: 'sumsub', status: 'RESOLVED', uboCount: 1, error: null, raw: { double: true } },
});

export async function startAShield(o: { schema: string; tenant: Tenant; stream: string; port?: number; platformFetch?: typeof fetch }) {
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`create schema if not exists ${o.schema}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${o.schema}` });
  await migrate(db);
  await migrateLedger(db);
  await db.query('truncate customers, kyb_cases, events, payouts, transfers, checkpoints, ledger_gaps, ingest_issues cascade');
  console.log('loading the OFAC SDN list (downloads ~30 MB if the cached copy is older than 24 h)...');
  const list = await ensureFreshList(db, { now: new Date(), maxAgeHours: 24 });
  if (!list) throw new Error('no OFAC SDN list: download failed and nothing cached');
  const deps: AppDeps = {
    db,
    tenants: [o.tenant],
    kyb: { gleif: gleif(), provider: providerDouble, sanctions: async () => list },
    gate: { platformFetch: o.platformFetch, ledger: evidenceLedger(db, o.stream, LEDGER_MAX_LAG_MS) },
    log: m => console.error(m),
  };
  const app = createApp(deps);
  await new Promise<void>(r => app.server.listen(o.port ?? 0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method, headers: { 'X-Api-Key': o.tenant.callbackApiKey, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await r.json().catch(() => null);
    await app.idle();
    return { status: r.status, json };
  };
  const close = async () => {
    await new Promise<void>(r => app.server.close(() => r()));
    await app.idle();
    await db.end();
  };
  return { db, deps, app, base, api, list, close };
}

export function assertNoSecrets(text: string, secrets: string[]): void {
  const leaked = /S[A-Z2-7]{55}/.test(text) || /postgres(ql)?:\/\//.test(text) || secrets.some(s => s && text.includes(s));
  if (leaked) throw new Error('evidence failed the redaction check');
}
