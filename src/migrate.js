// Versioned schema migrations:  npm run migrate
//
// Applies every migrations/NNN_*.sql that has not run yet, each in its own
// transaction, and records it in schema_migrations.
//
// AWS-INTEGRATION [1: Amazon RDS for PostgreSQL]
// Run this once per deploy against RDS, before the new version takes traffic:
// as an ECS one-off task (`node src/migrate.js` as the command override) or
// from a machine that can reach the database's private subnet.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { closePool, query, withTx } from './db.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate({ quiet = false } = {}) {
  await query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    await withTx(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    });
    if (!quiet) console.log(`applied ${file}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await loadConfig();
  try {
    await migrate();
    console.log('migrations up to date');
  } finally {
    await closePool();
  }
}
