// FR9, FR10: reading lists and the sharing permission matrix, through the HTTP API.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closePool, mkBook, mkUser, query, setupDatabase, startServer } from './helpers.js';
import * as circulation from '../src/services/circulation.js';
import * as holds from '../src/services/holds.js';

let server;
let librarian;
const people = {};
const as = {};
let books;

before(async () => {
  await setupDatabase();
  server = await startServer();
  librarian = await mkUser('librarian');
  for (const [key, role] of [['owner', 'professor'], ['editor', 'student'], ['viewer', 'student'], ['stranger', 'student']]) {
    people[key] = await mkUser(role);
    as[key] = await server.client().loginAs(people[key]);
  }
  books = [await mkBook(librarian), await mkBook(librarian), await mkBook(librarian)];
});
after(async () => {
  await server.close();
  await closePool();
});

async function mkList(visibility) {
  const res = await as.owner.post('/api/lists', { title: `A ${visibility} list`, visibility, books: [books[0].bookId, books[1].bookId] });
  assert.equal(res.status, 201);
  const invited = await as.owner.post(`/api/lists/${res.body.id}/contributors`, {
    invites: [{ email: people.editor.email, role: 'editor' }, { email: people.viewer.email, role: 'viewer' }],
  });
  assert.equal(invited.status, 200);
  return res.body.id;
}

// Tries one of each kind of action and reports which were allowed.
async function probe(client, listId) {
  const view = (await client.get(`/api/lists/${listId}`)).status;
  const add = (await client.post(`/api/lists/${listId}/entries`, { book_id: books[2].bookId })).status;
  if (add === 201) await client.del(`/api/lists/${listId}/entries/${books[2].bookId}`);
  const rename = (await client.patch(`/api/lists/${listId}`, { title: 'Renamed' })).status;
  const visibility = (await client.patch(`/api/lists/${listId}`, { visibility: 'public' })).status;
  const invite = (await client.post(`/api/lists/${listId}/contributors`, { invites: [{ email: people.stranger.email }] })).status;
  if (invite === 200) await client.del(`/api/lists/${listId}/contributors/${people.stranger.id}`);
  return { view, add, rename, visibility, invite };
}

test('permission matrix on a SHARED list (owner / editor / viewer / stranger)', async () => {
  // Fresh list per actor so one probe cannot affect the next.
  assert.deepEqual(await probe(as.editor, await mkList('shared')), { view: 200, add: 201, rename: 200, visibility: 403, invite: 403 });
  assert.deepEqual(await probe(as.viewer, await mkList('shared')), { view: 200, add: 403, rename: 403, visibility: 403, invite: 403 });
  // To a stranger a shared list does not exist at all, even by direct URL.
  assert.deepEqual(await probe(as.stranger, await mkList('shared')), { view: 404, add: 404, rename: 404, visibility: 404, invite: 404 });
  assert.deepEqual(await probe(as.owner, await mkList('shared')), { view: 200, add: 201, rename: 200, visibility: 200, invite: 200 });
});

test('a PRIVATE list is visible to its owner only, even to people already invited', async () => {
  const id = await mkList('private');
  for (const who of ['editor', 'viewer', 'stranger']) {
    assert.deepEqual(await probe(as[who], id), { view: 404, add: 404, rename: 404, visibility: 404, invite: 404 }, who);
  }
  assert.equal((await as.owner.get(`/api/lists/${id}`)).status, 200);
  // The "not found" body is identical to that of a list that does not exist.
  const hidden = await as.stranger.get(`/api/lists/${id}`);
  const missing = await as.stranger.get('/api/lists/99999999');
  assert.deepEqual(hidden.body, missing.body);
});

test('a PUBLIC list is readable by everyone but editable only by owner and editors', async () => {
  const id = await mkList('public');
  assert.deepEqual(await probe(as.stranger, id), { view: 200, add: 403, rename: 403, visibility: 403, invite: 403 });
  assert.deepEqual(await probe(as.viewer, id), { view: 200, add: 403, rename: 403, visibility: 403, invite: 403 });
  assert.equal((await as.editor.post(`/api/lists/${id}/entries`, { book_id: books[2].bookId })).status, 201);
  // Public readers do not see who the contributors are.
  assert.deepEqual((await as.stranger.get(`/api/lists/${id}`)).body.contributors, []);
  assert.equal((await as.owner.get(`/api/lists/${id}`)).body.contributors.length, 2);
});

test('browse endpoints never leak lists the caller cannot see', async () => {
  const shared = await mkList('shared');
  const priv = await mkList('private');
  const pub = await mkList('public');
  const seenBy = async (client, scope) => new Set((await client.get(`/api/lists?scope=${scope}&limit=50`)).body.items.map((l) => l.id));

  const strangerPublic = await seenBy(as.stranger, 'public');
  assert.ok(strangerPublic.has(pub) && !strangerPublic.has(shared) && !strangerPublic.has(priv));
  assert.equal((await seenBy(as.stranger, 'shared')).size, 0);
  const editorShared = await seenBy(as.editor, 'shared');
  assert.ok(editorShared.has(shared) && editorShared.has(pub) && !editorShared.has(priv));
  const mine = await seenBy(as.owner, 'mine');
  assert.ok(mine.has(shared) && mine.has(priv) && mine.has(pub));

  // Bookmarking a list you cannot see is also "not found".
  assert.equal((await as.stranger.put(`/api/lists/${priv}/bookmark`)).status, 404);
  assert.equal((await as.stranger.put(`/api/lists/${pub}/bookmark`)).status, 200);
  assert.ok((await seenBy(as.stranger, 'bookmarked')).has(pub));
});

test('validation: empty title, duplicate books, unknown invitee, course codes (ER5)', async () => {
  assert.equal((await as.owner.post('/api/lists', { title: '   ' })).body.error.fields.title, 'Title is required.');
  assert.equal((await as.owner.post('/api/lists', { title: 'Dup', books: [books[0].bookId, books[0].bookId] })).status, 400);

  const id = await mkList('shared');
  assert.equal((await as.owner.post(`/api/lists/${id}/entries`, { book_id: books[0].bookId })).body.error.code, 'duplicate_entry');

  const before = (await as.owner.get(`/api/lists/${id}`)).body.contributors.length;
  const invite = await as.owner.post(`/api/lists/${id}/contributors`, { invites: [{ email: people.stranger.email }, { email: 'ghost@ashoka.edu.in' }] });
  assert.equal(invite.status, 400);
  assert.match(invite.body.error.message, /ghost@ashoka\.edu\.in/);
  assert.equal((await as.owner.get(`/api/lists/${id}`)).body.contributors.length, before, 'a rejected invite adds nobody');

  // Only professors may label a list with a course code.
  assert.equal((await as.editor.post('/api/lists', { title: 'Fake course list', course_code: 'CS-1203' })).status, 403);
  assert.equal((await as.owner.post('/api/lists', { title: 'Real course list', course_code: 'cs-1203' })).status, 201);
});

test('entries keep their order, can be reordered, and show live availability', async () => {
  const id = await mkList('shared');
  await as.editor.post(`/api/lists/${id}/entries`, { book_id: books[2].bookId });
  const order = [books[2].bookId, books[0].bookId, books[1].bookId];
  assert.equal((await as.editor.put(`/api/lists/${id}/entries/order`, { book_ids: order })).status, 200);
  assert.equal((await as.editor.put(`/api/lists/${id}/entries/order`, { book_ids: order.slice(1) })).body.error.code, 'stale_order');

  // books[0]: its only copy goes on loan and one reader queues for it.
  await circulation.checkout({ librarianId: librarian.id, borrowerEmail: people.stranger.email, barcode: books[0].barcodes[0] });
  await holds.placeHold(people.viewer.id, books[0].editionId);

  const list = (await as.owner.get(`/api/lists/${id}`)).body;
  assert.deepEqual(list.entries.map((e) => e.book_id), order);
  const first = list.entries.find((e) => e.book_id === books[0].bookId);
  assert.deepEqual([first.editions, first.editions_available, first.queue_length], [1, 0, 1]);
  const other = list.entries.find((e) => e.book_id === books[1].bookId);
  assert.deepEqual([other.editions, other.editions_available, other.queue_length], [1, 1, 0]);

  const activity = await query('SELECT action FROM list_activity WHERE list_id = $1 ORDER BY id', [id]);
  assert.deepEqual(activity.rows.map((r) => r.action), ['create', 'invite', 'invite', 'add', 'reorder']);
});

test('only the owner can delete; contributors are notified when added', async () => {
  const id = await mkList('shared');
  assert.equal((await as.editor.del(`/api/lists/${id}`)).status, 403);
  assert.equal((await as.owner.del(`/api/lists/${id}`)).status, 200);
  assert.equal((await as.owner.get(`/api/lists/${id}`)).status, 404);

  const notes = (await as.editor.get('/api/notifications')).body;
  assert.ok(notes.items.some((n) => n.kind === 'list_invite'));
});
