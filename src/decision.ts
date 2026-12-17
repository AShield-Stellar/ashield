export type DecisionState = 'APPROVED' | 'REVIEW' | 'REJECTED' | 'UNAVAILABLE';
export type ReasonCode =
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_REJECTED'
  | 'SANCTIONS_POSSIBLE_MATCH'
  | 'REGISTRY_NOT_FOUND'
  | 'REGISTRY_INACTIVE'
  | 'UBO_UNRESOLVED';

export const REASON_ORDER: readonly ReasonCode[] = [
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_REJECTED',
  'SANCTIONS_POSSIBLE_MATCH',
  'REGISTRY_NOT_FOUND',
  'REGISTRY_INACTIVE',
  'UBO_UNRESOLVED',
];

export type CaseEvidence = {
  registry: { status: 'FOUND_ACTIVE' | 'FOUND_INACTIVE' | 'NOT_FOUND' | 'NOT_APPLICABLE' | 'UNAVAILABLE' };
  ownership: { status: 'RESOLVED' | 'UNRESOLVED' | 'UNAVAILABLE' };
  sanctions: { status: 'CLEAR' | 'POSSIBLE_MATCH' | 'UNAVAILABLE'; listVersion: string | null; checkedAt: Date | null };
  provider: { status: 'GREEN' | 'RED_FINAL' | 'RED_RETRY' | 'PENDING' | 'UNAVAILABLE'; message: string | null };
  missingFields: string[];
};

export type Policy = { version: string; maxListAgeHours: number; now: Date };
export const DEFAULT_POLICY = { version: 'kyb-policy-1', maxListAgeHours: 24 };

export type Outcome =
  | { kind: 'decision'; state: DecisionState; reasons: ReasonCode[] }
  | { kind: 'needs_info'; fields: string[]; message: string | null }
  | { kind: 'pending' };

export type Sep12Status = 'ACCEPTED' | 'PROCESSING' | 'NEEDS_INFO' | 'REJECTED';

function reviewReasons(e: CaseEvidence): ReasonCode[] {
  const r: ReasonCode[] = [];
  if (e.sanctions.status === 'POSSIBLE_MATCH') r.push('SANCTIONS_POSSIBLE_MATCH');
  if (e.registry.status === 'NOT_FOUND') r.push('REGISTRY_NOT_FOUND');
  if (e.registry.status === 'FOUND_INACTIVE') r.push('REGISTRY_INACTIVE');
  if (e.ownership.status === 'UNRESOLVED') r.push('UBO_UNRESOLVED');
  return r;
}

function unavailable(e: CaseEvidence, p: Policy): boolean {
  const statuses = [e.registry.status, e.ownership.status, e.sanctions.status, e.provider.status];
  if (statuses.includes('UNAVAILABLE')) return true;
  if (!e.sanctions.checkedAt) return true;
  return p.now.getTime() - e.sanctions.checkedAt.getTime() > p.maxListAgeHours * 3600_000;
}

export function decide(e: CaseEvidence, p: Policy): Outcome {
  if (e.missingFields.length > 0) return { kind: 'needs_info', fields: e.missingFields, message: null };
  if (e.provider.status === 'RED_RETRY') {
    return { kind: 'needs_info', fields: [], message: e.provider.message ?? 'provider requested resubmission' };
  }
  const r = reviewReasons(e);
  if (unavailable(e, p)) return { kind: 'decision', state: 'UNAVAILABLE', reasons: ['PROVIDER_UNAVAILABLE', ...r] };
  if (e.provider.status === 'PENDING') return { kind: 'pending' };
  if (e.provider.status === 'RED_FINAL') return { kind: 'decision', state: 'REJECTED', reasons: ['PROVIDER_REJECTED', ...r] };
  if (r.length > 0) return { kind: 'decision', state: 'REVIEW', reasons: r };
  return { kind: 'decision', state: 'APPROVED', reasons: [] };
}

export function toSep12Status(o: Outcome): Sep12Status {
  if (o.kind === 'needs_info') return 'NEEDS_INFO';
  if (o.kind === 'pending') return 'PROCESSING';
  if (o.state === 'APPROVED') return 'ACCEPTED';
  if (o.state === 'REJECTED') return 'REJECTED';
  return 'PROCESSING';
}

export function snapshot(e: CaseEvidence, p: Policy, o: Outcome): Record<string, unknown> {
  return {
    policy: { version: p.version, maxListAgeHours: p.maxListAgeHours, now: p.now.toISOString() },
    evidence: {
      registry: { status: e.registry.status },
      ownership: { status: e.ownership.status },
      sanctions: {
        status: e.sanctions.status,
        listVersion: e.sanctions.listVersion,
        checkedAt: e.sanctions.checkedAt?.toISOString() ?? null,
      },
      provider: { status: e.provider.status, message: e.provider.message },
      missingFields: [...e.missingFields],
    },
    outcome: o.kind === 'decision'
      ? { kind: o.kind, state: o.state, reasons: [...o.reasons] }
      : o.kind === 'needs_info'
        ? { kind: o.kind, fields: [...o.fields], message: o.message }
        : { kind: o.kind },
  };
}
