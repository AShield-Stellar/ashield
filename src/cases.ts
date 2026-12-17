import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Queryable } from './db.ts';
import { decide, snapshot, toSep12Status, DEFAULT_POLICY, type Outcome, type Policy, type CaseEvidence, type Sep12Status } from './decision.ts';
import { screenNames, type SanctionsList, type ScreenResult } from './sanctions.ts';
import type { gleif, RegistryEvidence, ParentEvidence } from './gleif.ts';
import type { KybProvider, ProviderEvidence, OwnershipEvidence } from './sumsub.ts';

export type CaseInput = {
  tenantId: string;
  customerId: string;
  legalName?: string;
  country?: string;
  registrationNumber?: string;
  lei?: string;
  parties: string[];
};
export type CaseDeps = {
  db: pg.Pool;
  gleif: ReturnType<typeof gleif>;
  provider: KybProvider;
  sanctions: () => Promise<{ list: SanctionsList; checkedAt: Date } | null>;
  policy?: Partial<Omit<Policy, 'now'>>;
  now?: () => Date;
};
export type CaseResult = {
  caseId: number | null;
  outcome: Outcome;
  sep12Status: Sep12Status;
  decisionId: number | null;
  evidenceIds: number[];
  latencyMs: number;
};

type EvidenceRow = {
  source: 'gleif' | 'ofac_sdn' | 'sumsub';
  kind: 'registry' | 'parent' | 'sanctions' | 'provider_review' | 'ownership';
  status: string;
  ref: string | null;
  providerTimestamp: Date | null;
  explanation: unknown[];
  error: string | null;
  raw: unknown;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refAt = (id: string | null, ts: Date | null) => (id && ts ? `${id}@${ts.toISOString()}` : null);

export function missingFields(i: CaseInput): string[] {
  const missing: string[] = [];
  if (!i.legalName?.trim()) missing.push('legalName');
  if (!/^[A-Z]{3}$/.test(i.country ?? '')) missing.push('country');
  if (i.lei !== undefined && !/^[A-Z0-9]{18}[0-9]{2}$/.test(i.lei)) missing.push('lei');
  return missing;
}

async function upsertCase(db: Queryable, i: CaseInput): Promise<{ id: number; applicantId: string | null }> {
  const { rows } = await db.query(
    `insert into kyb_cases (tenant_id, customer_id, legal_name, country, registration_number, lei)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (tenant_id, customer_id) do update set legal_name = excluded.legal_name, country = excluded.country,
       registration_number = excluded.registration_number, lei = excluded.lei
     returning id, provider_applicant_id`,
    [i.tenantId, i.customerId, i.legalName, i.country, i.registrationNumber ?? null, i.lei ?? null],
  );
  return { id: Number(rows[0].id), applicantId: rows[0].provider_applicant_id };
}

async function insertEvidence(db: Queryable, caseId: number, e: EvidenceRow): Promise<number> {
  const { rows } = await db.query(
    `insert into evidence (case_id, source, kind, status, provider_ref, provider_timestamp, explanation, error, raw)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (case_id, source, kind, provider_ref) where provider_ref is not null
     do update set observed_at = evidence.observed_at
     returning id`,
    [caseId, e.source, e.kind, e.status, e.ref, e.providerTimestamp, JSON.stringify(e.explanation), e.error, JSON.stringify(e.raw ?? null)],
  );
  return Number(rows[0].id);
}

async function insertDecision(
  db: Queryable, caseId: number, state: string, reasons: string[], policyVersion: string, evidenceIds: number[], snap: unknown, latencyMs: number,
): Promise<number> {
  const { rows } = await db.query(
    `insert into decisions (case_id, state, reasons, policy_version, evidence_ids, snapshot, latency_ms)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [caseId, state, reasons, policyVersion, evidenceIds, JSON.stringify(snap), Math.round(latencyMs)],
  );
  return Number(rows[0].id);
}

const unavailableRegistry = (lei: string | null, error: string): RegistryEvidence => ({
  source: 'gleif', status: 'UNAVAILABLE', lei, legalName: null, jurisdiction: null, registeredAt: null, registeredAs: null,
  providerTimestamp: null, error, raw: null,
});
const unavailableParent = (error: string): ParentEvidence => ({
  source: 'gleif', kind: 'unavailable', parentLei: null, parentName: null, exceptionReason: null, providerTimestamp: null, error, raw: null,
});
const unavailableProvider = (error: string): { provider: ProviderEvidence; ownership: OwnershipEvidence } => ({
  provider: { source: 'sumsub', status: 'UNAVAILABLE', reviewId: null, providerTimestamp: null, message: null, labels: [], mode: 'sandbox', error, raw: null },
  ownership: { source: 'sumsub', status: 'UNAVAILABLE', uboCount: 0, error, raw: null },
});

function evidenceRows(
  lei: string | null, reg: RegistryEvidence, par: ParentEvidence | null, prov: ProviderEvidence, own: OwnershipEvidence, applicantId: string | null,
  screen: ScreenResult, screened: string[], loaded: { list: SanctionsList; checkedAt: Date } | null,
): EvidenceRow[] {
  const namesHash = createHash('sha256').update(JSON.stringify(screened)).digest('hex').slice(0, 12);
  const rows: EvidenceRow[] = [
    { source: 'gleif', kind: 'registry', status: reg.status, ref: refAt(reg.lei ?? lei, reg.providerTimestamp), providerTimestamp: reg.providerTimestamp, explanation: [], error: reg.error, raw: reg.raw },
  ];
  if (par) rows.push({ source: 'gleif', kind: 'parent', status: par.kind, ref: refAt(lei, par.providerTimestamp), providerTimestamp: par.providerTimestamp, explanation: par.exceptionReason ? [{ exceptionReason: par.exceptionReason }] : par.parentLei ? [{ parentLei: par.parentLei, parentName: par.parentName }] : [], error: par.error, raw: par.raw });
  rows.push(
    { source: 'sumsub', kind: 'provider_review', status: prov.status, ref: refAt(prov.reviewId, prov.providerTimestamp), providerTimestamp: prov.providerTimestamp, explanation: prov.labels.map(label => ({ label })), error: prov.error, raw: prov.raw },
    { source: 'sumsub', kind: 'ownership', status: own.status, ref: refAt(applicantId, prov.providerTimestamp), providerTimestamp: prov.providerTimestamp, explanation: [{ uboCount: own.uboCount }], error: own.error, raw: own.raw },
    {
      source: 'ofac_sdn', kind: 'sanctions', status: screen.status,
      ref: screen.listVersion ? `${screen.listVersion}#${namesHash}` : null,
      providerTimestamp: loaded ? new Date(`${loaded.list.publishDate}T00:00:00Z`) : null,
      explanation: screen.matches, error: screen.unscreenable.length ? `unscreenable: ${screen.unscreenable.length} name(s)` : loaded ? null : 'no sanctions list loaded',
      raw: { listVersion: screen.listVersion, checkedAt: loaded?.checkedAt ?? null, screened, unscreenable: screen.unscreenable },
    },
  );
  return rows;
}

async function decideCase(d: CaseDeps, i: CaseInput, caseId: number, storedApplicantId: string | null, policy: Policy, started: number): Promise<CaseResult> {
  const lei = i.lei ?? null;
  const legalName = i.legalName!;
  const [reg, par, prov, loaded] = await Promise.allSettled([
    lei ? d.gleif.lookupLei(lei) : d.gleif.findByName(legalName),
    lei ? d.gleif.directParent(lei) : Promise.resolve(null),
    d.provider({ caseId, legalName, country: i.country!, registrationNumber: i.registrationNumber, applicantId: storedApplicantId }),
    d.sanctions(),
  ]);
  const registry = reg.status === 'fulfilled' ? reg.value : unavailableRegistry(lei, message(reg.reason));
  const parent = par.status === 'fulfilled' ? par.value : unavailableParent(message(par.reason));
  const kyb = prov.status === 'fulfilled' ? prov.value : { applicantId: storedApplicantId, ...unavailableProvider(message(prov.reason)) };
  const list = loaded.status === 'fulfilled' ? loaded.value : null;
  const screened = [legalName, ...i.parties];
  const screen = screenNames(screened, list?.list ?? null);

  if (kyb.applicantId && kyb.applicantId !== storedApplicantId) {
    await d.db.query('update kyb_cases set provider_applicant_id = $2 where id = $1', [caseId, kyb.applicantId]);
  }
  const rows = evidenceRows(lei, registry, parent, kyb.provider, kyb.ownership, kyb.applicantId, screen, screened, list);
  const evidenceIds: number[] = [];
  for (const row of rows) evidenceIds.push(await insertEvidence(d.db, caseId, row));

  const evidence: CaseEvidence = {
    registry: { status: registry.status },
    ownership: { status: kyb.ownership.status },
    sanctions: { status: screen.status, listVersion: screen.listVersion, checkedAt: list?.checkedAt ?? null },
    provider: { status: kyb.provider.status, message: kyb.provider.message },
    missingFields: [],
  };
  const outcome = decide(evidence, policy);
  const latencyMs = performance.now() - started;
  const decisionId = outcome.kind === 'decision'
    ? await insertDecision(d.db, caseId, outcome.state, outcome.reasons, policy.version, evidenceIds, snapshot(evidence, policy, outcome), latencyMs)
    : null;
  return { caseId, outcome, sep12Status: toSep12Status(outcome), decisionId, evidenceIds, latencyMs };
}

export async function runCase(d: CaseDeps, i: CaseInput): Promise<CaseResult> {
  const started = performance.now();
  const policy: Policy = { ...DEFAULT_POLICY, ...d.policy, now: (d.now ?? (() => new Date()))() };
  const missing = missingFields(i);
  if (missing.length > 0) {
    const outcome: Outcome = { kind: 'needs_info', fields: missing, message: null };
    return { caseId: null, outcome, sep12Status: 'NEEDS_INFO', decisionId: null, evidenceIds: [], latencyMs: performance.now() - started };
  }
  const c = await upsertCase(d.db, i);
  try {
    return await decideCase(d, i, c.id, c.applicantId, policy, started);
  } catch (e) {
    const outcome: Outcome = { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE'] };
    const latencyMs = performance.now() - started;
    const decisionId = await insertDecision(d.db, c.id, 'UNAVAILABLE', outcome.reasons, policy.version, [], { error: message(e) }, latencyMs);
    return { caseId: c.id, outcome, sep12Status: 'PROCESSING', decisionId, evidenceIds: [], latencyMs };
  }
}
