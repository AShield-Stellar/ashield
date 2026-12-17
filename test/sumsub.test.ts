import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  signRequest, sumsub, sumsubProvider, toProviderEvidence, toOwnershipEvidence, SumsubConfigError, ProviderUnavailableError,
} from '../src/sumsub.ts';

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const TOKEN = 'sbx:tok-ABCDEF0123456789';
const SECRET = 'sec-0123456789abcdef';
const NOW = 1765100000_000;

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
function fakeFetch(reply: (s: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const s = { url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? '') };
    seen.push(s);
    return reply(s);
  }) as typeof fetch;
  return { f, seen };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const client = (reply: (s: Seen) => Response | Promise<Response>, extra = {}) => {
  const { f, seen } = fakeFetch(reply);
  return { c: sumsub({ appToken: TOKEN, secretKey: SECRET, baseUrl: 'https://sumsub.test', fetch: f, now: () => NOW, ...extra }), seen };
};

test('signature matches the fixed vectors', () => {
  assert.equal(signRequest('test-secret', 1765100000, 'POST', '/resources/applicants?levelName=basic-kyb-level', '{"type":"company"}'),
    'b7d7c1ff3a34d21ceb67d78a6fe15e70aa1389f2151d2f8bff7a5c0273e257b9');
  assert.equal(signRequest('test-secret', 1765100000, 'GET', '/resources/applicants/abc/one', ''),
    '11062c20cf5599549cd58777a41a593b912b03150f2362c318766af29ef4ddc1');
});

test('changing one body byte changes the signature', () => {
  const a = signRequest('test-secret', 1765100000, 'POST', '/resources/applicants', '{"type":"company"}');
  const b = signRequest('test-secret', 1765100000, 'POST', '/resources/applicants', '{"type":"compant"}');
  assert.notEqual(a, b);
});

test('a non-sandbox token is refused unless allowed', () => {
  assert.throws(() => sumsub({ appToken: 'prd:tok', secretKey: SECRET }), (e: unknown) => e instanceof SumsubConfigError && /production token refused/.test(e.message));
  assert.equal(sumsub({ appToken: 'prd:tok', secretKey: SECRET, allowProduction: true }).mode, 'production');
  assert.equal(sumsub({ appToken: TOKEN, secretKey: SECRET }).mode, 'sandbox');
  assert.throws(() => sumsub({ appToken: '', secretKey: SECRET }), SumsubConfigError);
});

test('simulation is refused outside the sandbox', () => {
  const prod = sumsub({ appToken: 'prd:tok', secretKey: SECRET, allowProduction: true });
  assert.throws(() => sumsubProvider(prod, { levelName: 'basic-kyb-level', simulate: 'GREEN' }), SumsubConfigError);
});

test('401 is a configuration error that never echoes the token or secret', async () => {
  const { c } = client(() => json(401, { description: `bad token ${TOKEN}`, code: 401, correlationId: 'x', errorCode: 4000 }));
  await assert.rejects(c.getApplicant('abc'), (e: unknown) => {
    assert.ok(e instanceof SumsubConfigError);
    assert.match(e.message, /401/);
    assert.ok(!e.message.includes(TOKEN) && !e.message.includes(SECRET) && !e.message.includes('tok-ABC'));
    return true;
  });
});

test('other 4xx is a plain error with status and code', async () => {
  const { c } = client(() => json(409, { description: 'already exists', code: 409, errorCode: 4005 }));
  await assert.rejects(c.getApplicant('abc'), (e: unknown) => e instanceof Error && !(e instanceof SumsubConfigError) && /409/.test(e.message));
});

test('5xx and timeouts become UNAVAILABLE evidence through sumsubProvider', async () => {
  const timeout = () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  for (const reply of [() => json(503, { code: 503 }), timeout]) {
    const { c } = client(reply);
    await assert.rejects(c.getApplicant('abc'), ProviderUnavailableError);
    const r = await sumsubProvider(c, { levelName: 'basic-kyb-level' })({ caseId: 7, legalName: 'Acme', country: 'CHE' });
    assert.equal(r.provider.status, 'UNAVAILABLE');
    assert.equal(r.ownership.status, 'UNAVAILABLE');
    assert.equal(r.provider.mode, 'sandbox');
    assert.ok(r.provider.error);
  }
});

test('the request carries the four headers and signs the exact body sent', async () => {
  const { c, seen } = client(() => json(200, { id: 'app1' }));
  const id = await c.createCompanyApplicant({ externalUserId: 'case-1', levelName: 'basic-kyb-level', companyName: 'Acme', country: 'CHE', registrationNumber: 'CHE1' });
  assert.equal(id, 'app1');
  const s = seen[0];
  assert.equal(s.method, 'POST');
  assert.equal(s.url, 'https://sumsub.test/resources/applicants?levelName=basic-kyb-level');
  assert.deepEqual(JSON.parse(s.body), { externalUserId: 'case-1', type: 'company', fixedInfo: { companyInfo: { companyName: 'Acme', registrationNumber: 'CHE1', country: 'CHE' } } });
  assert.equal(s.headers['X-App-Token'], TOKEN);
  assert.equal(s.headers['X-App-Access-Ts'], '1765100000');
  assert.equal(s.headers['Content-Type'], 'application/json');
  assert.equal(s.headers['X-App-Access-Sig'], signRequest(SECRET, 1765100000, 'POST', '/resources/applicants?levelName=basic-kyb-level', s.body));
});

test('sumsubProvider creates an applicant, simulates GREEN in the sandbox and reads status and owners', async () => {
  const { c, seen } = client(s => {
    if (s.method === 'POST' && s.url.endsWith('levelName=basic-kyb-level')) return json(200, { id: 'app9' });
    if (s.url.endsWith('/status/testCompleted')) return json(200, { ok: 1 });
    if (s.url.endsWith('/status')) return json(200, fx('sumsub-docs-review-green.json'));
    return json(200, fx('sumsub-docs-applicant-kyb2.json'));
  });
  const r = await sumsubProvider(c, { levelName: 'basic-kyb-level', simulate: 'GREEN' })({ caseId: 9, legalName: 'Acme', country: 'CHE' });
  assert.equal(r.applicantId, 'app9');
  assert.equal(r.provider.status, 'GREEN');
  assert.equal(r.ownership.status, 'RESOLVED');
  assert.equal(JSON.parse(seen[0].body).externalUserId, 'case-9');
  assert.deepEqual(JSON.parse(seen[1].body), { reviewAnswer: 'GREEN', rejectLabels: [] });
});

test('sumsubProvider reuses an existing applicant and does not simulate again', async () => {
  const { c, seen } = client(s => json(200, s.url.endsWith('/status') ? fx('sumsub-docs-review-green.json') : fx('sumsub-docs-applicant-kyb2.json')));
  const r = await sumsubProvider(c, { levelName: 'basic-kyb-level', simulate: 'GREEN' })({ caseId: 9, legalName: 'Acme', country: 'CHE', applicantId: 'app9' });
  assert.equal(r.applicantId, 'app9');
  assert.deepEqual(seen.map(s => s.method), ['GET', 'GET']);
});

test('GREEN review maps to GREEN with the review timestamp', () => {
  const e = toProviderEvidence(fx('sumsub-docs-review-green.json'), 'sandbox');
  assert.equal(e.status, 'GREEN');
  assert.equal(e.reviewId, 'anGLu');
  assert.equal(e.providerTimestamp?.toISOString(), '2026-12-07T14:00:16.000Z');
  assert.equal(e.message, null);
});

test('RED FINAL and RED RETRY map to RED_FINAL and RED_RETRY', () => {
  const f = toProviderEvidence(fx('sumsub-docs-review-red-final.json'), 'sandbox');
  assert.equal(f.status, 'RED_FINAL');
  assert.deepEqual(f.labels, ['FORGERY']);
  assert.equal(f.message, 'We could not verify your profile.');
  const r = toProviderEvidence(fx('sumsub-docs-review-red-retry.json'), 'sandbox');
  assert.equal(r.status, 'RED_RETRY');
  assert.equal(r.message, 'Please upload the certificate of incorporation.');
});

test('a pending review maps to PENDING with the create timestamp', () => {
  const e = toProviderEvidence(fx('sumsub-docs-review-pending.json'), 'sandbox');
  assert.equal(e.status, 'PENDING');
  assert.equal(e.providerTimestamp?.toISOString(), '2026-12-07T13:58:20.000Z');
});

test('timestamps without an offset are read as UTC', () => {
  const e = toProviderEvidence({ ...fx('sumsub-docs-review-green.json'), reviewDate: '2026-12-07 14:00:16' }, 'sandbox');
  assert.equal(e.providerTimestamp?.toISOString(), '2026-12-07T14:00:16.000Z');
});

test('an unparseable review status is UNAVAILABLE', () => {
  for (const bad of [null, 'x', {}, { reviewStatus: 'completed', reviewResult: { reviewAnswer: 'MAYBE' } }]) {
    assert.equal(toProviderEvidence(bad, 'sandbox').status, 'UNAVAILABLE');
  }
});

test('ownership counts ubo beneficiaries in KYB 1.0 and 2.0 shapes', () => {
  assert.deepEqual(pick(toOwnershipEvidence(fx('sumsub-docs-applicant-kyb2.json'))), { status: 'RESOLVED', uboCount: 1 });
  assert.deepEqual(pick(toOwnershipEvidence(fx('sumsub-docs-applicant-kyb1.json'))), { status: 'RESOLVED', uboCount: 1 });
  assert.deepEqual(pick(toOwnershipEvidence(fx('sumsub-docs-applicant-no-beneficiaries.json'))), { status: 'UNRESOLVED', uboCount: 0 });
  assert.equal(toOwnershipEvidence(null).status, 'UNAVAILABLE');
});
const pick = (o: { status: string; uboCount: number }) => ({ status: o.status, uboCount: o.uboCount });
