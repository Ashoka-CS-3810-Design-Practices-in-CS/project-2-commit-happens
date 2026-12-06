// Single-page client. It displays what the API returns and collects input;
// it never decides permissions or computes availability (those are server-side).
// All text goes through textContent, never innerHTML, so user-entered titles
// and names cannot inject markup.

const main = document.getElementById('main');
const nav = document.getElementById('nav');
const flashBox = document.getElementById('flash');
let me = null;

// ------------------------------------------------------------------ helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'value') el.value = value;
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message || 'Something went wrong. Please try again.');
    Object.assign(err, data.error || {}, { status: res.status });
    if (res.status === 401 && me) {
      me = null;
      location.hash = '#/login';
    }
    throw err;
  }
  return data;
}

function flash(message, kind = 'ok') {
  const el = h('div', { class: `flash ${kind}` }, message);
  flashBox.replaceChildren(el);
  if (kind === 'ok') setTimeout(() => el.remove(), 6000);
}

// Runs an action, reports failure in the flash area, then re-renders the page.
async function act(fn, success) {
  try {
    await fn();
    if (success) flash(success);
    await render();
  } catch (err) {
    flash(err.message, 'error');
  }
}

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const fmtDateTime = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const badge = (text, kind = 'neutral') => h('span', { class: `badge ${kind}` }, text);

function cover(url, title, large = false) {
  const cls = `cover${large ? ' large' : ''}`;
  if (url) return h('img', { class: cls, src: url, alt: `Cover of ${title}`, loading: 'lazy' });
  // Decorative placeholder; the title is right next to it.
  return h('div', { class: `${cls} placeholder`, 'aria-hidden': 'true' }, (title || '?').trim()[0].toUpperCase());
}

function availability(e) {
  if (e.total_copies === 0) return badge('No copies', 'neutral');
  if (e.available_copies > 0) return badge(`${e.available_copies} of ${e.total_copies} available`, 'ok');
  return badge(e.queue_length ? `All out · ${plural(e.queue_length, 'reader')} waiting` : 'All copies out', 'warn');
}

// A labelled form. fields: [{ name, label, type, value, options, required, hint, placeholder }]
// onSubmit receives a plain object; a thrown API error shows field-specific messages.
function form(fields, onSubmit, submitLabel, { inline = false } = {}) {
  const errors = {};
  const controls = fields.map((f) => {
    const id = `f-${f.name}-${Math.random().toString(36).slice(2, 8)}`;
    let input;
    if (f.type === 'select') {
      input = h('select', { id, name: f.name }, f.options.map(([value, label]) => h('option', { value, selected: String(value) === String(f.value ?? '') }, label)));
    } else if (f.type === 'textarea') {
      input = h('textarea', { id, name: f.name }, f.value ?? '');
    } else if (f.type === 'checkbox') {
      input = h('input', { id, name: f.name, type: 'checkbox', checked: Boolean(f.value) });
      return h('div', { class: 'field' }, h('label', { class: 'inline', for: id }, input, f.label));
    } else {
      input = h('input', {
        id, name: f.name, type: f.type || 'text', value: f.value ?? '', required: f.required,
        placeholder: f.placeholder, autocomplete: f.autocomplete, accept: f.accept, min: f.min, max: f.max,
      });
    }
    errors[f.name] = h('div', { class: 'field-error', id: `${id}-err` });
    input.setAttribute('aria-describedby', `${id}-err`);
    return h('div', { class: `field ${f.narrow ? 'narrow' : 'grow'}` },
      h('label', { for: id }, f.label), input, f.hint && h('div', { class: 'muted small' }, f.hint), errors[f.name]);
  });
  const button = h('button', { type: 'submit' }, submitLabel);
  const el = h('form', { class: inline ? 'row' : 'stack', novalidate: false }, controls, h('div', {}, button));
  el.addEventListener('submit', async (event) => {
    event.preventDefault();
    Object.values(errors).forEach((e) => { e.textContent = ''; });
    const values = {};
    for (const f of fields) {
      const input = el.elements[f.name];
      values[f.name] = f.type === 'checkbox' ? input.checked : f.type === 'file' ? input.files[0] : input.value;
    }
    button.disabled = true;
    try {
      await onSubmit(values, el);
    } catch (err) {
      for (const [name, message] of Object.entries(err.fields || {})) {
        if (errors[name]) errors[name].textContent = message;
      }
      flash(err.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  return el;
}

function table(headers, rows, emptyText) {
  if (!rows.length) return h('p', { class: 'empty' }, emptyText);
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c)))))));
}

const splitList = (text) => String(text || '').split(/[;\n]/).map((s) => s.trim()).filter(Boolean);

// ------------------------------------------------------------------- shell

function renderNav() {
  const link = (href, text) => h('a', { href, 'aria-current': location.hash.split('?')[0] === href || (href === '#/' && !location.hash) ? 'page' : null }, text);
  if (!me) {
    nav.replaceChildren(h('span', { class: 'spacer' }), link('#/login', 'Sign in'), link('#/register', 'Create account'));
    return;
  }
  nav.replaceChildren(...[
    link('#/', 'Catalogue'), link('#/lists', 'Reading lists'), link('#/for-you', 'For you'), link('#/community', 'Community'),
    me.role === 'librarian' && link('#/desk', 'Library desk'),
    me.role === 'admin' && link('#/admin', 'Accounts'),
    h('span', { class: 'spacer' }),
    link('#/notifications', 'Notifications'), link('#/profile', 'My profile'),
    h('span', { class: 'who' }, `${me.name} (${me.role})`),
    h('button', { class: 'link', onclick: async () => { await api('POST', '/auth/logout'); me = null; location.hash = '#/login'; render(); } }, 'Sign out'),
  ].filter(Boolean));
}

const routes = [
  [/^#\/login$/, viewLogin, true],
  [/^#\/register$/, viewRegister, true],
  [/^#?\/?$/, viewCatalogue],
  [/^#\/book\/(\d+)$/, viewBook],
  [/^#\/lists$/, viewLists],
  [/^#\/list\/(\d+)$/, viewList],
  [/^#\/profile$/, viewProfile],
  [/^#\/for-you$/, viewForYou],
  [/^#\/community$/, viewCommunity],
  [/^#\/notifications$/, viewNotifications],
  [/^#\/desk$/, viewDesk],
  [/^#\/admin$/, viewAdmin],
];

let renderToken = 0;
async function render() {
  const token = ++renderToken;
  const hash = location.hash || '#/';
  const match = routes.map(([re, view, open]) => ({ m: re.exec(hash), view, open })).find((r) => r.m);
  if (!me && !(match && match.open)) {
    location.hash = '#/login';
    return;
  }
  renderNav();
  let content;
  try {
    content = match ? await match.view(...match.m.slice(1)) : h('div', {}, h('h1', {}, 'Page not found'), h('a', { href: '#/' }, 'Back to the catalogue'));
  } catch (err) {
    content = h('div', {}, h('h1', {}, err.status === 404 ? 'Not found' : err.status === 403 ? 'Not available to your role' : 'Something went wrong'), h('p', {}, err.message), h('a', { href: '#/' }, 'Back to the catalogue'));
  }
  if (token !== renderToken) return; // a newer navigation won
  main.replaceChildren(content);
  document.title = `${main.querySelector('h1')?.textContent || 'Ashoka Library'} · Ashoka Library`;
}

window.addEventListener('hashchange', () => {
  flashBox.replaceChildren();
  render().then(() => main.focus());
});

// --------------------------------------------------------------------- auth

function viewLogin() {
  return h('div', { class: 'auth panel' },
    h('h1', {}, 'Sign in'),
    form([
      { name: 'email', label: 'Ashoka email', type: 'email', required: true, autocomplete: 'username' },
      { name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' },
    ], async (v) => {
      me = (await api('POST', '/auth/login', v)).user;
      flashBox.replaceChildren();
      location.hash = '#/';
      render();
    }, 'Sign in'),
    h('p', { class: 'small muted' }, 'New here? ', h('a', { href: '#/register' }, 'Create an account'), '.'));
}

function viewRegister() {
  return h('div', { class: 'auth panel' },
    h('h1', {}, 'Create account'),
    form([
      { name: 'name', label: 'Full name', required: true, autocomplete: 'name' },
      { name: 'email', label: 'Ashoka email', type: 'email', required: true, hint: 'Must end in @ashoka.edu.in', autocomplete: 'username' },
      { name: 'password', label: 'Password', type: 'password', required: true, hint: 'At least 8 characters', autocomplete: 'new-password' },
    ], async (v) => {
      me = (await api('POST', '/auth/register', v)).user;
      flash('Welcome. Your account was created as a student; an administrator assigns other roles.');
      location.hash = '#/';
      render();
    }, 'Create account'));
}

// ---------------------------------------------------------------- catalogue

const searchState = { q: '', author: '', subject: '', year_from: '', year_to: '', available: false };

async function viewCatalogue() {
  const subjects = (await api('GET', '/subjects')).items;
  const results = h('ul', { class: 'cards' });
  const status = h('p', { class: 'muted', role: 'status' });
  const more = h('button', { class: 'secondary', hidden: true }, 'Load more');
  let cursor = null;

  const card = (e) => h('li', { class: 'card' },
    cover(e.cover_url, e.title),
    h('div', { class: 'body' },
      h('h3', {}, h('a', { href: `#/book/${e.book_id}` }, e.title)),
      h('div', { class: 'small' }, e.authors.join(', ')),
      h('div', { class: 'small muted' }, [e.publisher, e.pub_year].filter(Boolean).join(', ')),
      h('div', {}, availability(e))));

  async function load(reset) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(searchState)) if (v) params.set(k, v);
    if (!reset && cursor) params.set('cursor', cursor);
    const page = await api('GET', `/catalogue?${params}`);
    if (reset) results.replaceChildren();
    results.append(...page.items.map(card));
    cursor = page.next_cursor;
    more.hidden = !cursor;
    status.textContent = results.children.length
      ? `Showing ${plural(results.children.length, 'edition')}${cursor ? ' so far' : ''}.`
      : 'No editions match. Try fewer filters or a different spelling.';
  }
  more.addEventListener('click', () => load(false).catch((err) => flash(err.message, 'error')));

  const search = form([
    { name: 'q', label: 'Title, author or ISBN', value: searchState.q, placeholder: 'e.g. algorithms' },
    { name: 'author', label: 'Author', value: searchState.author },
    { name: 'subject', label: 'Subject', type: 'select', value: searchState.subject, options: [['', 'Any subject'], ...subjects.map((s) => [s.name, s.name])] },
    { name: 'year_from', label: 'Year from', type: 'number', narrow: true, value: searchState.year_from, min: 1000, max: 2100 },
    { name: 'year_to', label: 'Year to', type: 'number', narrow: true, value: searchState.year_to, min: 1000, max: 2100 },
    { name: 'available', label: 'Available now', type: 'checkbox', value: searchState.available },
  ], async (v) => {
    Object.assign(searchState, v);
    flashBox.replaceChildren();
    await load(true);
  }, 'Search', { inline: true });

  await load(true);
  return h('div', {}, h('h1', {}, 'Catalogue'), h('div', { class: 'panel' }, search), status, results, h('p', {}, more));
}

async function viewBook(id) {
  const book = await api('GET', `/books/${id}`);
  const staff = me.role === 'librarian';
  const lists = (await api('GET', '/lists/editable')).items;

  const holdCell = (e) => {
    if (e.removed_at) return badge('Removed', 'neutral');
    if (e.my_hold?.status === 'READY') {
      return [badge('Ready for you', 'ok'), ` until ${fmtDateTime(e.my_hold.expires_at)} `,
        h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/holds/${e.my_hold.id}`), 'Hold cancelled.') }, 'Cancel')];
    }
    if (e.my_hold) {
      return [badge(`You are number ${e.my_hold.queue_position} in the queue`, 'warn'), ' ',
        h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/holds/${e.my_hold.id}`), 'Hold cancelled.') }, 'Cancel hold')];
    }
    if (e.total_copies > 0 && e.available_copies === 0) {
      return h('button', { onclick: () => act(async () => {
        const hold = await api('POST', `/editions/${e.id}/holds`);
        flash(`Hold placed. You are number ${hold.queue_position} in the queue.`);
      }) }, 'Place hold');
    }
    return e.available_copies > 0 ? h('span', { class: 'small muted' }, 'Borrow at the library desk') : '';
  };

  const editions = table(
    ['Edition', 'ISBN', 'Availability', 'Your hold', staff && 'Manage'].filter(Boolean),
    book.editions.map((e) => [
      [[e.publisher, e.pub_year].filter(Boolean).join(', ') || 'Unknown edition', e.record_status === 'NEEDS_REVIEW' && [' ', badge('Needs review', 'bad')]],
      e.isbn || '—',
      availability(e),
      holdCell(e),
      staff && !e.removed_at && h('button', { class: 'link', onclick: () => {
        if (confirm('Remove this edition from the catalogue?')) act(() => api('DELETE', `/editions/${e.id}`), 'Edition removed.');
      } }, 'Remove edition'),
    ].filter((c) => c !== false)),
    'This book has no editions in the catalogue.',
  );

  const addToList = lists.length
    ? form([{ name: 'list', label: 'Add to a reading list', type: 'select', options: lists.map((l) => [l.id, l.title]) }],
      (v) => act(() => api('POST', `/lists/${v.list}/entries`, { book_id: book.id }), 'Added to the list.'), 'Add', { inline: true })
    : h('p', { class: 'small muted' }, 'Create a reading list to start collecting books.');

  return h('div', {},
    h('div', { class: 'book-head panel' },
      cover(book.editions.find((e) => e.cover_url)?.cover_url, book.title, true),
      h('div', { class: 'body' },
        h('h1', {}, book.title),
        h('p', {}, book.authors.join(', ')),
        h('p', {}, book.subjects.map((s) => [badge(s), ' '])),
        book.description && h('p', { class: 'muted' }, book.description),
        h('div', { class: 'row center' },
          h('button', { class: 'secondary', onclick: () => act(() => api(book.on_wishlist ? 'DELETE' : 'PUT', `/wishlist/${book.id}`)) },
            book.on_wishlist ? 'Remove from wishlist' : 'Add to wishlist')),
        addToList)),
    h('h2', {}, 'Editions'),
    editions,
    staff && librarianBookTools(book));
}

function librarianBookTools(book) {
  const copies = book.editions.flatMap((e) => (e.copies || []).map((c) => [
    c.barcode,
    [e.publisher, e.pub_year].filter(Boolean).join(', '),
    badge(c.status.replace('_', ' '), c.status === 'AVAILABLE' ? 'ok' : 'warn'),
    c.borrower_email || c.reserved_for_email || '—',
    c.status === 'AVAILABLE' ? h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/copies/${c.id}`), 'Copy removed.') }, 'Remove') : '',
  ]));
  const live = book.editions.filter((e) => !e.removed_at);
  const editionOptions = live.map((e) => [e.id, [e.publisher, e.pub_year, e.isbn].filter(Boolean).join(', ') || `Edition ${e.id}`]);

  return h('div', {},
    h('h2', {}, 'Copies (librarian)'),
    table(['Barcode', 'Edition', 'Status', 'With / reserved for', ''], copies, 'No copies yet.'),
    live.length > 0 && h('div', { class: 'panel stack' },
      h('h3', {}, 'Add a copy'),
      form([
        { name: 'edition', label: 'Edition', type: 'select', options: editionOptions },
        { name: 'barcode', label: 'Barcode', hint: 'Leave empty to generate one' },
      ], (v) => act(async () => {
        const res = await api('POST', `/editions/${v.edition}/copies`, { barcode: v.barcode });
        flash(`Added copy ${res.barcode}${res.status === 'RESERVED' ? ', reserved for the first reader in the queue' : ''}.`);
      }), 'Add copy', { inline: true }),
      h('h3', {}, 'Upload a cover'),
      form([
        { name: 'edition', label: 'Edition', type: 'select', options: editionOptions },
        { name: 'file', label: 'Image', type: 'file', accept: 'image/jpeg,image/png', hint: 'JPEG or PNG, 2 MB or smaller' },
      ], async (v) => {
        if (!v.file) throw Object.assign(new Error('Choose an image first.'), { fields: { file: 'Choose a JPEG or PNG image.' } });
        // 1. ask the server for a short-lived signed upload URL
        const ticket = await api('POST', `/editions/${v.edition}/cover/upload-url`, { content_type: v.file.type, size: v.file.size })
          .catch((err) => { throw Object.assign(err, { fields: { file: err.fields?.cover } }); });
        // 2. send the bytes straight to object storage (S3 in production)
        const put = await fetch(ticket.upload.url, { method: ticket.upload.method, headers: ticket.upload.headers, body: v.file });
        if (!put.ok) throw new Error('The upload failed. The book keeps its placeholder cover; please try again.');
        // 3. ask the server to verify the upload and attach it to the edition
        await api('POST', `/editions/${v.edition}/cover/confirm`, { pending_key: ticket.pending_key });
        flash('Cover saved.');
        await render();
      }, 'Upload cover', { inline: true })),
    h('div', { class: 'panel stack' },
      h('h3', {}, 'Edit book details'),
      form([
        { name: 'title', label: 'Title', value: book.title, required: true },
        { name: 'authors', label: 'Authors', value: book.authors.join('; '), hint: 'Separate with semicolons' },
        { name: 'subjects', label: 'Subjects', value: book.subjects.join('; '), hint: 'Separate with semicolons' },
        { name: 'description', label: 'Description', type: 'textarea', value: book.description },
      ], (v) => act(() => api('PATCH', `/books/${book.id}`, { ...v, authors: splitList(v.authors), subjects: splitList(v.subjects) }), 'Book updated.'), 'Save changes'),
      h('h3', {}, 'Add another edition'),
      form(editionFields(), (v) => act(() => api('POST', `/books/${book.id}/editions`, v), 'Edition added.'), 'Add edition', { inline: true })));
}

const editionFields = () => [
  { name: 'isbn', label: 'ISBN', hint: '10 or 13 digits' },
  { name: 'publisher', label: 'Publisher' },
  { name: 'pub_year', label: 'Year', type: 'number', narrow: true, min: 1000, max: 2100 },
  { name: 'copies', label: 'Copies', type: 'number', narrow: true, value: 1, min: 0, max: 50 },
];

// ------------------------------------------------------------ reading lists

let listScope = 'public';

async function viewLists() {
  const scopes = [['public', 'Public lists'], ['mine', 'My lists'], ['shared', 'Shared with me'], ['bookmarked', 'Bookmarked']];
  const { items } = await api('GET', `/lists?scope=${listScope}&limit=50`);
  const visibilityBadge = (v) => badge(v, v === 'public' ? 'ok' : v === 'shared' ? 'warn' : 'neutral');

  return h('div', {},
    h('h1', {}, 'Reading lists'),
    h('div', { class: 'tabs', role: 'group', 'aria-label': 'Which lists to show' },
      scopes.map(([key, label]) => h('button', { 'aria-pressed': String(listScope === key), onclick: () => { listScope = key; render(); } }, label))),
    items.length
      ? h('ul', { class: 'cards' }, items.map((l) => h('li', { class: 'card' }, h('div', { class: 'body' },
        h('h3', {}, h('a', { href: `#/list/${l.id}` }, l.title)),
        h('div', { class: 'small muted' }, `by ${l.owner_name} · ${plural(l.book_count, 'book')} · updated ${fmtDate(l.updated_at)}`),
        l.description && h('div', { class: 'small' }, l.description),
        h('div', {}, visibilityBadge(l.visibility), ' ', l.course_code && badge(l.course_code), ' ', l.bookmarked && badge('Bookmarked'))))))
      : h('p', { class: 'empty' }, 'No lists here yet.'),
    h('h2', {}, 'Create a reading list'),
    h('div', { class: 'panel' }, form([
      { name: 'title', label: 'Title', required: true },
      { name: 'description', label: 'Description', type: 'textarea' },
      { name: 'visibility', label: 'Who can see it', type: 'select', options: [['private', 'Private: only me'], ['shared', 'Shared: me and people I invite'], ['public', 'Public: everyone signed in']] },
      me.role === 'professor' && { name: 'course_code', label: 'Course code', hint: 'Optional, e.g. CS-1203' },
    ].filter(Boolean), async (v) => {
      const created = await api('POST', '/lists', v);
      location.hash = `#/list/${created.id}`;
    }, 'Create list')));
}

async function viewList(id) {
  const list = await api('GET', `/lists/${id}`);
  const owner = list.access === 'owner';

  const move = (index, delta) => {
    const order = list.entries.map((e) => e.book_id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    return act(() => api('PUT', `/lists/${id}/entries/order`, { book_ids: order }));
  };
  const entryAvailability = (e) => {
    if (e.removed || e.editions === 0) return badge('No longer in the catalogue', 'neutral');
    const text = `${e.editions_available} of ${plural(e.editions, 'edition')} available`;
    return [badge(text, e.editions_available ? 'ok' : 'warn'), e.queue_length > 0 && ` ${plural(e.queue_length, 'reader')} waiting`];
  };

  return h('div', {},
    h('h1', {}, list.title),
    h('p', { class: 'muted' }, `by ${list.owner_name} · ${list.visibility}${list.course_code ? ` · ${list.course_code}` : ''} · you are ${list.access === 'reader' ? 'a reader' : `the ${list.access}`}`),
    list.description && h('p', {}, list.description),
    h('p', {}, h('button', { class: 'secondary', onclick: () => act(() => api(list.bookmarked ? 'DELETE' : 'PUT', `/lists/${id}/bookmark`)) },
      list.bookmarked ? 'Remove bookmark' : 'Bookmark this list')),
    list.entries.length
      ? h('ol', { class: 'entry-list' }, list.entries.map((e, i) => h('li', {},
        cover(e.cover_url, e.title),
        h('div', { class: 'body' },
          h('h3', {}, e.removed ? e.title : h('a', { href: `#/book/${e.book_id}` }, e.title)),
          h('div', { class: 'small' }, e.authors.join(', ')),
          h('div', {}, entryAvailability(e)),
          e.note && h('div', { class: 'small muted' }, e.note)),
        list.can_edit && h('div', { class: 'row center' },
          h('button', { class: 'secondary', disabled: i === 0, 'aria-label': `Move ${e.title} up`, onclick: () => move(i, -1) }, '↑'),
          h('button', { class: 'secondary', disabled: i === list.entries.length - 1, 'aria-label': `Move ${e.title} down`, onclick: () => move(i, 1) }, '↓'),
          h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/lists/${id}/entries/${e.book_id}`)) }, 'Remove')))))
      : h('p', { class: 'empty' }, 'This list has no books yet. Open a book in the catalogue and use “Add to a reading list”.'),

    list.can_edit && h('div', {}, h('h2', {}, 'Edit list'), h('div', { class: 'panel' }, form([
      { name: 'title', label: 'Title', value: list.title, required: true },
      { name: 'description', label: 'Description', type: 'textarea', value: list.description },
      owner && { name: 'visibility', label: 'Who can see it', type: 'select', value: list.visibility, options: [['private', 'Private: only me'], ['shared', 'Shared: me and people I invite'], ['public', 'Public: everyone signed in']] },
      owner && me.role === 'professor' && { name: 'course_code', label: 'Course code', value: list.course_code || '' },
    ].filter(Boolean), (v) => act(() => api('PATCH', `/lists/${id}`, v), 'List updated.'), 'Save'))),

    list.access !== 'reader' && h('div', {},
      h('h2', {}, 'Contributors'),
      table(['Name', 'Email', 'Role', ''], list.contributors.map((c) => [
        c.name, c.email, c.role,
        (owner || c.user_id === me.id) && h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/lists/${id}/contributors/${c.user_id}`)) }, c.user_id === me.id ? 'Leave' : 'Remove'),
      ]), 'Nobody else has been invited.'),
      owner && h('div', { class: 'panel' }, form([
        { name: 'emails', label: 'Invite by email', hint: 'Several addresses can be separated with commas' },
        { name: 'role', label: 'As', type: 'select', options: [['viewer', 'Viewer: can read'], ['editor', 'Editor: can add, remove and reorder']] },
      ], (v) => act(() => api('POST', `/lists/${id}/contributors`, {
        invites: v.emails.split(/[,\s]+/).filter(Boolean).map((email) => ({ email, role: v.role })),
      }).catch((err) => { throw Object.assign(err, { fields: { emails: err.fields?.invites } }); }), 'Contributors updated.'), 'Invite', { inline: true })),
      owner && list.visibility === 'private' && list.contributors.length > 0
        && h('p', { class: 'small muted' }, 'This list is private, so contributors cannot see it until you change it to “Shared”.')),

    owner && h('p', {}, h('button', { class: 'secondary', onclick: async () => {
      if (!confirm('Delete this reading list? This cannot be undone.')) return;
      try { await api('DELETE', `/lists/${id}`); location.hash = '#/lists'; } catch (err) { flash(err.message, 'error'); }
    } }, 'Delete list')));
}

// ------------------------------------------------- profile and discovery

async function viewProfile() {
  const [p, subjects] = await Promise.all([api('GET', '/profile'), api('GET', '/subjects')]);
  const mine = new Set(p.interests.map((s) => s.id));
  const bookLink = (row) => h('a', { href: `#/book/${row.book_id}` }, row.title);

  return h('div', {},
    h('h1', {}, 'My profile'),
    h('p', { class: 'muted' }, `${p.user.name} · ${p.user.email} · ${p.user.role}. Only you and the librarians can see your borrowing history.`),

    h('h2', {}, 'On loan'),
    table(['Book', 'Due', 'Status', ''], p.active_loans.map((l) => [
      bookLink(l), fmtDate(l.due_at),
      l.overdue ? badge(`Overdue by ${plural(l.days_overdue, 'day')}`, 'bad') : badge('On loan', 'ok'),
      l.renewed_count === 0 && h('button', { class: 'link', onclick: () => act(() => api('POST', `/loans/${l.id}/renew`), 'Loan renewed.') }, 'Renew'),
    ]), 'You have nothing on loan.'),

    h('h2', {}, 'Holds'),
    table(['Book', 'Status', ''], p.holds.map((x) => [
      bookLink(x),
      x.status === 'READY'
        ? [badge('Ready for pickup', 'ok'), ` collect by ${fmtDateTime(x.expires_at)}`]
        : badge(`Number ${x.queue_position} of ${x.queue_length} in the queue`, 'warn'),
      h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/holds/${x.id}`), 'Hold cancelled.') }, 'Cancel'),
    ]), 'You have no active holds.'),

    h('h2', {}, 'Wishlist'),
    table(['Book', 'Authors', ''], p.wishlist.map((w) => [
      bookLink(w), w.authors.join(', '),
      h('button', { class: 'link', onclick: () => act(() => api('DELETE', `/wishlist/${w.book_id}`)) }, 'Remove'),
    ]), 'Your wishlist is empty.'),

    h('h2', {}, 'Reading lists'),
    table(['List', 'Visibility', 'You are'], p.lists.map((l) => [h('a', { href: `#/list/${l.id}` }, l.title), l.visibility, l.relation]), 'You have no lists yet.'),

    h('h2', {}, 'Interests'),
    h('div', { class: 'panel' }, (() => {
      const boxes = subjects.items.map((s) => h('label', { class: 'inline' }, h('input', { type: 'checkbox', value: s.id, checked: mine.has(s.id) }), s.name));
      return h('div', { class: 'stack' },
        h('p', { class: 'small muted' }, 'Used only to tune your recommendations.'),
        h('div', { class: 'row center' }, boxes),
        h('button', { onclick: () => act(() => api('PUT', '/profile/interests', {
          subject_ids: boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.value)),
        }), 'Interests saved.') }, 'Save interests'));
    })()),

    h('h2', {}, 'Borrowing history'),
    table(['Book', 'Borrowed', 'Returned'], p.history.map((l) => [bookLink(l), fmtDate(l.borrowed_at), fmtDate(l.returned_at)]), 'No past loans.'));
}

async function viewForYou() {
  const rec = await api('GET', '/recommendations');
  return h('div', {},
    h('h1', {}, 'Recommended for you'),
    h('p', { class: 'muted' }, rec.basis === 'popular'
      ? 'You have not borrowed or saved much yet, so these are the books the community borrows most.'
      : 'Based on your loans, wishlist and interests, and on public reading lists that share books with you.'),
    rec.items.length
      ? h('ul', { class: 'cards' }, rec.items.map((r) => h('li', { class: 'card' },
        cover(r.cover_url, r.title),
        h('div', { class: 'body' },
          h('h3', {}, h('a', { href: `#/book/${r.book_id}` }, r.title)),
          h('div', { class: 'small' }, r.authors.join(', ')),
          h('div', { class: 'small muted' }, r.reason)))))
      : h('p', { class: 'empty' }, 'Nothing to recommend yet.'));
}

async function viewCommunity() {
  const a = await api('GET', '/analytics');
  const bookCell = (r) => h('a', { href: `#/book/${r.book_id}` }, r.title);
  return h('div', {},
    h('h1', {}, 'Community reading'),
    h('p', { class: 'muted' }, 'Totals across the whole community. No individual reader is ever shown.'),
    h('h2', {}, 'Most borrowed'),
    h('p', { class: 'small muted' }, a.notes.popular),
    table(['Book', 'Borrowers'], a.popular.map((r) => [bookCell(r), String(r.borrowers)]), 'No loans in the last 90 days.'),
    h('h2', {}, 'Most often on reading lists'),
    h('p', { class: 'small muted' }, a.notes.frequently_curated),
    table(['Book', 'Public lists'], a.frequently_curated.map((r) => [bookCell(r), String(r.lists)]), 'No public lists yet.'),
    h('h2', {}, 'Borrowing trends'),
    h('p', { class: 'small muted' }, a.notes.trends),
    table(['Month', 'Subject', 'Borrowers'], a.trends.map((t) => [t.month, t.subject, String(t.borrowers)]), 'Not enough borrowing yet to show trends.'));
}

async function viewNotifications() {
  const n = await api('GET', '/notifications?limit=50');
  if (n.unread) api('POST', '/notifications/read').catch(() => {});
  return h('div', {},
    h('h1', {}, 'Notifications'),
    n.items.length
      ? h('ul', { class: 'entry-list' }, n.items.map((x) => h('li', {}, h('div', { class: 'body' },
        h('h3', {}, x.title, ' ', !x.read_at && badge('New', 'ok')),
        h('div', {}, x.body),
        h('div', { class: 'small muted' }, fmtDateTime(x.created_at))))))
      : h('p', { class: 'empty' }, 'No notifications.'));
}

// ------------------------------------------------------------ librarian desk

async function viewDesk() {
  const [overdue, open, review] = await Promise.all([api('GET', '/loans/overdue?limit=50'), api('GET', '/loans/open?limit=50'), api('GET', '/catalogue/review')]);
  const duplicateBox = h('div', {});

  const addBook = form([
    { name: 'title', label: 'Title', required: true },
    { name: 'authors', label: 'Authors', hint: 'Separate with semicolons' },
    { name: 'subjects', label: 'Subjects', hint: 'Separate with semicolons' },
    ...editionFields(),
    { name: 'force_new', label: 'Create as a new book even if it looks like a duplicate', type: 'checkbox' },
  ], async (v) => {
    duplicateBox.replaceChildren();
    try {
      const created = await api('POST', '/books', { ...v, authors: splitList(v.authors), subjects: splitList(v.subjects) });
      flash('Book added to the catalogue.');
      location.hash = `#/book/${created.book_id}`;
    } catch (err) {
      // Show the existing records side by side so the librarian can choose.
      if (err.code === 'probable_duplicate') {
        duplicateBox.replaceChildren(h('div', { class: 'panel' },
          h('h3', {}, 'Possible duplicates'),
          h('ul', {}, err.candidates.map((c) => h('li', {}, h('a', { href: `#/book/${c.book_id}` }, c.title), ` (similarity ${c.similarity})`))),
          h('p', { class: 'small' }, 'Open the existing book to add a copy or an edition, or tick the box above to create a new book anyway.')));
      } else if (err.code === 'duplicate_isbn') {
        duplicateBox.replaceChildren(h('div', { class: 'panel' }, h('a', { href: `#/book/${err.existing.book_id}` }, `Open “${err.existing.title}” to add a copy`)));
      }
      throw err;
    }
  }, 'Add book');

  const loanRows = (items) => items.map((l) => [
    h('a', { href: `#/book/${l.book_id}` }, l.title), l.barcode, `${l.borrower_name} (${l.borrower_email})`, fmtDate(l.due_at),
    l.overdue ? badge(`${plural(l.days_overdue, 'day')} overdue`, 'bad') : badge('On loan', 'ok'),
  ]);

  return h('div', {},
    h('h1', {}, 'Library desk'),
    h('div', { class: 'panel stack' },
      h('h2', {}, 'Check out'),
      form([
        { name: 'borrower_email', label: 'Borrower email', type: 'email', required: true },
        { name: 'barcode', label: 'Copy barcode', required: true, placeholder: 'ASH-00001-01' },
      ], (v) => act(async () => {
        const out = await api('POST', '/loans/checkout', v);
        flash(`Issued “${out.title}” (${out.barcode}) to ${out.borrower.name}. Due ${fmtDate(out.loan.due_at)}.`);
      }), 'Confirm checkout', { inline: true }),
      h('h2', {}, 'Return'),
      form([{ name: 'barcode', label: 'Copy barcode', required: true }], (v) => act(async () => {
        const back = await api('POST', '/loans/return', v);
        flash(back.reserved_for
          ? `Returned “${back.title}”. Keep it at the desk: reserved for ${back.reserved_for.name} until ${fmtDateTime(back.reserved_for.expires_at)}.`
          : `Returned “${back.title}”. It is available again.`);
      }), 'Confirm return', { inline: true })),

    h('h2', {}, `Overdue (${overdue.items.length})`),
    table(['Book', 'Barcode', 'Borrower', 'Due', 'Status'], loanRows(overdue.items), 'Nothing is overdue.'),
    h('h2', {}, `All open loans (${open.items.length})`),
    table(['Book', 'Barcode', 'Borrower', 'Due', 'Status'], loanRows(open.items), 'No open loans.'),

    h('h2', {}, 'Add a book'),
    h('div', { class: 'panel' }, addBook, duplicateBox),
    h('h2', {}, 'Import from Open Library'),
    h('div', { class: 'panel' }, form([
      { name: 'isbn', label: 'ISBN', required: true },
      { name: 'copies', label: 'Copies', type: 'number', narrow: true, value: 1, min: 0, max: 50 },
    ], async (v) => {
      const res = await api('POST', '/catalogue/import', v);
      flash(`Imported “${res.title}”.${res.record_status === 'NEEDS_REVIEW' ? ' It is missing details and is hidden from search until completed.' : ''}${res.cover === 'saved' ? '' : ' No cover was saved; it shows a placeholder.'}`);
      location.hash = `#/book/${res.book_id}`;
    }, 'Import', { inline: true })),

    h('h2', {}, `Records needing review (${review.items.length})`),
    table(['Title', 'Authors', 'Publisher', 'Year'], review.items.map((e) => [
      h('a', { href: `#/book/${e.book_id}` }, e.title), e.authors.join(', ') || '—', e.publisher || '—', e.pub_year || '—',
    ]), 'No incomplete records.'));
}

// -------------------------------------------------------------------- admin

async function viewAdmin() {
  const { items } = await api('GET', '/admin/users?limit=100');
  const roles = ['student', 'professor', 'researcher', 'staff', 'librarian', 'admin'];
  return h('div', {},
    h('h1', {}, 'Accounts'),
    table(['Name', 'Email', 'Role', 'Status', ''], items.map((u) => [
      u.name, u.email,
      h('select', { 'aria-label': `Role for ${u.name}`, onchange: (e) => act(() => api('PATCH', `/admin/users/${u.id}`, { role: e.target.value }), `${u.name} is now ${e.target.value}.`) },
        roles.map((r) => h('option', { value: r, selected: r === u.role }, r))),
      u.is_active ? badge('Active', 'ok') : badge('Deactivated', 'bad'),
      h('button', { class: 'link', onclick: () => act(() => api('PATCH', `/admin/users/${u.id}`, { is_active: !u.is_active })) }, u.is_active ? 'Deactivate' : 'Reactivate'),
    ]), 'No accounts.'),
    h('h2', {}, 'Create an account'),
    h('div', { class: 'panel' }, form([
      { name: 'name', label: 'Full name', required: true },
      { name: 'email', label: 'Ashoka email', type: 'email', required: true },
      { name: 'role', label: 'Role', type: 'select', value: 'librarian', options: roles.map((r) => [r, r]) },
      { name: 'password', label: 'Initial password', type: 'password', required: true, hint: 'At least 8 characters', autocomplete: 'new-password' },
    ], (v) => act(() => api('POST', '/admin/users', v), 'Account created.'), 'Create account')));
}

// --------------------------------------------------------------------- boot

me = (await api('GET', '/auth/me').catch(() => ({ user: null }))).user;
render();
