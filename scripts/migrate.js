import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';

const dir = new URL('../db/', import.meta.url);
const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('Set DIRECT_URL or DATABASE_URL');
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15000 });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('tomato-migrations'))");
  await client.query(
    'CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY, digest text NOT NULL)',
  );
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    const sql = (await readFile(new URL(name, dir), 'utf8')).replaceAll('\r\n', '\n');
    const digest = createHash('sha256').update(sql).digest('hex');
    const { rows } = await client.query('SELECT digest FROM migrations WHERE name=$1', [name]);
    if (rows.length) {
      if (rows[0].digest !== digest) throw new Error('Applied migration changed: ' + name);
      continue;
    }
    await client.query(sql);
    await client.query('INSERT INTO migrations VALUES ($1,$2)', [name, digest]);
    console.log('Applied', name);
  }
  await client.query('COMMIT');
} catch (e) {
  await client.query('ROLLBACK');
  throw e;
} finally {
  await client.end();
}
