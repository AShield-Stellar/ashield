import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { transfersByTx } from '@revrecon/evidence-core';
import { withTx } from './db.ts';
import { gateDecide, GATE_POLICY, type GateInput, type GateReason, type GateState, type KybStanding } from './gate.ts';
import { screenAddresses, screenNames, type SanctionsList } from './sanctions.ts';
import { HttpError, type AppDeps, type Tenant } from './server.ts';

export type LedgerTransfer = { asset: string; from: string | null; to: string | null; amount: bigint };
export type LedgerLookup = (txHash: string) => Promise<LedgerTransfer[]>;
export type AddressScreen = (addresses: string[]) => Promise<{ source: string; status: 'CLEAR' | 'POSSIBLE_MATCH' | 'UNAVAILABLE'; matches: unknown[] }>;

type Json = Record<string, any>;
type Payout = { tenant_id: string; transaction_id: string; status: string; sender_id: string | null; receiver_id: string | null; transaction: Json };
type Kyb = { role: 'receiver' | 'sender'; customerId: string; standing: KybStanding; decisionId: number | null; type: string | null; fields: Record<string, string> };
type RpcCall = { method: string; params: Record<string, unknown> };
type Outcome = { gate: GateState; reasons: GateReason[] };

const GATEABLE = ['pending_receiver', 'pending_customer_info_update'];
const MANUAL = 'manual-review';
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function callPlatform(t: Tenant, f: typeof fetch, call: RpcCall): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (t.platformApiKey) headers['X-Api-Key'] = t.platformApiKey;
  const body = JSON.stringify([{ jsonrpc: '2.0', id: randomUUID(), method: call.method, params: call.params }]);
  const r = await f(t.platformUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`platform HTTP ${r.status}`);
  const [res] = (await r.json()) as Json[];
  if (!res) throw new Error('platform returned no RPC response');
  if (res.error) throw new Error(`platform RPC error ${res.error.code}: ${res.error.message}`);
}

function standingOf(r: Json | undefined): KybStanding {
  if (!r) return 'PENDING';
  if (r.status === 'ACCEPTED') return r.state === 'APPROVED' ? 'APPROVED' : 'PENDING';
  if (r.status === 'REJECTED') return 'REJECTED';
  if (r.status === 'NEEDS_INFO') return 'NEEDS_INFO';
  if (r.state === 'REVIEW') return 'REVIEW';
  if (r.state === 'UNAVAILABLE') return 'UNAVAILABLE';
  return 'PENDING';
}

async function kybFor(c: pg.PoolClient, p: Payout): Promise<Kyb[]> {
  const ids = [p.receiver_id, p.sender_id].filter((x): x is string => !!x);
  const { rows } = await c.query(
    `select c.id, c.type, c.status, c.fields, d.id as decision_id, d.state
     from customers c left join decisions d on d.id = c.decision_id where c.tenant_id = $1 and c.id = any($2)`,
    [p.tenant_id, ids],
  );
  const entry = (role: Kyb['role'], id: string): Kyb => {
    const r = rows.find(x => x.id === id);
    return { role, customerId: id, standing: standingOf(r), decisionId: r?.decision_id ? Number(r.decision_id) : null, type: r?.type || null, fields: r?.fields ?? {} };
  };
  return [...(p.receiver_id ? [entry('receiver', p.receiver_id)] : []), ...(p.sender_id ? [entry('sender', p.sender_id)] : [])];
}

const counterpartyNames = (kyb: Kyb[]) =>
  kyb.flatMap(k => [k.fields['organization.name'], k.fields['organization.director_name'], k.fields['organization.shareholder_name']]).filter((x): x is string => !!x);

export function evidenceLedger(db: pg.Pool, stream: string, maxLagMs: number): LedgerLookup {
  return async txHash => {
    const { rows } = await db.query('select extract(epoch from now() - updated_at) * 1000 as lag_ms from checkpoints where stream = $1', [stream]);
    if (!rows[0]) throw new Error('evidence core has ingested nothing yet');
    if (Number(rows[0].lag_ms) > maxLagMs) throw new Error(`evidence core is lagging: last checkpoint ${Math.round(rows[0].lag_ms / 1000)} s ago`);
    return transfersByTx(db, txHash);
  };
}

function stroops(amount: unknown): bigint | null {
  const m = typeof amount === 'string' ? /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount) : null;
  return m ? BigInt(m[1] + (m[2] ?? '').padEnd(7, '0')) : null;
}

function expectedTransfer(tx: Json): { asset: string; to: string; amount: bigint } | null {
  const asset = tx.amount_expected?.asset;
  const amount = stroops(tx.amount_expected?.amount);
  const to = tx.destination_account;
  if (typeof asset !== 'string' || typeof to !== 'string' || !to || !amount) return null;
  return { asset: asset.replace(/^stellar:/, ''), to, amount };
}

async function ledgerEvidence(lookup: LedgerLookup | undefined, tx: Json, hashes: string[]) {
  const none = { transfers: [] as LedgerTransfer[], expected: null, received: null };
  if (!lookup) return { ...none, status: 'UNAVAILABLE' as const, error: 'no evidence core configured' };
  if (hashes.length === 0) return { ...none, status: 'NOT_FOUND' as const, error: 'payout has no Stellar transaction' };
  let per: LedgerTransfer[][];
  try {
    per = await Promise.all(hashes.map(h => lookup(h)));
  } catch (e) {
    return { ...none, status: 'UNAVAILABLE' as const, error: message(e) };
  }
  const transfers = per.flat();
  if (per.some(t => t.length === 0)) return { ...none, transfers, status: 'NOT_FOUND' as const, error: 'no closed-ledger transfer for a Stellar transaction of this payout' };
  const want = expectedTransfer(tx);
  if (!want) return { ...none, transfers, status: 'MISMATCH' as const, error: 'transaction has no usable amount_expected or destination_account' };
  const received = transfers.filter(t => t.to === want.to && t.asset === want.asset).reduce((sum, t) => sum + t.amount, 0n);
  const expected = { ...want, amount: String(want.amount) };
  if (received < want.amount) return { transfers, expected, received: String(received), status: 'MISMATCH' as const, error: 'closed-ledger transfers to the destination account are below amount_expected' };
  return { transfers, expected, received: String(received), status: 'CONFIRMED' as const, error: null };
}

async function addressEvidence(addresses: string[], list: SanctionsList | null, analytics: AddressScreen | undefined) {
  const sdn = screenAddresses(addresses, list);
  let paid: Awaited<ReturnType<AddressScreen>> & { error?: string } | null = null;
  if (analytics) {
    try { paid = await analytics(addresses); } catch (e) { paid = { source: 'analytics', status: 'UNAVAILABLE', matches: [], error: message(e) }; }
  }
  const statuses = [sdn.status, paid?.status];
  const status = statuses.includes('UNAVAILABLE') ? 'UNAVAILABLE' as const : statuses.includes('POSSIBLE_MATCH') ? 'POSSIBLE_MATCH' as const : 'CLEAR' as const;
  return { status, screened: addresses, sdnMatches: sdn.matches, analytics: paid };
}

async function evaluate(c: pg.PoolClient, d: AppDeps, p: Payout) {
  const now = (d.now ?? (() => new Date()))();
  const policy = { ...GATE_POLICY, now };
  const kyb = await kybFor(c, p);
  const loaded = await d.kyb.sanctions();
  const names = screenNames(counterpartyNames(kyb), loaded?.list ?? null);
  const hashes = (p.transaction.stellar_transactions ?? []).map((s: Json) => s?.id).filter((x: unknown): x is string => typeof x === 'string');
  const ledger = await ledgerEvidence(d.gate.ledger, p.transaction, hashes);
  const fromAddresses = [...new Set(ledger.transfers.map(t => t.from).filter((x): x is string => !!x))];
  const addresses = await addressEvidence(fromAddresses, loaded?.list ?? null, d.gate.analytics);
  const input: GateInput = {
    kyb: kyb.map(k => ({ role: k.role, customerId: k.customerId, standing: k.standing })),
    names: { status: names.status, checkedAt: loaded?.checkedAt ?? null },
    addresses: { status: addresses.status },
    ledger: { status: ledger.status },
  };
  const outcome = gateDecide(input, policy);
  const snapshot = {
    policy: { version: policy.version, maxListAgeHours: policy.maxListAgeHours, now: now.toISOString() },
    transaction: { id: p.transaction_id, status: p.status, amountIn: p.transaction.amount_in ?? null, amountOut: p.transaction.amount_out ?? null, stellarTransactions: hashes },
    kyb: kyb.map(k => ({ role: k.role, customerId: k.customerId, standing: k.standing, decisionId: k.decisionId })),
    names: { status: names.status, listVersion: names.listVersion, checkedAt: loaded?.checkedAt?.toISOString() ?? null, screened: counterpartyNames(kyb), matches: names.matches, unscreenable: names.unscreenable },
    addresses,
    ledger: { status: ledger.status, transfers: ledger.transfers.length, expected: ledger.expected, received: ledger.received, error: ledger.error },
    outcome,
  };
  return { outcome, snapshot, kyb, now };
}

function actionsFor(o: Outcome, p: Payout, kyb: Kyb[], now: Date): RpcCall[] {
  const tx = p.transaction_id;
  const infoUpdated = (k: Kyb | undefined, msg: string): RpcCall => ({
    method: 'notify_customer_info_updated',
    params: { transaction_id: tx, customer_id: k?.customerId, ...(k?.type ? { customer_type: k.type } : {}), message: msg },
  });
  const receiver = kyb.find(k => k.role === 'receiver');
  const needsInfo = kyb.find(k => k.standing === 'NEEDS_INFO');
  if (o.gate === 'RELEASE') {
    const sent = { method: 'notify_offchain_funds_sent', params: { transaction_id: tx, funds_sent_at: now.toISOString(), message: 'AShield gate: RELEASE' } };
    return p.status === 'pending_customer_info_update' ? [infoUpdated(receiver, 'AShield: customer information complete'), sent] : [sent];
  }
  if (o.gate === 'REJECT') return [{ method: 'notify_transaction_error', params: { transaction_id: tx, message: `AShield gate: REJECT (${o.reasons.join(', ')})` } }];
  if (needsInfo && p.status === 'pending_receiver') return [infoUpdated(needsInfo, 'AShield gate: HOLD (KYB_NEEDS_INFO)')];
  if (!needsInfo && p.status === 'pending_customer_info_update') return [infoUpdated(receiver, 'AShield: customer information complete')];
  return [];
}

async function applyActions(d: AppDeps, t: Tenant, actions: RpcCall[]): Promise<string | null> {
  try {
    for (const a of actions) await callPlatform(t, d.gate.platformFetch ?? fetch, a);
    return null;
  } catch (e) {
    return message(e);
  }
}

async function lockPayout(c: pg.PoolClient, tenantId: string, txId: string): Promise<Payout | null> {
  await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${tenantId}:${txId}`]);
  const { rows } = await c.query('select * from payouts where tenant_id = $1 and transaction_id = $2', [tenantId, txId]);
  return rows[0] ?? null;
}

const applied = (methods: string[]) => `exists (select 1 from gate_decisions g where g.tenant_id = $1 and g.transaction_id = $2
  and g.action_error is null and g.actions && array[${methods.map(m => `'${m}'`).join(', ')}])`;
const RELEASED = applied(['notify_offchain_funds_sent']);
const FINALIZED = applied(['notify_offchain_funds_sent', 'notify_transaction_error']);

async function finalized(c: pg.PoolClient, tenantId: string, txId: string): Promise<boolean> {
  return (await c.query(`select ${FINALIZED} as x`, [tenantId, txId])).rows[0].x;
}

async function latestDecision(c: pg.PoolClient, tenantId: string, txId: string): Promise<Json | null> {
  const { rows } = await c.query('select * from gate_decisions where tenant_id = $1 and transaction_id = $2 order by id desc limit 1', [tenantId, txId]);
  return rows[0] ?? null;
}

async function record(
  c: pg.PoolClient, d: AppDeps, t: Tenant, p: Payout, o: Outcome, policyVersion: string, snapshot: unknown, actions: RpcCall[], latencyMs: number,
): Promise<Json> {
  const { rows } = await c.query(
    `insert into gate_decisions (tenant_id, transaction_id, gate, reasons, policy_version, snapshot, actions, latency_ms)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [t.id, p.transaction_id, o.gate, o.reasons, policyVersion, JSON.stringify(snapshot), actions.map(a => a.method), Math.round(latencyMs)],
  );
  const error = await applyActions(d, t, actions);
  if (error) await c.query('update gate_decisions set action_error = $2 where id = $1', [rows[0].id, error]);
  return { ...rows[0], action_error: error };
}

const sameOutcome = (prev: Json | null, o: Outcome, actions: RpcCall[]) =>
  !!prev && prev.policy_version !== MANUAL && prev.action_error === null && prev.gate === o.gate
  && prev.reasons.join() === o.reasons.join() && prev.actions.join() === actions.map(a => a.method).join();

export async function gatePayout(c: pg.PoolClient, d: AppDeps, t: Tenant, txId: string): Promise<Json | null> {
  const p = await lockPayout(c, t.id, txId);
  if (!p || !GATEABLE.includes(p.status) || (await finalized(c, t.id, txId))) return null;
  const started = performance.now();
  const ev = await evaluate(c, d, p);
  const actions = actionsFor(ev.outcome, p, ev.kyb, ev.now);
  const prev = await latestDecision(c, t.id, txId);
  if (sameOutcome(prev, ev.outcome, actions)) return prev;
  return record(c, d, t, p, ev.outcome, GATE_POLICY.version, ev.snapshot, actions, performance.now() - started);
}

async function upsertPayout(c: pg.PoolClient, tenantId: string, tx: Json): Promise<boolean> {
  const { rows } = await c.query(
    `insert into payouts (tenant_id, transaction_id, status, sender_id, receiver_id, platform_updated_at, transaction)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (tenant_id, transaction_id) do update set status = excluded.status, sender_id = excluded.sender_id,
       receiver_id = excluded.receiver_id, platform_updated_at = excluded.platform_updated_at, transaction = excluded.transaction
     where payouts.platform_updated_at is null or excluded.platform_updated_at is null
       or excluded.platform_updated_at >= payouts.platform_updated_at
     returning transaction_id`,
    [tenantId, tx.id, tx.status, tx.customers?.sender?.id ?? null, tx.customers?.receiver?.id ?? null, tx.updated_at ?? null, JSON.stringify(tx)],
  );
  return rows.length > 0;
}

function validEvent(body: Json): { id: string; type: string; tx: Json | null } {
  if (typeof body.id !== 'string' || !body.id || body.id.length > 256) throw new HttpError(400, 'event id is required');
  if (typeof body.type !== 'string') throw new HttpError(400, 'event type is required');
  const tx = body.payload?.transaction;
  const relevant = ['transaction_created', 'transaction_status_changed'].includes(body.type) && tx && String(tx.sep) === '31';
  if (!relevant) return { id: body.id, type: body.type, tx: null };
  if (typeof tx.id !== 'string' || !tx.id || typeof tx.status !== 'string') throw new HttpError(400, 'transaction id and status are required');
  return { id: body.id, type: body.type, tx };
}

export async function handleEvent(d: AppDeps, t: Tenant, body: Json): Promise<string> {
  const e = validEvent(body);
  return withTx(d.db, async c => {
    const seen = await c.query('insert into events (tenant_id, id, type) values ($1, $2, $3) on conflict do nothing', [t.id, e.id, e.type]);
    if (seen.rowCount === 0) return 'duplicate';
    if (!e.tx) return 'ignored';
    if (!(await upsertPayout(c, t.id, e.tx))) return 'stale';
    if (e.tx.status === 'completed') {
      await c.query(`update payouts set bypass_detected_at = now() where tenant_id = $1 and transaction_id = $2 and bypass_detected_at is null and not ${RELEASED}`, [t.id, e.tx.id]);
      return 'completed';
    }
    return (await gatePayout(c, d, t, e.tx.id)) ? 'gated' : 'recorded';
  });
}

async function regate(d: AppDeps, rows: { tenant_id: string; transaction_id: string }[]): Promise<number> {
  for (const r of rows) {
    const t = d.tenants.find(x => x.id === r.tenant_id);
    if (t) await withTx(d.db, c => gatePayout(c, d, t, r.transaction_id));
  }
  return rows.length;
}

export async function regateCustomer(d: AppDeps, tenantId: string, customerId: string): Promise<number> {
  const { rows } = await d.db.query(
    'select tenant_id, transaction_id from payouts where tenant_id = $1 and status = any($2) and (receiver_id = $3 or sender_id = $3)',
    [tenantId, GATEABLE, customerId],
  );
  return regate(d, rows);
}

export async function regateOpenPayouts(d: AppDeps): Promise<number> {
  const { rows } = await d.db.query('select tenant_id, transaction_id from payouts where status = any($1) order by transaction_id', [GATEABLE]);
  return regate(d, rows);
}

function reviewer(body: Json): { reviewer: string; note: string | null } {
  if (typeof body.reviewer !== 'string' || !body.reviewer.trim() || body.reviewer.length > 256) throw new HttpError(400, 'reviewer is required');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000)) throw new HttpError(400, 'note must be a string of at most 2000 characters');
  return { reviewer: body.reviewer.trim(), note: body.note ?? null };
}

export async function resolvePayout(d: AppDeps, t: Tenant, txId: string, body: Json): Promise<Json> {
  if (body.gate !== 'RELEASE' && body.gate !== 'REJECT') throw new HttpError(400, 'gate must be RELEASE or REJECT');
  const who = reviewer(body);
  return withTx(d.db, async c => {
    const p = await lockPayout(c, t.id, txId);
    if (!p) throw new HttpError(404, 'payout not found');
    const prev = await latestDecision(c, t.id, txId);
    if (!GATEABLE.includes(p.status) || !prev || prev.gate !== 'REVIEW' || prev.policy_version === MANUAL) {
      throw new HttpError(409, 'only a payout in REVIEW can be resolved');
    }
    const started = performance.now();
    const ev = await evaluate(c, d, p);
    if (ev.outcome.gate !== 'REVIEW') throw new HttpError(409, `payout is now ${ev.outcome.gate}; only REVIEW can be resolved`);
    if (ev.outcome.reasons.includes('KYB_REVIEW')) throw new HttpError(409, 'resolve the open KYB review first');
    const o: Outcome = { gate: body.gate, reasons: ev.outcome.reasons };
    const snapshot = { ...ev.snapshot, reviewer: who.reviewer, note: who.note, resolves: Number(prev.id) };
    const row = await record(c, d, t, p, o, MANUAL, snapshot, actionsFor(o, p, ev.kyb, ev.now), performance.now() - started);
    return { id: Number(row.id), gate: row.gate, reasons: row.reasons, actionError: row.action_error };
  });
}

export async function resolveKyb(d: AppDeps, t: Tenant, customerId: string, body: Json): Promise<Json> {
  if (body.state !== 'APPROVED' && body.state !== 'REJECTED') throw new HttpError(400, 'state must be APPROVED or REJECTED');
  const who = reviewer(body);
  const resolved = await withTx(d.db, async c => {
    const { rows } = await c.query(
      `select c.status, d.id, d.case_id, d.state, d.reasons, d.evidence_ids from customers c left join decisions d on d.id = c.decision_id
       where c.id = $1 and c.tenant_id = $2 for update of c`,
      [customerId, t.id],
    );
    const r = rows[0];
    if (!r) throw new HttpError(404, 'customer not found');
    if (r.status !== 'PROCESSING' || r.state !== 'REVIEW') throw new HttpError(409, 'only a customer in REVIEW can be resolved');
    const snapshot = { reviewer: who.reviewer, note: who.note, resolves: Number(r.id), reviewed: { state: r.state, reasons: r.reasons } };
    const ins = await c.query(
      `insert into decisions (case_id, state, reasons, policy_version, evidence_ids, snapshot, latency_ms)
       values ($1, $2, $3, $4, $5, $6, 0) returning id`,
      [r.case_id, body.state, body.state === 'APPROVED' ? [] : r.reasons, MANUAL, r.evidence_ids, JSON.stringify(snapshot)],
    );
    await c.query(
      `update customers set status = $3, message = null, decision_id = $4, outcome_at = clock_timestamp() where id = $1 and tenant_id = $2`,
      [customerId, t.id, body.state === 'APPROVED' ? 'ACCEPTED' : 'REJECTED', ins.rows[0].id],
    );
    return { decisionId: Number(ins.rows[0].id), state: body.state };
  });
  await regateCustomer(d, t.id, customerId);
  return resolved;
}
