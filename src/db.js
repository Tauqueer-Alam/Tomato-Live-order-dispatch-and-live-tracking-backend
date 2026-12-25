import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 12,
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 12000,
  query_timeout: 15000,
});
if (process.env.VERCEL) attachDatabasePool(pool);
pool.on('error', (e) => console.error('Idle database connection', e.code));

export async function one(sql, params = [], db = pool) {
  return (await db.query(sql, params)).rows[0];
}

export async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
