import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchSdn, parseSdn } from '../src/sanctions.ts';

test('live OFAC SDN download parses', { skip: process.env.LIVE !== '1' }, async () => {
  const xml = await fetchSdn();
  const t0 = performance.now();
  const list = parseSdn(xml);
  const ms = Math.round(performance.now() - t0);
  assert.ok(list.recordCount > 15000);
  console.log(`SDN ${list.version}: ${list.recordCount} entries, ${xml.length} bytes, parse ${ms} ms, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
});
