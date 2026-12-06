// Test support: a separate database, a clean slate per test file, and small builders.

import { config } from '../src/config.js';
import pg from 'pg';

process.env.LOG_SILENT = 'true';
const mainUrl = config.databaseUrl;
const testUrl = new URL(mainUrl);
testUrl.pathname = '/ashoka_library_test';
config.databaseUrl = testUrl.toString();
config.jobsDriver = 'external';
config.jobsToken = 'test-jobs-token';
config.localStorageDir = 'var/test-storage';

const { closePool, query } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { resetData } = await import('../src/seed.js');
const { hashPassword } = await import('../src/auth.js');
const catalogue = await import('../src/services/catalogue.js');
const { createApp } = await import('../src/app.js');

export { query, closePool };

export async function setupDatabase() {
  const admin = new pg.Client({ connectionString: mainUrl });
  await admin.connect();
  const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'ashoka_library_test'`);
  if (!exists.rowCount) await admin.query('CREATE DATABASE ashoka_library_test');
  await admin.end();
  await migrate({ quiet: true });
  await resetData();
}

let counter = 0;
let cachedHash;
export const PASSWORD = 'correct-horse-9';

export async function mkUser(role = 'student', extra = {}) {
  counter += 1;
  cachedHash ??= await hashPassword(PASSWORD);
  const { rows } = await query(
    'INSERT INTO users (email, name, password_hash, role, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id, email, name, role',
    [`user${counter}@ashoka.edu.in`, extra.name ?? `User ${counter}`, cachedHash, role, extra.is_active ?? true],
  );
  return rows[0];
}

// Creates a book with one edition; returns ids and the copies' barcodes.
export async function mkBook(librarian, { title, authors = ['Test Author'], subjects = [], year = 2020, copies = 1, publisher = 'Test Press' } = {}) {
  counter += 1;
  const created = await catalogue.createBook(librarian, {
    title: title ?? `Book ${counter}`, authors, subjects, publisher, pub_year: year, copies, force_new: true,
  });
  const barcodes = (await query('SELECT barcode FROM copy WHERE edition_id = $1 ORDER BY barcode', [created.edition_id])).rows.map((r) => r.barcode);
  return { bookId: created.book_id, editionId: created.edition_id, barcodes };
}

// WAITING positions of an edition, in queue order: [[userId, position], ...]
export async function queueOf(editionId) {
  const { rows } = await query(
    `SELECT user_id, queue_position FROM hold WHERE edition_id = $1 AND status = 'WAITING' ORDER BY queue_position`,
    [editionId],
  );
  return rows.map((r) => [r.user_id, r.queue_position]);
}

// A running server plus a cookie-carrying client per user.
export async function startServer() {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  function client() {
    let cookie = '';
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { 'x-requested-with': 'test', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body: json, text };
    };
    return {
      get: (p) => call('GET', p),
      post: (p, b = {}, h) => call('POST', p, b, h),
      put: (p, b = {}) => call('PUT', p, b),
      patch: (p, b = {}) => call('PATCH', p, b),
      del: (p) => call('DELETE', p),
      async loginAs(user) {
        const res = await call('POST', '/api/auth/login', { email: user.email, password: PASSWORD });
        if (res.status !== 200) throw new Error(`login failed: ${res.text}`);
        return this;
      },
    };
  }
  return { base, client, close: () => new Promise((resolve) => server.close(resolve)) };
}
