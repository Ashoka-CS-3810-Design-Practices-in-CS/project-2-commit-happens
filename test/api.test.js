// FR1 role matrix, accounts, privacy (FR11, FR13), cover upload (ER6) and jobs, over HTTP.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, PASSWORD, query, setupDatabase, startServer } from './helpers.js';
import * as circulation from '../src/services/circulation.js';
import * as holds from '../src/services/holds.js';

let server;
const users = {};
const as = {};
let book;

before(async () => {
  await setupDatabase();
  await fs.rm('var/test-storage', { recursive: true, force: true });
  server = await startServer();
  for (const role of ['student', 'professor', 'researcher', 'staff', 'librarian', 'admin']) {
    users[role] = await mkUser(role);
    as[role] = await server.client().loginAs(users[role]);
  }
  as.anonymous = server.client();
  book = await mkBook(users.librarian, { title: 'Role Matrix Fixture', copies: 2 });
});
after(async () => {
  await server.close();
  await closePool();
});

test('role matrix: every protected endpoint allows exactly the intended roles', async () => {
  const members = ['student', 'professor', 'researcher', 'staff', 'librarian', 'admin'];
  // [method, path, body, roles that must NOT get 401/403]
  const endpoints = [
    ['get', '/api/catalogue', null, members],
    ['get', `/api/books/${book.bookId}`, null, members],
    ['get', '/api/profile', null, members],
    ['get', '/api/lists', null, members],
    ['get', '/api/recommendations', null, members],
    ['get', '/api/analytics', null, members],
    ['get', '/api/notifications', null, members],
    ['post', '/api/books', {}, ['librarian']],
    ['patch', `/api/books/${book.bookId}`, {}, ['librarian']],
    ['post', `/api/editions/${book.editionId}/copies`, { barcode: book.barcodes[0] }, ['librarian']],
    ['del', '/api/editions/999999', null, ['librarian']],
    ['post', `/api/editions/${book.editionId}/cover/upload-url`, {}, ['librarian']],
    ['post', '/api/loans/checkout', {}, ['librarian']],
    ['post', '/api/loans/return', {}, ['librarian']],
    ['get', '/api/loans/overdue', null, ['librarian']],
    ['get', '/api/loans/open', null, ['librarian']],
    ['get', '/api/borrowers?q=user', null, ['librarian']],
    ['get', '/api/catalogue/review', null, ['librarian']],
    ['get', '/api/admin/users', null, ['admin']],
    ['post', '/api/admin/users', {}, ['admin']],
    ['patch', '/api/admin/users/999999', { role: 'staff' }, ['admin']],
  ];
  for (const [method, path, body, allowed] of endpoints) {
    for (const role of [...members, 'anonymous']) {
      const { status } = await as[role][method](path, body ?? undefined);
      const label = `${role} ${method.toUpperCase()} ${path} -> ${status}`;
      if (role === 'anonymous') assert.equal(status, 401, label);
      else if (allowed.includes(role)) assert.ok(![401, 403].includes(status), label);
      else assert.equal(status, 403, label);
    }
  }
});

test('registration: Ashoka emails only, field-specific errors, always a student (ER1)', async () => {
  const c = server.client();
  const bad = await c.post('/api/auth/register', { email: 'someone@gmail.com', password: 'short', name: '' });
  assert.equal(bad.status, 422);
  assert.deepEqual(Object.keys(bad.body.error.fields).sort(), ['email', 'name', 'password']);

  const ok = await c.post('/api/auth/register', { email: 'New.Student@Ashoka.edu.in', password: 'a-long-password', name: 'New Student', role: 'admin' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.user.role, 'student', 'a role in the request body is ignored');
  assert.equal(ok.body.user.email, 'new.student@ashoka.edu.in');
  assert.equal((await c.get('/api/auth/me')).body.user.email, 'new.student@ashoka.edu.in');

  const dup = await server.client().post('/api/auth/register', { email: 'new.student@ashoka.edu.in', password: 'a-long-password', name: 'Again' });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.email);

  const stored = (await query(`SELECT password_hash FROM users WHERE email = 'new.student@ashoka.edu.in'`)).rows[0].password_hash;
  assert.match(stored, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
});

test('login gives one generic error for a wrong password and for an unknown email', async () => {
  const wrong = await server.client().post('/api/auth/login', { email: users.student.email, password: 'not-the-password' });
  const unknown = await server.client().post('/api/auth/login', { email: 'nobody@ashoka.edu.in', password: PASSWORD });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
});

test('a forged or tampered session cookie is ignored', async () => {
  const forged = Buffer.from(JSON.stringify({ uid: users.admin.id, exp: Date.now() + 3600_000 })).toString('base64url');
  const res = await fetch(`${server.base}/api/admin/users`, { headers: { cookie: `sid=${forged}.AAAA` } });
  assert.equal(res.status, 401);
});

test('sessions are opaque, stored only as a hash, and end on sign-out (A5 S8)', async () => {
  const login = await fetch(`${server.base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 't' },
    body: JSON.stringify({ email: users.staff.email, password: PASSWORD }),
  });
  const token = login.headers.get('set-cookie').split(';')[0].slice('sid='.length);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, no payload or signature inside the cookie');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  assert.equal((await query('SELECT user_id FROM app_session WHERE token_hash = $1', [hash])).rows[0].user_id, users.staff.id);
  assert.equal((await query('SELECT count(*) AS n FROM app_session WHERE token_hash = $1', [token])).rows[0].n, 0, 'raw token never stored');

  const headers = { cookie: `sid=${token}`, 'x-requested-with': 't' };
  assert.equal((await fetch(`${server.base}/api/profile`, { headers })).status, 200);
  assert.equal((await fetch(`${server.base}/api/auth/logout`, { method: 'POST', headers })).status, 200);
  assert.equal((await fetch(`${server.base}/api/profile`, { headers })).status, 401, 'a copied cookie stops working after sign-out');
});

test('state-changing requests without the X-Requested-With header are refused (CSRF)', async () => {
  const res = await fetch(`${server.base}/api/auth/logout`, { method: 'POST' });
  assert.equal(res.status, 403);
});

test('role changes and deactivation take effect on the very next request', async () => {
  const person = await mkUser('student');
  const client = await server.client().loginAs(person);
  assert.equal((await client.get('/api/loans/overdue')).status, 403);

  assert.equal((await as.admin.patch(`/api/admin/users/${person.id}`, { role: 'librarian' })).status, 200);
  assert.equal((await client.get('/api/loans/overdue')).status, 200, 'same session, new role');

  await as.admin.patch(`/api/admin/users/${person.id}`, { is_active: false });
  assert.equal((await client.get('/api/loans/overdue')).status, 401);
  assert.equal((await server.client().post('/api/auth/login', { email: person.email, password: PASSWORD })).status, 401);

  assert.equal((await as.admin.patch(`/api/admin/users/${users.admin.id}`, { role: 'student' })).status, 409, 'an admin cannot demote themself');
});

test('checkout and return through the API; the profile shows only the caller\'s own activity', async () => {
  const out = await as.librarian.post('/api/loans/checkout', { borrower_email: users.student.email, barcode: book.barcodes[0] });
  assert.equal(out.status, 201);
  await as.librarian.post('/api/loans/checkout', { borrower_email: users.staff.email, barcode: book.barcodes[1] });
  const hold = await as.professor.post(`/api/editions/${book.editionId}/holds`);
  assert.equal(hold.status, 201);
  assert.equal(hold.body.queue_position, 1);

  const mine = (await as.student.get('/api/profile')).body;
  assert.deepEqual(mine.active_loans.map((l) => l.title), ['Role Matrix Fixture']);
  const theirs = (await as.researcher.get('/api/profile')).body;
  assert.deepEqual([theirs.active_loans, theirs.history, theirs.holds], [[], [], []]);
  const waiting = (await as.professor.get('/api/profile')).body;
  assert.deepEqual(waiting.holds.map((h) => [h.status, h.queue_position]), [['WAITING', 1]]);

  // The book page shows counts to members and borrower identities to librarians only.
  const memberView = (await as.researcher.get(`/api/books/${book.bookId}`)).body;
  assert.equal(memberView.editions[0].queue_length, 1);
  assert.equal(memberView.editions[0].copies, undefined);
  assert.ok(!JSON.stringify(memberView).includes(users.student.email));
  const deskView = (await as.librarian.get(`/api/books/${book.bookId}`)).body;
  assert.equal(deskView.editions[0].copies[0].borrower_email, users.student.email);

  // A user cannot cancel someone else's hold, and gets "not found" rather than "forbidden".
  assert.equal((await as.student.del(`/api/holds/${hold.body.id}`)).status, 404);

  const back = await as.librarian.post('/api/loans/return', { barcode: book.barcodes[0] });
  assert.equal(back.body.copy_status, 'RESERVED');
  assert.equal(back.body.reserved_for.email, users.professor.email);
  assert.equal((await as.student.get('/api/profile')).body.history.length, 1);
});

test('analytics are aggregate only and trends need at least three borrowers', async () => {
  const trendBook = await mkBook(users.librarian, { title: 'Trend Fixture', subjects: ['Cartography'] });
  const lendAndReturn = async (user) => {
    await circulation.checkout({ librarianId: users.librarian.id, borrowerEmail: user.email, barcode: trendBook.barcodes[0] });
    await circulation.returnCopy({ barcode: trendBook.barcodes[0] });
  };
  const cell = async () => (await as.student.get('/api/analytics')).body.trends.find((t) => t.subject === 'Cartography');

  await lendAndReturn(users.student);
  await lendAndReturn(users.student); // the same reader twice counts once
  await lendAndReturn(users.staff);
  assert.equal(await cell(), undefined, 'two distinct borrowers: hidden');
  await lendAndReturn(users.researcher);
  assert.equal((await cell()).borrowers, 3);

  const body = (await as.student.get('/api/analytics')).body;
  assert.equal(body.popular.find((p) => p.title === 'Trend Fixture').borrowers, 3);
  const text = JSON.stringify(body);
  for (const u of Object.values(users)) assert.ok(!text.includes(u.email) && !text.includes(u.name), 'no personal data in analytics');
});

test('cover upload: signed URL, direct upload, confirm; bad files leave the placeholder (ER6)', async () => {
  const base = `/api/editions/${book.editionId}/cover`;
  assert.equal((await as.librarian.post(`${base}/upload-url`, { content_type: 'image/gif', size: 100 })).status, 422);
  assert.equal((await as.librarian.post(`${base}/upload-url`, { content_type: 'image/png', size: 3 * 1024 * 1024 })).status, 422);

  // A real 1x1 PNG.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const ticket = (await as.librarian.post(`${base}/upload-url`, { content_type: 'image/png', size: png.length })).body;
  assert.match(ticket.pending_key, new RegExp(`^pending/${book.editionId}/`));

  // An upload link that was tampered with is refused.
  const tampered = await fetch(server.base + ticket.upload.url.replace(/sig=[0-9a-f]{4}/, 'sig=0000'), { method: 'PUT', body: png });
  assert.equal(tampered.status, 403);
  // The pending object is not publicly readable.
  const put = await fetch(server.base + ticket.upload.url, { method: 'PUT', headers: ticket.upload.headers, body: png });
  assert.equal(put.status, 200);
  assert.equal((await fetch(`${server.base}/media/${ticket.pending_key}`)).status, 404);

  // A different edition cannot claim this upload.
  const other = await mkBook(users.librarian);
  assert.equal((await as.librarian.post(`/api/editions/${other.editionId}/cover/confirm`, { pending_key: ticket.pending_key })).status, 422);

  const confirmed = await as.librarian.post(`${base}/confirm`, { pending_key: ticket.pending_key });
  assert.equal(confirmed.status, 200);
  const served = await fetch(server.base + confirmed.body.cover_url);
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
  // A5 S7: the metadata lives in cover_image, referenced by the edition.
  const coverRow = `SELECT ci.object_key AS cover_key, ci.content_type, ci.size_bytes, ci.content_sha256, ci.uploaded_by
                      FROM edition e JOIN cover_image ci ON ci.id = e.cover_image_id WHERE e.id = $1`;
  const row = (await query(coverRow, [book.editionId])).rows[0];
  assert.match(row.cover_key, new RegExp(`^covers/${book.editionId}/.+\\.png$`));
  assert.deepEqual([row.content_type, row.size_bytes, row.uploaded_by], ['image/png', png.length, users.librarian.id]);
  assert.equal(row.content_sha256, crypto.createHash('sha256').update(png).digest('hex'));

  // Something that is not an image, declared as PNG: rejected, existing cover untouched.
  const fake = (await as.librarian.post(`${base}/upload-url`, { content_type: 'image/png', size: 20 })).body;
  await fetch(server.base + fake.upload.url, { method: 'PUT', body: Buffer.from('<script>alert(1)</script>') });
  assert.equal((await as.librarian.post(`${base}/confirm`, { pending_key: fake.pending_key })).status, 422);
  assert.equal((await query(coverRow, [book.editionId])).rows[0].cover_key, row.cover_key);
});

test('the jobs endpoint needs the shared token and expires overdue pickups', async () => {
  assert.equal((await server.client().post('/internal/jobs/run')).status, 403);
  assert.equal((await server.client().post('/internal/jobs/run', {}, { 'x-jobs-token': 'wrong-token-value' })).status, 403);

  const b = await mkBook(users.librarian);
  await circulation.checkout({ librarianId: users.librarian.id, borrowerEmail: users.student.email, barcode: b.barcodes[0] });
  const hold = await holds.placeHold(users.staff.id, b.editionId);
  await circulation.returnCopy({ barcode: b.barcodes[0] });
  await query(`UPDATE hold SET expires_at = now() - interval '1 minute' WHERE id = $1`, [hold.id]);

  const run = await server.client().post('/internal/jobs/run', {}, { 'x-jobs-token': 'test-jobs-token' });
  assert.equal(run.status, 200);
  assert.ok(run.body.expired_holds >= 1);
  assert.equal((await query('SELECT status FROM hold WHERE id = $1', [hold.id])).rows[0].status, 'EXPIRED');
  assert.equal((await query('SELECT status FROM copy WHERE barcode = $1', [b.barcodes[0]])).rows[0].status, 'AVAILABLE');
});
