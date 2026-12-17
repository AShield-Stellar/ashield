// Captures Sumsub sandbox fixtures for test/fixtures (HELD until sandbox credentials exist).
// Run: node --env-file-if-exists=.env.local scripts/capture-sumsub.ts
import { writeFileSync } from 'node:fs';
import { sumsub } from '../src/sumsub.ts';

const appToken = process.env.SUMSUB_APP_TOKEN ?? '';
const secretKey = process.env.SUMSUB_SECRET_KEY ?? '';
const levelName = process.env.SUMSUB_LEVEL || 'basic-kyb-level';
const client = sumsub({ appToken, secretKey });
if (client.mode !== 'sandbox') throw new Error('capture runs against the sandbox only');

const company = { levelName, companyName: 'Global Legal Entity Identifier Foundation', registrationNumber: 'CHE200595965', country: 'CHE' };
const run = Date.now();
const create = (tag: string) => client.createCompanyApplicant({ ...company, externalUserId: `capture-${run}-${tag}` });

const green = await create('green');
await client.simulateReview(green, 'GREEN');
const final = await create('red-final');
await client.simulateReview(final, 'RED', 'FINAL');
const retry = await create('red-retry');
await client.simulateReview(retry, 'RED', 'RETRY');

const files: Record<string, unknown> = {
  'sumsub-applicant-green.json': await client.getApplicant(green),
  'sumsub-review-green.json': await client.getReviewStatus(green),
  'sumsub-review-red-final.json': await client.getReviewStatus(final),
  'sumsub-review-red-retry.json': await client.getReviewStatus(retry),
};
for (const [name, body] of Object.entries(files)) {
  const text = JSON.stringify(body, null, 2);
  if (text.includes(appToken) || text.includes(secretKey)) throw new Error(`${name} contains a credential; not written`);
  writeFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), text + '\n');
  console.log(`wrote test/fixtures/${name}`);
}
