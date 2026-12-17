import pg from 'pg';
import { randomBytes } from 'node:crypto';

export async function testDb(): Promise<{ db: pg.Pool; drop(): Promise<void> }> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required for DB tests');
  const schema = `t_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  return {
    db,
    async drop() {
      await db.query(`drop schema ${schema} cascade`);
      await db.end();
    },
  };
}
