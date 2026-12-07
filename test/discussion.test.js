// Discussion rooms on public reading lists, regulated (or absent) on course
// lists; plus the A5 S9 required / suggested flag and list sorting.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase, startServer } from './helpers.js';
import { config } from '../src/config.js';

let server;
let librarian;
const people = {};
const as = {};
let books;

before(async () => {
  await setupDatabase();
  server = await startServer();
  librarian = await mkUser('librarian');
  for (const [key, role] of [['owner', 'student'], ['prof', 'professor'], ['reader', 'student'], ['other', 'student'], ['admin', 'admin']]) {
    people[key] = await mkUser(role);
    as[key] = await server.client().loginAs(people[key]);
  }
  books = [await mkBook(librarian), await mkBook(librarian), await mkBook(librarian)];
});
after(async () => {
  await server.close();
  await closePool();
});

const newList = async (client, body) => {
  const res = await client.post('/api/lists', { books: [books[0].bookId, books[1].bookId], ...body });
  assert.equal(res.status, 201, res.text);
  return res.body.id;
};

test('a public list has an open room: readers post and everyone who can see the list reads', async () => {
  const id = await newList(as.owner, { title: 'Open room', visibility: 'public' });
  const detail = (await as.reader.get(`/api/lists/${id}`)).body;
  assert.deepEqual([detail.chat_mode, detail.chat_available, detail.can_moderate], ['open', true, false]);

  const posted = await as.reader.post(`/api/lists/${id}/messages`, { body: 'Is chapter 3 essential?' });
  assert.equal(posted.status, 201);
  assert.equal(posted.body.status, 'visible');
  await as.owner.post(`/api/lists/${id}/messages`, { body: 'Yes, read it first.' });

  const room = (await as.other.get(`/api/lists/${id}/messages`)).body;
  assert.deepEqual(room.items.map((m) => m.body), ['Is chapter 3 essential?', 'Yes, read it first.']);
  assert.deepEqual(room.items.map((m) => m.by_owner), [false, true]);
  assert.ok(room.items.every((m) => !('email' in m)), 'no email addresses in the room');
  assert.equal((await as.other.get('/api/lists?scope=public')).body.items.find((l) => l.id === id).message_count, 2);
});

test('private and shared lists have no room; a stranger gets "not found" exactly as for a missing list', async () => {
  const priv = await newList(as.owner, { title: 'Private', visibility: 'private' });
  const shared = await newList(as.owner, { title: 'Shared', visibility: 'shared' });
  await as.owner.post(`/api/lists/${shared}/contributors`, { invites: [{ email: people.reader.email, role: 'viewer' }] });

  const missing = await as.other.get('/api/lists/999999/messages');
  const hidden = await as.other.get(`/api/lists/${priv}/messages`);
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, missing.body);

  assert.equal((await as.owner.get(`/api/lists/${priv}/messages`)).status, 403);
  assert.equal((await as.reader.post(`/api/lists/${shared}/messages`, { body: 'hi' })).status, 403);
  assert.equal((await as.reader.get(`/api/lists/${shared}`)).body.chat_available, false);
});

test('making a public list private takes its room away from readers', async () => {
  const id = await newList(as.owner, { title: 'Soon private', visibility: 'public' });
  await as.reader.post(`/api/lists/${id}/messages`, { body: 'Hello' });
  await as.owner.patch(`/api/lists/${id}`, { visibility: 'private' });
  assert.equal((await as.reader.get(`/api/lists/${id}/messages`)).status, 404);
});

test('course lists: the room is off by default, can never be open, and when moderated posts wait for the professor', async () => {
  const id = await newList(as.prof, { title: 'CS-1203 readings', visibility: 'public', course_code: 'cs-1203' });
  let detail = (await as.reader.get(`/api/lists/${id}`)).body;
  assert.deepEqual([detail.course_code, detail.chat_mode, detail.chat_available], ['CS-1203', 'off', false]);
  const closed = await as.reader.post(`/api/lists/${id}/messages`, { body: 'Hi' });
  assert.equal(closed.status, 403);
  assert.match(closed.body.error.message, /switched off for this course list/);

  // Never open: refused by the service, and by the database.
  const open = await as.prof.patch(`/api/lists/${id}`, { chat_mode: 'open' });
  assert.equal(open.status, 422);
  assert.ok(open.body.error.fields.chat_mode);
  await assert.rejects(query(`UPDATE reading_list SET chat_mode = 'open' WHERE id = $1`, [id]), { code: '23514' });
  assert.equal((await as.prof.post('/api/lists', { title: 'x', visibility: 'public', course_code: 'CS-2', chat_mode: 'open' })).status, 422);

  // Only the owner switches the mode.
  assert.equal((await as.reader.patch(`/api/lists/${id}`, { chat_mode: 'moderated' })).status, 403);
  assert.equal((await as.prof.patch(`/api/lists/${id}`, { chat_mode: 'moderated' })).status, 200);
  detail = (await as.reader.get(`/api/lists/${id}`)).body;
  assert.deepEqual([detail.chat_mode, detail.chat_available], ['moderated', true]);

  const q = await as.reader.post(`/api/lists/${id}/messages`, { body: 'Will the midterm cover chapter 4?' });
  assert.equal(q.body.status, 'pending');
  const fromProf = await as.prof.post(`/api/lists/${id}/messages`, { body: 'Office hours moved to Friday.' });
  assert.equal(fromProf.body.status, 'visible', "the professor's own posts need no approval");

  // Others see only approved posts; the author sees their own pending one; the professor sees the queue.
  assert.deepEqual((await as.other.get(`/api/lists/${id}/messages`)).body.items.map((m) => m.body), ['Office hours moved to Friday.']);
  const authorView = (await as.reader.get(`/api/lists/${id}/messages`)).body.items;
  assert.deepEqual(authorView.map((m) => [m.body, m.status]), [['Will the midterm cover chapter 4?', 'pending'], ['Office hours moved to Friday.', 'visible']]);
  const profView = (await as.prof.get(`/api/lists/${id}/messages`)).body;
  assert.deepEqual([profView.can_moderate, profView.pending_count], [true, 1]);

  // A reader cannot approve, and cannot even see someone else's pending post.
  assert.equal((await as.other.post(`/api/lists/${id}/messages/${q.body.id}/approve`)).status, 404);
  assert.equal((await as.prof.post(`/api/lists/${id}/messages/${q.body.id}/approve`)).status, 200);
  assert.equal((await as.prof.post(`/api/lists/${id}/messages/${q.body.id}/approve`)).status, 409);
  assert.equal((await as.other.get(`/api/lists/${id}/messages`)).body.items.length, 2);
});

test('adding a course code to a list with an open room switches the room off', async () => {
  const id = await newList(as.prof, { title: 'Will become a course list', visibility: 'public' });
  assert.equal((await as.prof.get(`/api/lists/${id}`)).body.chat_mode, 'open');
  await as.prof.patch(`/api/lists/${id}`, { course_code: 'CS-3810' });
  assert.equal((await as.prof.get(`/api/lists/${id}`)).body.chat_mode, 'off');
});

test('moderation: authors remove their own posts, owners and admins remove anyone\'s, others cannot', async () => {
  const id = await newList(as.owner, { title: 'Moderated by owner', visibility: 'public' });
  const m1 = (await as.reader.post(`/api/lists/${id}/messages`, { body: 'first' })).body;
  const m2 = (await as.reader.post(`/api/lists/${id}/messages`, { body: 'second' })).body;
  const m3 = (await as.other.post(`/api/lists/${id}/messages`, { body: 'third' })).body;

  assert.equal((await as.other.post(`/api/lists/${id}/messages/${m1.id}/remove`)).status, 403);
  assert.equal((await as.reader.post(`/api/lists/${id}/messages/${m1.id}/remove`)).status, 200);
  assert.equal((await as.owner.post(`/api/lists/${id}/messages/${m2.id}/remove`)).status, 200);
  assert.equal((await as.admin.post(`/api/lists/${id}/messages/${m3.id}/remove`)).status, 200);
  assert.equal((await as.owner.post(`/api/lists/${id}/messages/${m3.id}/explode`)).status, 422);
  assert.deepEqual((await as.reader.get(`/api/lists/${id}/messages`)).body.items, []);
});

test('messages are validated and flood-limited', async () => {
  const id = await newList(as.owner, { title: 'Busy room', visibility: 'public' });
  assert.equal((await as.reader.post(`/api/lists/${id}/messages`, { body: '   ' })).status, 422);
  assert.equal((await as.reader.post(`/api/lists/${id}/messages`, { body: 'x'.repeat(config.chatMaxLength + 1) })).status, 422);
  for (let i = 0; i < config.chatBurst; i += 1) {
    assert.equal((await as.reader.post(`/api/lists/${id}/messages`, { body: `msg ${i}` })).status, 201);
  }
  const flood = await as.reader.post(`/api/lists/${id}/messages`, { body: 'one too many' });
  assert.equal(flood.status, 429);
  assert.equal((await as.other.post(`/api/lists/${id}/messages`, { body: 'someone else is fine' })).status, 201);
});

test('older messages page backwards with "before"', async () => {
  const id = await newList(as.owner, { title: 'Long room', visibility: 'public' });
  await query(
    `INSERT INTO list_message (list_id, user_id, body) SELECT $1, $2, 'm' || g FROM generate_series(1, 12) g`,
    [id, people.reader.id],
  );
  const latest = (await as.other.get(`/api/lists/${id}/messages?limit=5`)).body;
  assert.deepEqual(latest.items.map((m) => m.body), ['m8', 'm9', 'm10', 'm11', 'm12']);
  assert.equal(latest.has_older, true);
  const older = (await as.other.get(`/api/lists/${id}/messages?limit=5&before=${latest.items[0].id}`)).body;
  assert.deepEqual(older.items.map((m) => m.body), ['m3', 'm4', 'm5', 'm6', 'm7']);
});

test('A5 S9: entries can be marked required or suggested by owners and editors only', async () => {
  const id = await newList(as.prof, { title: 'Course with required reading', visibility: 'public', course_code: 'CS-1000', required: [books[0].bookId] });
  let entries = (await as.prof.get(`/api/lists/${id}`)).body.entries;
  assert.deepEqual(entries.map((e) => e.required), [true, false]);

  assert.equal((await as.reader.patch(`/api/lists/${id}/entries/${books[1].bookId}`, { required: true })).status, 403);
  assert.equal((await as.prof.patch(`/api/lists/${id}/entries/${books[1].bookId}`, { required: 'yes' })).status, 422);
  assert.equal((await as.prof.patch(`/api/lists/${id}/entries/${books[1].bookId}`, { required: true, note: 'Chapters 1-4' })).status, 200);
  assert.equal((await as.prof.post(`/api/lists/${id}/entries`, { book_id: books[2].bookId, required: true })).status, 201);
  entries = (await as.reader.get(`/api/lists/${id}`)).body.entries;
  assert.deepEqual(entries.map((e) => [e.required, e.note]), [[true, ''], [true, 'Chapters 1-4'], [true, '']]);
  assert.equal((await as.prof.patch(`/api/lists/${id}/entries/999999`, { required: false })).status, 404);
});

test('public lists can be sorted by title and by course code (A5 6.4)', async () => {
  const byTitle = (await as.reader.get('/api/lists?scope=public&sort=title&limit=50')).body.items.map((l) => l.title.toLowerCase());
  assert.deepEqual(byTitle, [...byTitle].sort());
  const byCourse = (await as.reader.get('/api/lists?scope=public&sort=course&limit=50')).body.items.map((l) => l.course_code);
  const withCode = byCourse.filter(Boolean);
  assert.deepEqual(withCode, [...withCode].sort());
  assert.ok(byCourse.indexOf(null) === -1 || byCourse.slice(byCourse.indexOf(null)).every((c) => c === null), 'lists without a code come last');
});
