import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { pool } from './db.js';
import { MIGRATIONS } from './generated/migrations.js';


export async function migrate(): Promise<void> {
  // Session-level advisory locks need a direct (unpooled) connection when a pooler such as PgBouncer is in front.
  const direct = process.env.DATABASE_URL_UNPOOLED;
  const client: pg.PoolClient | pg.Client = direct ? new pg.Client({ connectionString: direct }) : await pool.connect();
  if (direct) await (client as pg.Client).connect();
  try {
    // serialize concurrent boots (several replicas starting at once)
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const { name: f, sql } of MIGRATIONS) {
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
      if (done.rowCount) continue;
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      console.log(`migrated ${f}`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    if (direct) await (client as pg.Client).end(); else (client as pg.PoolClient).release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate().then(() => pool.end()).catch((e) => { console.error(e); process.exit(1); });
}
