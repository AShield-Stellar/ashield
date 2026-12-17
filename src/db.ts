import pg from 'pg';
import { readFile } from 'node:fs/promises';

export type Queryable = pg.Pool | pg.PoolClient;

export async function migrate(db: Queryable): Promise<void> {
  await db.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

export async function withTx<T>(db: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
