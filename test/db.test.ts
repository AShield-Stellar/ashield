import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { migrate } from '../src/db.ts';
import { testDb } from './helpers.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await testDb()); await migrate(db); });
after(() => drop());
beforeEach(() => db.query('truncate kyb_cases cascade'));

const insertCase = (o: Partial<Record<'tenant_id' | 'customer_id' | 'legal_name' | 'country' | 'lei', string>> = {}) => {
  const r = { tenant_id: 't', customer_id: 'c', legal_name: 'Acme', country: 'CHE', lei: null as string | null, ...o };
  return db.query('insert into kyb_cases (tenant_id, customer_id, legal_name, country, lei) values ($1,$2,$3,$4,$5)',
    [r.tenant_id, r.customer_id, r.legal_name, r.country, r.lei]);
};

test('migrate is idempotent', async () => {
  await migrate(db); await migrate(db);
  const { rows } = await db.query(`select table_name from information_schema.tables where table_schema = current_schema() order by 1`);
  assert.deepEqual(rows.map(r => r.table_name), ['customers', 'decisions', 'events', 'evidence', 'gate_decisions', 'kyb_cases', 'payouts', 'sanctions_lists']);
});

test('a malformed LEI or alpha-2 country is rejected by the database', async () => {
  await assert.rejects(insertCase({ lei: 'bad' }));
  await assert.rejects(insertCase({ country: 'CH' }));
});

test('legal names are stored verbatim', async () => {
  const name = `Acme <script>'; DROP TABLE kyb_cases; --Ünïcode`;
  await insertCase({ legal_name: name });
  assert.equal((await db.query('select legal_name from kyb_cases')).rows[0].legal_name, name);
});

test('one case per tenant and customer; tenants are separate', async () => {
  await insertCase({ tenant_id: 'a', customer_id: 'c1' });
  await assert.rejects(insertCase({ tenant_id: 'a', customer_id: 'c1' }));
  await insertCase({ tenant_id: 'b', customer_id: 'c1' });
});
