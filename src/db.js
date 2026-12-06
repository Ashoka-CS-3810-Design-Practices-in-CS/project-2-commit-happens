// Data-access entry point: one connection pool and a transaction helper.

import pg from 'pg';
import { config } from './config.js';

// Return BIGINT (ids, count(*)) as JS numbers; our ids stay far below 2^53.
pg.types.setTypeParser(20, Number);

let pool;

export function getPool() {
  if (!pool) {
    // AWS-INTEGRATION [1: Amazon RDS for PostgreSQL]
    // config.databaseUrl is the RDS endpoint in production. RDS should be created
    // with rds.force_ssl=1, so DB_SSL=true is required there. For full
    // certificate verification, download the RDS CA bundle
    // (https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem), ship it
    // in the image and replace the line below with
    //   ssl: { ca: fs.readFileSync('global-bundle.pem', 'utf8') }
    const ssl = config.dbSsl ? { rejectUnauthorized: false } : undefined;
    pool = new pg.Pool({ connectionString: config.databaseUrl, ssl, max: 10 });
    pool.on('error', (err) => console.error(JSON.stringify({ level: 'error', msg: 'idle db client error', err: err.message })));
  }
  return pool;
}

export function query(text, params) {
  return getPool().query(text, params);
}

// Runs fn inside one transaction. Any throw rolls everything back (ER9), so a
// loan, a copy status and a queue change can never be saved partially.
export async function withTx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool() {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}
