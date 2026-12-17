// Day-5 gate: one KYB case through GLEIF, the OFAC SDN list and the Sumsub sandbox.
// Run: node --env-file-if-exists=.env.local scripts/kyb-case.ts cases/day5-company.json
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { migrate } from '../src/db.ts';
import { ensureFreshList } from '../src/sanctions.ts';
import { gleif } from '../src/gleif.ts';
import { sumsub, sumsubProvider } from '../src/sumsub.ts';
import { runCase, type CaseInput } from '../src/cases.ts';

const appToken = process.env.SUMSUB_APP_TOKEN ?? '';
const secretKey = process.env.SUMSUB_SECRET_KEY ?? '';
const client = sumsub({ appToken, secretKey, allowProduction: process.env.SUMSUB_ALLOW_PRODUCTION === '1' });
const provider = sumsubProvider(client, { levelName: process.env.SUMSUB_LEVEL || 'basic-kyb-level', simulate: 'GREEN' });

const input: CaseInput = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migrate(db);
const loaded = await ensureFreshList(db, { now: new Date(), maxAgeHours: 24 });
const result = await runCase({ db, gleif: gleif(), provider, sanctions: async () => loaded }, input);

const decision = result.decisionId
  ? (await db.query('select state, reasons, policy_version, latency_ms from decisions where id = $1', [result.decisionId])).rows[0]
  : null;
const evidence = (await db.query(
  `select source, kind, status, provider_ref, provider_timestamp, jsonb_array_length(explanation) as n from evidence where id = any($1) order by id`,
  [result.evidenceIds],
)).rows;
await db.end();

const pack = {
  caseId: result.caseId,
  sep12Status: result.sep12Status,
  decision: decision && { state: decision.state, reasons: decision.reasons, policyVersion: decision.policy_version, latencyMs: decision.latency_ms },
  evidence: evidence.map(e => ({ source: e.source, kind: e.kind, status: e.status, providerRef: e.provider_ref, providerTimestamp: e.provider_timestamp, explanationCount: e.n })),
  sanctionsListVersion: loaded?.list.version ?? null,
  providerMode: client.mode,
  reviewSimulated: true,
  latencyTargetMs: 60000,
  generatedAt: new Date().toISOString(),
};
const text = JSON.stringify(pack, null, 2);
if (/"raw"/.test(text) || text.includes(appToken) || text.includes(secretKey) || /S[A-Z2-7]{55}/.test(text)) throw new Error('evidence pack failed redaction check');
writeFileSync(new URL('../docs/evidence/day5-kyb-case.json', import.meta.url), text + '\n');
console.log(text);

const timestamped = evidence.every(e => e.status === 'UNAVAILABLE' || e.provider_timestamp);
process.exitCode = decision && timestamped ? 0 : 1;
