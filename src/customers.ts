import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { runCase, missingFields, type CaseInput } from './cases.ts';
import type { Sep12Status } from './decision.ts';
import { regateCustomer } from './payouts.ts';
import type { AppDeps } from './server.ts';

type FieldSpec = { type: 'string'; description: string; optional?: true };

export const KYB_FIELDS: Record<string, FieldSpec> = {
  'organization.name': { type: 'string', description: 'Full organization name as on the incorporation papers' },
  'organization.address_country_code': { type: 'string', description: 'Country of incorporation, ISO 3166-1 alpha-3' },
  'organization.registration_number': { type: 'string', description: 'Organization registration number', optional: true },
  'organization.lei': { type: 'string', description: 'Legal Entity Identifier (ISO 17442). AShield extension, not SEP-9', optional: true },
  'organization.director_name': { type: 'string', description: 'Name of a director of the organization', optional: true },
  'organization.shareholder_name': { type: 'string', description: 'Name of a shareholder or ultimate beneficial owner', optional: true },
};
const CASE_TO_FIELD: Record<string, string> = {
  legalName: 'organization.name',
  country: 'organization.address_country_code',
  lei: 'organization.lei',
};
const UPPERCASE = ['organization.address_country_code', 'organization.lei'];

export type Fields = Record<string, string>;
export type CustomerRef = { id: string } | { account: string; memo: string | null; memoType: string | null; type: string };
type Row = { id: string; status: Sep12Status; message: string | null; fields: Fields };

export function parseKybFields(body: Record<string, unknown>): { fields: Fields } | { error: string } {
  const fields: Fields = {};
  for (const key of Object.keys(KYB_FIELDS)) {
    const v = body[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return { error: `${key} must be a string` };
    const s = UPPERCASE.includes(key) ? v.trim().toUpperCase() : v.trim();
    if (s.length > 512) return { error: `${key} is longer than 512 characters` };
    if (s) fields[key] = s;
  }
  const cc = fields['organization.address_country_code'];
  if (cc !== undefined && !/^[A-Z]{3}$/.test(cc)) return { error: 'organization.address_country_code must be ISO 3166-1 alpha-3' };
  return { fields };
}

export function toCaseInput(tenantId: string, customerId: string, f: Fields): CaseInput {
  return {
    tenantId,
    customerId,
    legalName: f['organization.name'],
    country: f['organization.address_country_code'],
    registrationNumber: f['organization.registration_number'],
    lei: f['organization.lei'],
    parties: [f['organization.director_name'], f['organization.shareholder_name']].filter((x): x is string => !!x),
  };
}

export function customerResponse(row: Row | null): Record<string, unknown> {
  if (!row) return { status: 'NEEDS_INFO', fields: KYB_FIELDS };
  const fieldStatus = row.status === 'ACCEPTED' ? 'ACCEPTED' : row.status === 'REJECTED' ? 'REJECTED' : 'PROCESSING';
  const provided = Object.keys(row.fields).filter(k => KYB_FIELDS[k]);
  const res: Record<string, unknown> = { id: row.id, status: row.status };
  if (row.status === 'NEEDS_INFO') res.fields = Object.fromEntries(Object.entries(KYB_FIELDS).filter(([k]) => !(k in row.fields)));
  res.provided_fields = Object.fromEntries(provided.map(k => [k, { ...KYB_FIELDS[k], status: fieldStatus }]));
  if (row.message) res.message = row.message;
  return res;
}

export async function findCustomer(db: pg.Pool, tenantId: string, ref: CustomerRef): Promise<Row | null> {
  const { rows } = 'id' in ref
    ? await db.query('select id, status, message, fields from customers where id = $1 and tenant_id = $2', [ref.id, tenantId])
    : await db.query(
      `select id, status, message, fields from customers
       where tenant_id = $1 and account = $2 and coalesce(memo, '') = coalesce($3, '') and type = $4`,
      [tenantId, ref.account, ref.memo, ref.type],
    );
  return rows[0] ?? null;
}

async function upsertFields(db: pg.Pool, tenantId: string, ref: CustomerRef, fields: Fields): Promise<string | null> {
  if ('id' in ref) {
    const { rows } = await db.query(
      'update customers set fields = fields || $3 where id = $1 and tenant_id = $2 returning id',
      [ref.id, tenantId, JSON.stringify(fields)],
    );
    return rows[0]?.id ?? null;
  }
  const { rows } = await db.query(
    `insert into customers (id, tenant_id, account, memo, memo_type, type, fields, status)
     values ($1, $2, $3, $4, $5, $6, $7, 'NEEDS_INFO')
     on conflict (tenant_id, account, (coalesce(memo, '')), type) where account is not null
     do update set fields = customers.fields || excluded.fields
     returning id`,
    [randomUUID(), tenantId, ref.account, ref.memo, ref.memoType, ref.type, JSON.stringify(fields)],
  );
  return rows[0].id;
}

const outcomeMessage = (r: Awaited<ReturnType<typeof runCase>>) => {
  if (r.outcome.kind === 'needs_info') return r.outcome.message;
  if (r.outcome.kind === 'decision' && r.outcome.state === 'REVIEW') return 'Under compliance review';
  return null;
};

async function decideCustomer(d: AppDeps, tenantId: string, id: string, startedAt: Date): Promise<void> {
  const { rows } = await d.db.query('select fields from customers where id = $1 and tenant_id = $2', [id, tenantId]);
  if (!rows[0]) return;
  const r = await runCase({ db: d.db, ...d.kyb }, toCaseInput(tenantId, id, rows[0].fields));
  await d.db.query(
    `update customers set status = $3, message = $4, decision_id = $5, outcome_at = $6
     where id = $1 and tenant_id = $2 and (outcome_at is null or outcome_at <= $6)`,
    [id, tenantId, r.sep12Status, outcomeMessage(r), r.decisionId, startedAt],
  );
  await regateCustomer(d, tenantId, id);
}

const logFailure = (d: AppDeps, tenantId: string) => (e: unknown) => {
  (d.log ?? console.error)(`KYB run failed for a customer of ${tenantId}: ${e instanceof Error ? e.message : String(e)}`);
};

async function requestRun(d: AppDeps, tenantId: string, id: string): Promise<{ run: Promise<void> }> {
  const { rows } = await d.db.query('select fields from customers where id = $1 and tenant_id = $2', [id, tenantId]);
  const missing = missingFields(toCaseInput(tenantId, id, rows[0].fields));
  if (missing.length > 0) {
    await d.db.query(
      `update customers set status = 'NEEDS_INFO', message = $3, decision_id = null, outcome_at = clock_timestamp() where id = $1 and tenant_id = $2`,
      [id, tenantId, `Missing or invalid: ${missing.map(m => CASE_TO_FIELD[m] ?? m).join(', ')}`],
    );
    return { run: regateCustomer(d, tenantId, id).then(() => {}, logFailure(d, tenantId)) };
  }
  const started = await d.db.query(
    `update customers set status = 'PROCESSING', message = null, run_requested_at = clock_timestamp()
     where id = $1 and tenant_id = $2 returning run_requested_at`,
    [id, tenantId],
  );
  return { run: decideCustomer(d, tenantId, id, started.rows[0].run_requested_at).catch(logFailure(d, tenantId)) };
}

// The single intake seam: SEP-12 PUT /customer calls it today; a provider-hosted KYB flow would call it with the same fields.
export async function intakeCompany(
  d: AppDeps, tenantId: string, ref: CustomerRef, fields: Fields,
): Promise<{ id: string; run: Promise<void> } | null> {
  const id = await upsertFields(d.db, tenantId, ref, fields);
  if (!id) return null;
  return { id, ...(await requestRun(d, tenantId, id)) };
}

export async function deleteCustomer(db: pg.Pool, tenantId: string, id: string): Promise<boolean> {
  return ((await db.query('delete from customers where id = $1 and tenant_id = $2', [id, tenantId])).rowCount ?? 0) > 0;
}

export async function sweepCustomers(d: AppDeps, retryAfterMs = 300_000): Promise<number> {
  const cutoff = new Date((d.now ?? (() => new Date()))().getTime() - retryAfterMs);
  const { rows } = await d.db.query(
    `select c.id, c.tenant_id from customers c left join decisions dd on dd.id = c.decision_id
     where c.status = 'PROCESSING' and coalesce(dd.state, '') <> 'REVIEW' and coalesce(c.run_requested_at, '-infinity') < $1
     order by c.run_requested_at nulls first`,
    [cutoff],
  );
  for (const r of rows) await (await requestRun(d, r.tenant_id, r.id)).run;
  return rows.length;
}
