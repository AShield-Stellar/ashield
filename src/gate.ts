export type GateState = 'HOLD' | 'RELEASE' | 'REVIEW' | 'REJECT';
export type GateReason =
  | 'KYB_REJECTED'
  | 'KYB_NEEDS_INFO'
  | 'KYB_PENDING'
  | 'KYB_UNAVAILABLE'
  | 'PROVIDER_UNAVAILABLE'
  | 'LEDGER_UNCONFIRMED'
  | 'KYB_REVIEW'
  | 'SANCTIONS_POSSIBLE_MATCH';
export type KybStanding = 'APPROVED' | 'REJECTED' | 'NEEDS_INFO' | 'PENDING' | 'UNAVAILABLE' | 'REVIEW';
type Screen = 'CLEAR' | 'POSSIBLE_MATCH' | 'UNAVAILABLE';

export type GateInput = {
  kyb: { role: 'receiver' | 'sender'; customerId: string; standing: KybStanding }[];
  names: { status: Screen; checkedAt: Date | null };
  addresses: { status: Screen };
  ledger: { status: 'CONFIRMED' | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE' };
};

export const GATE_POLICY = { version: 'gate-policy-2', maxListAgeHours: 24 };
export const GATE_REASON_ORDER: readonly GateReason[] = [
  'KYB_REJECTED', 'KYB_NEEDS_INFO', 'KYB_PENDING', 'KYB_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'LEDGER_UNCONFIRMED', 'KYB_REVIEW', 'SANCTIONS_POSSIBLE_MATCH',
];
const HOLD_REASONS: GateReason[] = ['KYB_NEEDS_INFO', 'KYB_PENDING', 'KYB_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'LEDGER_UNCONFIRMED'];
const KYB_REASON: Record<Exclude<KybStanding, 'APPROVED'>, GateReason> = {
  REJECTED: 'KYB_REJECTED', NEEDS_INFO: 'KYB_NEEDS_INFO', PENDING: 'KYB_PENDING', UNAVAILABLE: 'KYB_UNAVAILABLE', REVIEW: 'KYB_REVIEW',
};

function reasonsFor(i: GateInput, p: { maxListAgeHours: number; now: Date }): Set<GateReason> {
  const r = new Set<GateReason>();
  if (!i.kyb.some(k => k.role === 'receiver')) r.add('KYB_PENDING');
  for (const k of i.kyb) if (k.standing !== 'APPROVED') r.add(KYB_REASON[k.standing]);
  const listAge = i.names.checkedAt ? p.now.getTime() - i.names.checkedAt.getTime() : Infinity;
  if (i.names.status === 'UNAVAILABLE' || i.addresses.status === 'UNAVAILABLE' || listAge > p.maxListAgeHours * 3600_000) r.add('PROVIDER_UNAVAILABLE');
  if (i.names.status === 'POSSIBLE_MATCH' || i.addresses.status === 'POSSIBLE_MATCH') r.add('SANCTIONS_POSSIBLE_MATCH');
  if (i.ledger.status !== 'CONFIRMED') r.add('LEDGER_UNCONFIRMED');
  return r;
}

export function gateDecide(i: GateInput, p: { maxListAgeHours: number; now: Date }): { gate: GateState; reasons: GateReason[] } {
  const set = reasonsFor(i, p);
  const reasons = GATE_REASON_ORDER.filter(r => set.has(r));
  if (set.has('KYB_REJECTED')) return { gate: 'REJECT', reasons };
  if (HOLD_REASONS.some(r => set.has(r))) return { gate: 'HOLD', reasons };
  if (reasons.length > 0) return { gate: 'REVIEW', reasons };
  return { gate: 'RELEASE', reasons };
}
