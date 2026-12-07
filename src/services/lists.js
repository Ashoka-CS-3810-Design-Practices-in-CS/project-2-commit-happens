// Reading lists, sharing and visibility (FR9, FR10, Workflow 3, Q7, Q8).
//
// Permission matrix (Q7):
//   action                                        owner  editor  viewer  other
//   view                                          yes    yes     yes     if public
//   add / remove / reorder entries, edit title    yes    yes     no      no
//   change visibility, contributors, delete       yes    no      no      no
//
// A list the user may not see is reported as "not found", exactly like a list
// that does not exist, so its existence is never revealed (ER5).

import { config } from '../config.js';
import { query, withTx } from '../db.js';
import { AppError, badRequest, cleanString, conflict, forbidden, notFound } from '../http.js';
import { coverUrl } from '../aws/storage.js';
import { notify } from './notifications.js';

const VISIBILITIES = ['private', 'shared', 'public'];
// Discussion room modes. A course list (one with a course code) may only be
// 'off' or 'moderated': the professor regulates what appears (DB check too).
const CHAT_MODES = ['open', 'moderated', 'off'];

function resolveChatMode(requested, courseCode, current = null) {
  let mode = requested === undefined || requested === null || requested === '' ? current : requested;
  if (mode == null) mode = courseCode ? 'off' : 'open';
  if (!CHAT_MODES.includes(mode)) throw badRequest('Discussion must be open, moderated or off.', { chat_mode: 'Choose open, moderated or off.' });
  if (courseCode && mode === 'open') {
    if (requested === 'open') {
      throw badRequest('A course list cannot have an open discussion room. Choose "moderated" or "off".', { chat_mode: 'Course lists can only be moderated or off.' });
    }
    mode = 'off'; // a course code was just added to a list whose room was open
  }
  return mode;
}

// CAN_VIEW as SQL (Q8). Every query that returns lists, entries or
// contributors goes through this one function, so no screen can skip it.
export function visibleTo(userParam, alias = 'l') {
  return `(${alias}.owner_id = ${userParam} OR ${alias}.visibility = 'public'
           OR (${alias}.visibility = 'shared' AND EXISTS (
                 SELECT 1 FROM list_contributor vc WHERE vc.list_id = ${alias}.id AND vc.user_id = ${userParam})))`;
}

// Loads a list with the caller's access level, or throws "not found".
async function loadList(client, listId, user, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT l.id, l.owner_id, l.title, l.description, l.visibility, l.course_code, l.chat_mode, l.created_at, l.updated_at,
            (SELECT lc.role FROM list_contributor lc WHERE lc.list_id = l.id AND lc.user_id = $2) AS contributor_role
       FROM reading_list l
      WHERE l.id = $1 AND ${visibleTo('$2')} ${lock ? 'FOR UPDATE OF l' : ''}`,
    [listId, user.id],
  );
  const list = rows[0];
  if (!list) throw notFound('That reading list does not exist.');
  list.access = list.owner_id === user.id ? 'owner' : (list.contributor_role || 'reader');
  list.can_edit = list.access === 'owner' || list.access === 'editor';
  return list;
}

function requireEdit(list) {
  if (!list.can_edit) throw forbidden('You can view this list but not change it.');
}
function requireOwner(list) {
  if (list.access !== 'owner') throw forbidden('Only the owner of a list can do that.');
}

async function record(client, listId, userId, action, { bookId = null, detail = '' } = {}) {
  await client.query(
    'INSERT INTO list_activity (list_id, user_id, action, book_id, detail) VALUES ($1, $2, $3, $4, $5)',
    [listId, userId, action, bookId, detail],
  );
  await client.query('UPDATE reading_list SET updated_at = now() WHERE id = $1', [listId]);
}

function uniqueIds(values, field) {
  const ids = (Array.isArray(values) ? values : []).map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw badRequest('Book ids must be positive integers.', { [field]: 'Contains an invalid book.' });
  if (new Set(ids).size !== ids.length) throw badRequest('The same book is listed twice.', { [field]: 'A book can only appear once in a list.' });
  return ids;
}

async function assertBooksExist(client, bookIds) {
  if (!bookIds.length) return;
  const { rows } = await client.query('SELECT id FROM book WHERE id = ANY($1) AND removed_at IS NULL', [bookIds]);
  if (rows.length !== bookIds.length) throw badRequest('One of those books is not in the catalogue.', { books: 'Contains a book that is not in the catalogue.' });
}

function validateCourseCode(user, value) {
  const code = cleanString(value, { max: 30 }).toUpperCase() || null;
  // Only professors can label a list as a course list, so others cannot imitate one.
  if (code && user.role !== 'professor') throw forbidden('Only professors can attach a course code to a list.');
  return code;
}

// ------------------------------------------------------------------ queries

const SUMMARY_COLUMNS = `
  l.id, l.title, l.description, l.visibility, l.course_code, l.chat_mode, l.updated_at,
  o.name AS owner_name, (l.owner_id = $1) AS is_owner,
  (SELECT count(*) FROM list_entry le WHERE le.list_id = l.id) AS book_count,
  (SELECT count(*) FROM list_bookmark lb WHERE lb.list_id = l.id) AS bookmark_count,
  EXISTS (SELECT 1 FROM list_bookmark lb WHERE lb.list_id = l.id AND lb.user_id = $1) AS bookmarked,
  (SELECT count(*) FROM list_message lm WHERE lm.list_id = l.id AND lm.status = 'visible') AS message_count`;

// scope: public | mine | shared (I contribute) | bookmarked
export async function browseLists(user, { scope = 'public', q, course, sort, limit, offset }) {
  const params = [user.id];
  const p = (value) => `$${params.push(value)}`;
  const where = [visibleTo('$1')];

  if (scope === 'mine') where.push('l.owner_id = $1');
  else if (scope === 'shared') where.push('EXISTS (SELECT 1 FROM list_contributor lc WHERE lc.list_id = l.id AND lc.user_id = $1)');
  else if (scope === 'bookmarked') where.push('EXISTS (SELECT 1 FROM list_bookmark lb WHERE lb.list_id = l.id AND lb.user_id = $1)');
  else where.push(`l.visibility = 'public'`);

  const text = cleanString(q, { max: 100 });
  if (text) where.push(`l.title ILIKE ${p(`%${text.replace(/[\\%_]/g, '\\$&')}%`)}`);
  const code = cleanString(course, { max: 30 });
  if (code) where.push(`l.course_code = ${p(code.toUpperCase())}`);

  // A5 6.4: browse by recency, bookmarks, title or course code, id as tie-break.
  const order = {
    bookmarks: 'bookmark_count DESC, l.updated_at DESC',
    title: 'lower(l.title) ASC, l.updated_at DESC',
    course: 'l.course_code ASC NULLS LAST, lower(l.title) ASC',
  }[sort] ?? 'l.updated_at DESC';
  const { rows } = await query(
    `SELECT ${SUMMARY_COLUMNS}
       FROM reading_list l JOIN users o ON o.id = l.owner_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${order}, l.id DESC
      LIMIT ${p(limit)} OFFSET ${p(offset)}`,
    params,
  );
  return rows;
}

export async function getList(user, listId) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user);
    const owner = (await client.query('SELECT name FROM users WHERE id = $1', [list.owner_id])).rows[0];

    // Availability is read live from the borrowing records and summed across
    // the book's editions ("1 of 3 editions available").
    const entries = (await client.query(
      `SELECT le.book_id, le.position, le.note, le.required, b.title, (b.removed_at IS NOT NULL) AS removed,
              (SELECT COALESCE(json_agg(a.name ORDER BY ba.position), '[]'::json)
                 FROM book_author ba JOIN author a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors,
              (SELECT ci.object_key FROM edition e JOIN cover_image ci ON ci.id = e.cover_image_id WHERE e.book_id = b.id AND e.removed_at IS NULL ORDER BY e.id LIMIT 1) AS cover_key,
              (SELECT count(*) FROM edition e WHERE e.book_id = b.id AND e.removed_at IS NULL AND e.record_status = 'ACTIVE') AS editions,
              (SELECT count(*) FROM edition e WHERE e.book_id = b.id AND e.removed_at IS NULL AND e.record_status = 'ACTIVE'
                  AND EXISTS (SELECT 1 FROM copy c WHERE c.edition_id = e.id AND c.removed_at IS NULL AND c.status = 'AVAILABLE')) AS editions_available,
              (SELECT count(*) FROM hold h JOIN edition e ON e.id = h.edition_id
                WHERE e.book_id = b.id AND h.status = 'WAITING') AS queue_length,
              u.name AS added_by_name
         FROM list_entry le
         JOIN book b ON b.id = le.book_id
         JOIN users u ON u.id = le.added_by
        WHERE le.list_id = $1
        ORDER BY le.position, le.added_at`,
      [listId],
    )).rows.map(({ cover_key: key, ...e }) => ({ ...e, cover_url: coverUrl(key) }));

    // Contributors are visible to the people on the list, not to public readers.
    let contributors = [];
    if (list.access !== 'reader') {
      contributors = (await client.query(
        `SELECT u.id AS user_id, u.name, u.email, lc.role
           FROM list_contributor lc JOIN users u ON u.id = lc.user_id
          WHERE lc.list_id = $1 ORDER BY u.name`,
        [listId],
      )).rows;
    }
    const bookmarked = (await client.query('SELECT 1 FROM list_bookmark WHERE list_id = $1 AND user_id = $2', [listId, user.id])).rowCount > 0;

    return {
      id: list.id, title: list.title, description: list.description, visibility: list.visibility,
      course_code: list.course_code, chat_mode: list.chat_mode, chat_available: chatAvailable(list),
      updated_at: list.updated_at, owner_name: owner.name,
      access: list.access, can_edit: list.can_edit, can_moderate: canModerate(list, user), bookmarked, entries, contributors,
    };
  });
}

// ---------------------------------------------------------------- mutations

export async function createList(user, input) {
  const title = cleanString(input.title, { max: 200 });
  if (!title) throw badRequest('A reading list needs a title.', { title: 'Title is required.' });
  const visibility = input.visibility ?? 'private';
  if (!VISIBILITIES.includes(visibility)) throw badRequest('Visibility must be private, shared or public.', { visibility: 'Choose private, shared or public.' });
  const courseCode = validateCourseCode(user, input.course_code);
  const chatMode = resolveChatMode(input.chat_mode, courseCode);
  const bookIds = uniqueIds(input.books, 'books');
  const required = new Set(Array.isArray(input.required) ? input.required.map(Number) : []);

  return withTx(async (client) => {
    await assertBooksExist(client, bookIds);
    const list = (await client.query(
      `INSERT INTO reading_list (owner_id, title, description, visibility, course_code, chat_mode)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [user.id, title, cleanString(input.description, { max: 2000 }), visibility, courseCode, chatMode],
    )).rows[0];
    for (const [i, bookId] of bookIds.entries()) {
      await client.query(
        'INSERT INTO list_entry (list_id, book_id, position, added_by, required) VALUES ($1, $2, $3, $4, $5)',
        [list.id, bookId, i + 1, user.id, required.has(bookId)],
      );
    }
    await record(client, list.id, user.id, 'create', { detail: title });
    return { id: list.id };
  });
}

export async function updateList(user, listId, input) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireEdit(list);

    let { title, description, visibility } = list;
    let courseCode = list.course_code;
    let chatMode = list.chat_mode;
    if (input.title !== undefined) {
      title = cleanString(input.title, { max: 200 });
      if (!title) throw badRequest('A reading list needs a title.', { title: 'Title is required.' });
    }
    if (input.description !== undefined) description = cleanString(input.description, { max: 2000 });
    if (input.visibility !== undefined && input.visibility !== list.visibility) {
      requireOwner(list);
      if (!VISIBILITIES.includes(input.visibility)) throw badRequest('Visibility must be private, shared or public.', { visibility: 'Choose private, shared or public.' });
      visibility = input.visibility;
      await record(client, listId, user.id, 'visibility', { detail: `${list.visibility} -> ${visibility}` });
    }
    if (input.course_code !== undefined && (cleanString(input.course_code).toUpperCase() || null) !== list.course_code) {
      requireOwner(list);
      courseCode = validateCourseCode(user, input.course_code);
    }
    if ((input.chat_mode !== undefined && input.chat_mode !== list.chat_mode) || courseCode !== list.course_code) {
      if (input.chat_mode !== undefined && input.chat_mode !== list.chat_mode) requireOwner(list);
      chatMode = resolveChatMode(input.chat_mode, courseCode, list.chat_mode);
      if (chatMode !== list.chat_mode) await record(client, listId, user.id, 'chat_mode', { detail: `${list.chat_mode} -> ${chatMode}` });
    }

    await client.query(
      'UPDATE reading_list SET title = $2, description = $3, visibility = $4, course_code = $5, chat_mode = $6, updated_at = now() WHERE id = $1',
      [listId, title, description, visibility, courseCode, chatMode],
    );
    return { id: listId };
  });
}

export async function deleteList(user, listId) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireOwner(list);
    await client.query('DELETE FROM reading_list WHERE id = $1', [listId]);
    return { id: listId, deleted: true };
  });
}

// Entry edits are per-entry operations under the list row lock, so two editors
// changing different entries never overwrite each other.
export async function addEntry(user, listId, input) {
  const [bookId] = uniqueIds([input.book_id], 'book_id');
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireEdit(list);
    await assertBooksExist(client, [bookId]);
    const exists = await client.query('SELECT 1 FROM list_entry WHERE list_id = $1 AND book_id = $2', [listId, bookId]);
    if (exists.rowCount) throw conflict('duplicate_entry', 'That book is already on this list.');
    await client.query(
      `INSERT INTO list_entry (list_id, book_id, position, note, added_by, required)
       SELECT $1, $2, 1 + COALESCE(max(position), 0), $3, $4, $5 FROM list_entry WHERE list_id = $1`,
      [listId, bookId, cleanString(input.note, { max: 500 }), user.id, input.required === true],
    );
    await record(client, listId, user.id, 'add', { bookId });
    return { list_id: listId, book_id: bookId };
  });
}

export async function removeEntry(user, listId, bookId) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireEdit(list);
    const gone = await client.query('DELETE FROM list_entry WHERE list_id = $1 AND book_id = $2 RETURNING position', [listId, bookId]);
    if (!gone.rowCount) throw notFound('That book is not on this list.');
    await client.query('UPDATE list_entry SET position = position - 1 WHERE list_id = $1 AND position > $2', [listId, gone.rows[0].position]);
    await record(client, listId, user.id, 'remove', { bookId });
    return { list_id: listId, book_id: bookId, removed: true };
  });
}

// Change an entry's note or its required / suggested flag (A5 S9).
export async function updateEntry(user, listId, bookId, input) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireEdit(list);
    const entry = (await client.query('SELECT note, required FROM list_entry WHERE list_id = $1 AND book_id = $2', [listId, bookId])).rows[0];
    if (!entry) throw notFound('That book is not on this list.');
    if (input.required !== undefined && typeof input.required !== 'boolean') {
      throw badRequest('"required" must be true or false.', { required: 'Must be true or false.' });
    }
    const note = input.note === undefined ? entry.note : cleanString(input.note, { max: 500 });
    const required = input.required === undefined ? entry.required : input.required;
    await client.query('UPDATE list_entry SET note = $3, required = $4 WHERE list_id = $1 AND book_id = $2', [listId, bookId, note, required]);
    if (required !== entry.required) await record(client, listId, user.id, required ? 'mark_required' : 'mark_suggested', { bookId });
    return { list_id: listId, book_id: bookId, note, required };
  });
}

export async function reorderEntries(user, listId, input) {
  const bookIds = uniqueIds(input.book_ids, 'book_ids');
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireEdit(list);
    const current = (await client.query('SELECT book_id FROM list_entry WHERE list_id = $1', [listId])).rows.map((r) => r.book_id);
    if (current.length !== bookIds.length || !current.every((id) => bookIds.includes(id))) {
      throw conflict('stale_order', 'The list changed while you were reordering it. Reload and try again.');
    }
    for (const [i, bookId] of bookIds.entries()) {
      await client.query('UPDATE list_entry SET position = $3 WHERE list_id = $1 AND book_id = $2', [listId, bookId, i + 1]);
    }
    await record(client, listId, user.id, 'reorder');
    return { list_id: listId };
  });
}

// Invite several people at once by email. Any unknown address rejects the
// whole request, so the owner never believes someone was added who was not.
export async function setContributors(user, listId, input) {
  const invites = Array.isArray(input.invites) ? input.invites : [];
  if (!invites.length) throw badRequest('Give at least one person to invite.', { invites: 'Add at least one email address.' });
  const wanted = new Map();
  for (const invite of invites) {
    const email = cleanString(invite?.email, { max: 200 }).toLowerCase();
    const role = invite?.role ?? 'viewer';
    if (!email) throw badRequest('An invite is missing its email address.', { invites: 'Every invite needs an email address.' });
    if (!['editor', 'viewer'].includes(role)) throw badRequest('A contributor is an editor or a viewer.', { invites: 'Role must be editor or viewer.' });
    wanted.set(email, role);
  }

  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireOwner(list);
    const { rows: users } = await client.query('SELECT id, email FROM users WHERE email = ANY($1) AND is_active', [[...wanted.keys()]]);
    const unknown = [...wanted.keys()].filter((email) => !users.some((u) => u.email === email));
    if (unknown.length) {
      throw badRequest(`No active account for: ${unknown.join(', ')}.`, { invites: `Unknown: ${unknown.join(', ')}` });
    }
    for (const u of users) {
      if (u.id === list.owner_id) continue; // the owner already has full access
      const role = wanted.get(u.email);
      const res = await client.query(
        `INSERT INTO list_contributor (list_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (list_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING (xmax = 0) AS inserted`,
        [listId, u.id, role],
      );
      await record(client, listId, user.id, 'invite', { detail: `${u.email} as ${role}` });
      if (res.rows[0].inserted) {
        await notify(client, u.id, 'list_invite', `You were added to "${list.title}"`,
          `${user.name} added you to the reading list "${list.title}" as ${role === 'editor' ? 'an editor' : 'a viewer'}.`
          + (list.visibility === 'shared' || list.visibility === 'public' ? '' : ' It becomes visible to you once the owner shares it.'));
      }
    }
    return { list_id: listId };
  });
}

export async function removeContributor(user, listId, contributorId) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    // A contributor may also remove themself.
    if (contributorId !== user.id) requireOwner(list);
    const gone = await client.query('DELETE FROM list_contributor WHERE list_id = $1 AND user_id = $2', [listId, contributorId]);
    if (!gone.rowCount) throw notFound('That person is not a contributor to this list.');
    await record(client, listId, user.id, 'uninvite', { detail: String(contributorId) });
    return { list_id: listId };
  });
}

export async function setBookmark(user, listId, on) {
  return withTx(async (client) => {
    await loadList(client, listId, user);
    if (on) await client.query('INSERT INTO list_bookmark (user_id, list_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, listId]);
    else await client.query('DELETE FROM list_bookmark WHERE user_id = $1 AND list_id = $2', [user.id, listId]);
    return { list_id: listId, bookmarked: on };
  });
}

// Lists a user may add a given book to (for the "Add to list" control).
export async function editableLists(user) {
  const { rows } = await query(
    `SELECT l.id, l.title FROM reading_list l
      WHERE l.owner_id = $1
         OR (l.visibility IN ('shared', 'public') AND EXISTS (
               SELECT 1 FROM list_contributor lc WHERE lc.list_id = l.id AND lc.user_id = $1 AND lc.role = 'editor'))
      ORDER BY l.title`,
    [user.id],
  );
  return rows;
}

// Administrator: hand a list to someone else when its owner is deactivated (Q7).
export async function reassignList(listId, newOwnerEmail) {
  return withTx(async (client) => {
    const list = (await client.query('SELECT id FROM reading_list WHERE id = $1 FOR UPDATE', [listId])).rows[0];
    if (!list) throw notFound('That reading list does not exist.');
    const owner = (await client.query('SELECT id FROM users WHERE email = $1 AND is_active', [newOwnerEmail])).rows[0];
    if (!owner) throw badRequest('No active account has that email.', { email: 'Unknown or deactivated account.' });
    await client.query('DELETE FROM list_contributor WHERE list_id = $1 AND user_id = $2', [listId, owner.id]);
    await client.query('UPDATE reading_list SET owner_id = $2, updated_at = now() WHERE id = $1', [listId, owner.id]);
    return { id: listId, owner_id: owner.id };
  });
}

// ------------------------------------------------------- discussion rooms
// A room exists only on a PUBLIC list whose chat_mode is not 'off'. Who can
// read it is exactly who can see the list (the same visibleTo predicate), so a
// list that is made private again takes its room with it.
//
//   mode        who may post      what others see
//   open        any reader        messages at once
//   moderated   any reader        the owner's messages at once; everyone
//                                 else's after the owner approves them
//   off         nobody            no room
//
// Course lists (with a course code) are never 'open' (resolveChatMode and a
// CHECK constraint), so a professor's course list either has no room or a
// room the professor regulates.
//
// Moderators: the list owner, and administrators (for abuse reports).
// Authors can always remove their own messages.

function chatAvailable(list) {
  return list.visibility === 'public' && list.chat_mode !== 'off';
}

function canModerate(list, user) {
  return list.owner_id === user.id || user.role === 'admin';
}

function requireChat(list) {
  if (!chatAvailable(list)) {
    throw forbidden(list.course_code
      ? 'Discussion is switched off for this course list.'
      : 'This list has no discussion room. Rooms are only on public lists.');
  }
}

const MESSAGE_COLUMNS = `
  m.id, m.body, m.status, m.created_at, m.user_id = $2 AS mine,
  u.name AS author_name, u.role AS author_role, (m.user_id = l.owner_id) AS by_owner`;

// Newest page of the room (or the page before `before`), oldest first.
export async function listMessages(user, listId, { before, limit = 50 } = {}) {
  return withTx(async (client) => {
    const list = await loadList(client, listId, user);
    requireChat(list);
    const moderator = canModerate(list, user);
    const pageSize = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const params = [listId, user.id, moderator, pageSize + 1];
    let older = '';
    if (before != null && before !== '') {
      const b = Number(before);
      if (!Number.isInteger(b) || b <= 0) throw badRequest('"before" must be a message id.');
      params.push(b);
      older = `AND m.id < $${params.length}`;
    }
    const { rows } = await client.query(
      `SELECT ${MESSAGE_COLUMNS}
         FROM list_message m JOIN users u ON u.id = m.user_id JOIN reading_list l ON l.id = m.list_id
        WHERE m.list_id = $1 ${older}
          AND (m.status = 'visible' OR (m.status = 'pending' AND ($3 OR m.user_id = $2)))
        ORDER BY m.id DESC LIMIT $4`,
      params,
    );
    const page = rows.slice(0, pageSize).reverse();
    const pending = moderator
      ? (await client.query(`SELECT count(*) AS n FROM list_message WHERE list_id = $1 AND status = 'pending'`, [listId])).rows[0].n
      : 0;
    return {
      list_id: listId,
      chat_mode: list.chat_mode,
      can_moderate: moderator,
      pending_count: pending,
      has_older: rows.length > pageSize,
      items: page,
    };
  });
}

export async function postMessage(user, listId, input) {
  const body = cleanString(input.body, { max: config.chatMaxLength + 1 });
  if (!body) throw badRequest('Write a message first.', { body: 'Message is empty.' });
  if (body.length > config.chatMaxLength) {
    throw badRequest(`Messages can be at most ${config.chatMaxLength} characters.`, { body: `At most ${config.chatMaxLength} characters.` });
  }
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    requireChat(list);
    // Light flood control, serialised by the list row lock above.
    const recent = (await client.query(
      `SELECT count(*) AS n FROM list_message
        WHERE list_id = $1 AND user_id = $2 AND created_at > now() - make_interval(secs => $3)`,
      [listId, user.id, config.chatBurstSeconds],
    )).rows[0].n;
    if (recent >= config.chatBurst) {
      throw new AppError(429, 'slow_down', 'You are posting very quickly. Wait a few seconds and try again.');
    }
    const status = list.chat_mode === 'moderated' && list.owner_id !== user.id ? 'pending' : 'visible';
    const { rows } = await client.query(
      `INSERT INTO list_message (list_id, user_id, body, status) VALUES ($1, $2, $3, $4)
       RETURNING id, body, status, created_at`,
      [listId, user.id, body, status],
    );
    return { ...rows[0], mine: true, author_name: user.name, by_owner: list.owner_id === user.id };
  });
}

// action: 'approve' (pending -> visible) or 'remove' (-> removed).
export async function moderateMessage(user, listId, messageId, action) {
  if (!['approve', 'remove'].includes(action)) throw badRequest('Action must be approve or remove.', { action: 'approve or remove' });
  return withTx(async (client) => {
    const list = await loadList(client, listId, user, { lock: true });
    const message = (await client.query(
      'SELECT id, user_id, status FROM list_message WHERE id = $1 AND list_id = $2 FOR UPDATE',
      [messageId, listId],
    )).rows[0];
    const moderator = canModerate(list, user);
    // A message the caller cannot see is reported as missing.
    const visibleToCaller = message && message.status !== 'removed'
      && (message.status === 'visible' || moderator || message.user_id === user.id);
    if (!visibleToCaller) throw notFound('That message does not exist.');

    if (action === 'approve') {
      if (!moderator) throw forbidden('Only the list owner can approve messages.');
      if (message.status !== 'pending') throw conflict('not_pending', 'That message is already visible.');
      await client.query(`UPDATE list_message SET status = 'visible', moderated_by = $2, moderated_at = now() WHERE id = $1`, [messageId, user.id]);
      return { id: messageId, status: 'visible' };
    }
    if (!moderator && message.user_id !== user.id) throw forbidden('You can only remove your own messages.');
    await client.query(`UPDATE list_message SET status = 'removed', moderated_by = $2, moderated_at = now() WHERE id = $1`, [messageId, user.id]);
    return { id: messageId, status: 'removed' };
  });
}
