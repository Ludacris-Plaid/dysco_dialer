import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool, types } = pg;
types.setTypeParser(20, value => Number(value));
types.setTypeParser(1700, value => value);

const migrationsDir = fileURLToPath(new URL('../supabase/migrations', import.meta.url));

export function createPool(databaseUrl, options = {}) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return new Pool({
    connectionString: databaseUrl,
    max: options.max || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl: options.ssl
  });
}

export async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`create table if not exists public.schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`);
    const applied = new Set((await client.query('select name from public.schema_migrations')).rows.map(r => r.name));
    for (const name of readdirSync(migrationsDir).filter(n => n.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue;
      const sql = readFileSync(join(migrationsDir, name), 'utf8');
      await client.query(sql);
      await client.query('insert into public.schema_migrations(name) values($1)', [name]);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
