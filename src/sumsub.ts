import { createHmac } from 'node:crypto';

export class SumsubConfigError extends Error {}
export class ProviderUnavailableError extends Error {}

export type SumsubConfig = {
  appToken: string;
  secretKey: string;
  baseUrl?: string;
  allowProduction?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};
type Mode = 'sandbox' | 'production';

export type ProviderEvidence = {
  source: 'sumsub';
  status: 'GREEN' | 'RED_FINAL' | 'RED_RETRY' | 'PENDING' | 'UNAVAILABLE';
  reviewId: string | null;
  providerTimestamp: Date | null;
  message: string | null;
  labels: string[];
  mode: Mode;
  error: string | null;
  raw: unknown;
};
export type OwnershipEvidence = {
  source: 'sumsub';
  status: 'RESOLVED' | 'UNRESOLVED' | 'UNAVAILABLE';
  uboCount: number;
  error: string | null;
  raw: unknown;
};
export type KybProvider = (c: {
  caseId: number;
  legalName: string;
  country: string;
  registrationNumber?: string;
  applicantId?: string | null;
}) => Promise<{ applicantId: string | null; provider: ProviderEvidence; ownership: OwnershipEvidence }>;

type Json = Record<string, any>;

export function signRequest(secret: string, ts: number, method: string, pathWithQuery: string, body: string): string {
  return createHmac('sha256', secret).update(String(ts) + method.toUpperCase() + pathWithQuery + body).digest('hex');
}

const errorCode = (body: Json | null) => {
  const code = body?.errorCode ?? body?.code;
  return code === undefined ? '' : ` (code ${code})`;
};

export function sumsub(cfg: SumsubConfig) {
  if (!cfg.appToken || !cfg.secretKey) throw new SumsubConfigError('Sumsub app token and secret key are required');
  const sandbox = cfg.appToken.startsWith('sbx:');
  if (!sandbox && !cfg.allowProduction) throw new SumsubConfigError('production token refused');
  const mode: Mode = sandbox ? 'sandbox' : 'production';
  const base = cfg.baseUrl ?? 'https://api.sumsub.com';
  const f = cfg.fetch ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? 15_000;
  const now = cfg.now ?? Date.now;

  async function send(method: string, pathWithQuery: string, body: string): Promise<{ status: number; text: string }> {
    const ts = Math.floor(now() / 1000);
    const headers = {
      'X-App-Token': cfg.appToken,
      'X-App-Access-Ts': String(ts),
      'X-App-Access-Sig': signRequest(cfg.secretKey, ts, method, pathWithQuery, body),
      'Content-Type': 'application/json',
    };
    try {
      const r = await f(base + pathWithQuery, { method, headers, body: body || undefined, signal: AbortSignal.timeout(timeoutMs) });
      return { status: r.status, text: await r.text() };
    } catch (e) {
      throw new ProviderUnavailableError(`Sumsub ${method} failed: ${e instanceof Error ? e.name : 'error'}`);
    }
  }

  async function request(method: string, pathWithQuery: string, body?: unknown): Promise<unknown> {
    const r = await send(method, pathWithQuery, body === undefined ? '' : JSON.stringify(body));
    let parsed: Json | null = null;
    try { parsed = JSON.parse(r.text); } catch { parsed = null; }
    const what = `Sumsub HTTP ${r.status}${errorCode(parsed)}`;
    if (r.status === 401 || r.status === 403) throw new SumsubConfigError(what);
    if (r.status >= 500) throw new ProviderUnavailableError(what);
    if (r.status >= 400) throw new Error(what);
    if (parsed === null) throw new ProviderUnavailableError(`Sumsub HTTP ${r.status}: unparseable body`);
    return parsed;
  }

  const applicantPath = (id: string) => `/resources/applicants/${encodeURIComponent(id)}`;

  return {
    mode,
    request,
    async createCompanyApplicant(i: { externalUserId: string; levelName: string; companyName: string; registrationNumber?: string; country: string }) {
      const body = {
        externalUserId: i.externalUserId,
        type: 'company',
        fixedInfo: { companyInfo: { companyName: i.companyName, registrationNumber: i.registrationNumber, country: i.country } },
      };
      const r = (await request('POST', `/resources/applicants?levelName=${encodeURIComponent(i.levelName)}`, body)) as Json;
      if (typeof r.id !== 'string') throw new ProviderUnavailableError('Sumsub create applicant returned no id');
      return r.id as string;
    },
    getApplicant: (id: string) => request('GET', `${applicantPath(id)}/one`),
    getReviewStatus: (id: string) => request('GET', `${applicantPath(id)}/status`),
    async simulateReview(id: string, answer: 'GREEN' | 'RED', rejectType?: 'FINAL' | 'RETRY') {
      if (mode !== 'sandbox') throw new SumsubConfigError('review simulation is sandbox-only');
      const red = answer === 'RED';
      const body = red
        ? { reviewAnswer: answer, rejectLabels: [rejectType === 'FINAL' ? 'FORGERY' : 'DOCUMENT_PAGE_MISSING'], reviewRejectType: rejectType ?? 'RETRY' }
        : { reviewAnswer: answer, rejectLabels: [] };
      await request('POST', `${applicantPath(id)}/status/testCompleted`, body);
    },
  };
}

function sumsubDate(s: unknown): Date | null {
  const m = typeof s === 'string' ? s.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\+0000)?$/) : null;
  return m ? new Date(`${m[1]}T${m[2]}Z`) : null;
}

const providerEvidence = (status: ProviderEvidence['status'], mode: Mode, o: Partial<ProviderEvidence> = {}): ProviderEvidence => ({
  source: 'sumsub', status, reviewId: null, providerTimestamp: null, message: null, labels: [], mode, error: null, raw: null, ...o,
});

function reviewOutcome(rs: Json): ProviderEvidence['status'] | null {
  if (rs.reviewStatus !== 'completed') return 'PENDING';
  const answer = rs.reviewResult?.reviewAnswer;
  if (answer === 'GREEN') return 'GREEN';
  if (answer === 'RED') return rs.reviewResult?.reviewRejectType === 'FINAL' ? 'RED_FINAL' : 'RED_RETRY';
  return null;
}

export function toProviderEvidence(reviewStatus: unknown, mode: Mode): ProviderEvidence {
  const rs = reviewStatus as Json;
  if (!rs || typeof rs !== 'object' || typeof rs.reviewStatus !== 'string') {
    return providerEvidence('UNAVAILABLE', mode, { error: 'unparseable Sumsub review status', raw: reviewStatus });
  }
  const status = reviewOutcome(rs);
  if (!status) return providerEvidence('UNAVAILABLE', mode, { error: 'completed review without a known answer', raw: rs });
  return providerEvidence(status, mode, {
    reviewId: typeof rs.reviewId === 'string' ? rs.reviewId : null,
    providerTimestamp: sumsubDate(rs.reviewDate ?? rs.createDate),
    message: rs.reviewResult?.moderationComment ?? null,
    labels: Array.isArray(rs.reviewResult?.rejectLabels) ? rs.reviewResult.rejectLabels : [],
    raw: rs,
  });
}

const isUbo = (b: Json) => b?.type === 'ubo' || (Array.isArray(b?.types) && b.types.includes('ubo'));

export function toOwnershipEvidence(applicant: unknown): OwnershipEvidence {
  const a = applicant as Json;
  if (!a || typeof a !== 'object') return { source: 'sumsub', status: 'UNAVAILABLE', uboCount: 0, error: 'unparseable Sumsub applicant', raw: applicant };
  const beneficiaries = a.info?.companyInfo?.beneficiaries;
  const uboCount = Array.isArray(beneficiaries) ? beneficiaries.filter(isUbo).length : 0;
  return { source: 'sumsub', status: uboCount > 0 ? 'RESOLVED' : 'UNRESOLVED', uboCount, error: null, raw: a };
}

export function sumsubProvider(client: ReturnType<typeof sumsub>, o: { levelName: string; simulate?: 'GREEN' }): KybProvider {
  if (o.simulate && client.mode !== 'sandbox') throw new SumsubConfigError('review simulation is sandbox-only');
  return async c => {
    let applicantId = c.applicantId ?? null;
    try {
      if (!applicantId) {
        applicantId = await client.createCompanyApplicant({
          externalUserId: `case-${c.caseId}`, levelName: o.levelName, companyName: c.legalName, registrationNumber: c.registrationNumber, country: c.country,
        });
        if (o.simulate) await client.simulateReview(applicantId, o.simulate);
      }
      const [status, applicant] = await Promise.all([client.getReviewStatus(applicantId), client.getApplicant(applicantId)]);
      return { applicantId, provider: toProviderEvidence(status, client.mode), ownership: toOwnershipEvidence(applicant) };
    } catch (e) {
      if (!(e instanceof ProviderUnavailableError)) throw e;
      return {
        applicantId,
        provider: providerEvidence('UNAVAILABLE', client.mode, { error: e.message }),
        ownership: { source: 'sumsub', status: 'UNAVAILABLE', uboCount: 0, error: e.message, raw: null },
      };
    }
  };
}
