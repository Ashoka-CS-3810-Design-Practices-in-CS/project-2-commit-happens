// Ashoka CatalogIQ: single-page client.
//
// It displays what the API returns and collects input; it never decides
// permissions or computes availability (those are server-side). All text goes
// through textContent, never innerHTML, so user-entered titles, reviews and
// chat messages cannot inject markup.

const main = document.getElementById('main');
const nav = document.getElementById('nav');
const navToggle = document.querySelector('.nav-toggle');
const flashBox = document.getElementById('flash');
const APP = 'Ashoka CatalogIQ';
let me = null;
let unread = 0;
let cleanups = []; // run when the page changes (timers, listeners)

// ------------------------------------------------------------------ helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'value') el.value = value;
    else if (key === 'style') for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

const ICONS = {
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm10 17-4.3-4.3',
  book: 'M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 21V5M8 7h7',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-8 9a8 8 0 0 1 16 0',
  bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 21a2 2 0 0 0 4 0',
  desk: 'M3 7h18v4H3zM5 11v9M19 11v9M9 15h6',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L3 21l1.9-6.4A8 8 0 1 1 21 12z',
  check: 'M5 12l5 5L20 7',
  clock: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  info: 'M12 8h.01M11 12h1v5h1M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  heart: 'M12 21s-8-5-8-11a4.5 4.5 0 0 1 8-3 4.5 4.5 0 0 1 8 3c0 6-8 11-8 11z',
  plus: 'M12 5v14M5 12h14',
  out: 'M15 4h4v16h-4M10 17l5-5-5-5M15 12H3',
  sparkle: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6',
};
function icon(name, cls = 'icon') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name] || ICONS.info);
  svg.append(path);
  return svg;
}

async function api(method, path, body, { signal } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      signal,
      headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw Object.assign(new Error('Could not reach the library server. Check your connection and try again.'), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message || 'Something went wrong. Nothing was saved; please try again.');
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
  const el = h('div', { class: `flash ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    icon(kind === 'error' ? 'alert' : 'check'),
    h('div', {}, message),
    h('button', { class: 'close', type: 'button', 'aria-label': 'Dismiss', onclick: () => el.remove() }, '×'));
  flashBox.append(el);
  while (flashBox.children.length > 3) flashBox.firstChild.remove();
  setTimeout(() => el.remove(), kind === 'error' ? 10000 : 5000);
}

// Runs an action, reports failure, then re-renders the page.
async function act(fn, success, { rerender = true } = {}) {
  try {
    await fn();
    if (success) flash(success);
    if (rerender) await render({ keepScroll: true });
  } catch (err) {
    flash(err.message, 'error');
  }
}

// A button that shows a spinner while its async action runs.
function actionButton(label, fn, attrs = {}) {
  const btn = h('button', { type: 'button', ...attrs }, label);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try { await fn(btn); } finally {
      if (btn.isConnected) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
    }
  });
  return btn;
}

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const fmtDateTime = (v) => (v ? new Date(v).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
function fmtAgo(v) {
  const s = Math.round((Date.now() - new Date(v)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return fmtDate(v);
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const badge = (text, kind = '', extra = '') => h('span', { class: `badge ${kind} ${extra}`.trim() }, text);
const initials = (name) => String(name || '?').split(/\s+/).filter((w) => /^[\p{L}]/u.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
const hue = (text) => [...String(text)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);

function cover(url, title, { size = '', shelf = '' } = {}) {
  const cls = `cover ${size}`.trim();
  if (url) return h('img', { class: cls, src: url, alt: `Cover of ${title}`, loading: 'lazy', width: 68, height: 98 });
  // Decorative placeholder (the title is printed next to it): a "spine" with initials and shelf mark.
  return h('div', { class: `${cls} placeholder`, 'aria-hidden': 'true', style: { '--hue': String(hue(title)) } },
    h('span', { class: 'initials' }, initials(String(title).replace(/^(the|a|an)\s+/i, ''))),
    h('span', { class: 'shelf' }, shelf || ''));
}

function stars(value) {
  const full = Math.round(Number(value) || 0);
  return h('span', { class: 'stars', role: 'img', 'aria-label': `${Number(value).toFixed(1)} out of 5 stars` },
    [1, 2, 3, 4, 5].map((i) => h('span', { class: i <= full ? '' : 'off', 'aria-hidden': 'true' }, '★')));
}

function availability(e) {
  if (e.total_copies === 0) return badge('No copies', '');
  if (e.available_copies > 0) return badge(`${e.available_copies} of ${e.total_copies} available`, 'ok');
  return badge(e.queue_length ? `All out · ${e.queue_length} waiting` : 'All copies out', 'warn');
}

function emptyState(title, text, action) {
  return h('div', { class: 'empty' }, h('strong', {}, title), text && h('div', {}, text), action && h('div', { style: { 'margin-top': '10px' } }, action));
}

// A labelled form. fields: [{ name, label, type, value, options, required, hint, placeholder }]
// onSubmit receives a plain object; a thrown API error shows field-specific messages.
function form(fields, onSubmit, submitLabel, { inline = false, submitClass = '', extra = null } = {}) {
  const errors = {};
  const controls = fields.filter(Boolean).map((f) => {
    const id = `f-${f.name}-${Math.random().toString(36).slice(2, 8)}`;
    let input;
    if (f.type === 'select') {
      input = h('select', { id, name: f.name }, f.options.map(([value, label]) => h('option', { value, selected: String(value) === String(f.value ?? '') }, label)));
    } else if (f.type === 'textarea') {
      input = h('textarea', { id, name: f.name, placeholder: f.placeholder, maxlength: f.maxlength }, f.value ?? '');
    } else if (f.type === 'checkbox') {
      input = h('input', { id, name: f.name, type: 'checkbox', checked: Boolean(f.value) });
      errors[f.name] = h('div', { class: 'field-error' });
      return h('div', { class: 'field' }, h('label', { class: 'inline', for: id }, input, f.label), errors[f.name]);
    } else {
      input = h('input', {
        id, name: f.name, type: f.type || 'text', value: f.value ?? '', required: f.required,
        placeholder: f.placeholder, autocomplete: f.autocomplete, accept: f.accept, min: f.min, max: f.max, list: f.list,
      });
    }
    errors[f.name] = h('div', { class: 'field-error', id: `${id}-err` });
    input.setAttribute('aria-describedby', `${id}-err`);
    return h('div', { class: `field ${f.narrow ? 'narrow' : 'grow'}` },
      h('label', { for: id }, f.label, f.required ? h('span', { class: 'muted', 'aria-hidden': 'true' }, ' *') : null),
      input, f.hint && h('div', { class: 'hint' }, f.hint), errors[f.name]);
  });
  const button = h('button', { type: 'submit', class: submitClass }, submitLabel);
  const el = h('form', { class: inline ? 'row' : 'stack', novalidate: true }, controls, extra, h('div', {}, button));
  el.addEventListener('submit', async (event) => {
    event.preventDefault();
    Object.values(errors).forEach((e) => { e.textContent = ''; });
    const values = {};
    for (const f of fields.filter(Boolean)) {
      const input = el.elements[f.name];
      values[f.name] = f.type === 'checkbox' ? input.checked : f.type === 'file' ? input.files[0] : input.value;
    }
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await onSubmit(values, el);
    } catch (err) {
      let shown = false;
      for (const [name, message] of Object.entries(err.fields || {})) {
        if (errors[name] && message) { errors[name].textContent = message; shown = true; }
      }
      if (!shown || !err.fields) flash(err.message, 'error');
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  });
  return el;
}

function table(headers, rows, empty) {
  if (!rows.length) return typeof empty === 'string' ? emptyState(empty) : empty;
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c)))))));
}

// Accessible tabs; the chosen tab is remembered per page key.
const tabMemory = {};
function tabs(key, items) {
  let current = tabMemory[key] && items.some((t) => t.key === tabMemory[key]) ? tabMemory[key] : items[0].key;
  const panel = h('div', { role: 'tabpanel' });
  const buttons = items.map((t) => h('button', {
    type: 'button', role: 'tab', id: `tab-${key}-${t.key}`, 'aria-selected': String(t.key === current),
    onclick: () => select(t.key),
    onkeydown: (e) => {
      const i = items.findIndex((x) => x.key === current);
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const next = items[(i + (e.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length];
        select(next.key);
        document.getElementById(`tab-${key}-${next.key}`)?.focus();
      }
    },
  }, t.label, t.count != null ? h('span', { class: 'count' }, String(t.count)) : null));
  function select(k) {
    current = k;
    tabMemory[key] = k;
    buttons.forEach((b, i) => b.setAttribute('aria-selected', String(items[i].key === k)));
    panel.setAttribute('aria-labelledby', `tab-${key}-${k}`);
    const content = items.find((t) => t.key === k).render();
    panel.replaceChildren(content);
  }
  select(current);
  return h('div', {}, h('div', { class: 'tabs', role: 'tablist' }, buttons), panel);
}

const splitList = (text) => String(text || '').split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
const bookLink = (row) => h('a', { href: `#/book/${row.book_id}` }, row.title);

// ------------------------------------------------------------------- shell

function renderNav() {
  const path = location.hash.split('?')[0] || '#/';
  const link = (href, text, iconName, extra) => h('a', {
    class: 'nav-link', href,
    'aria-current': path === href || (href === '#/' && (path === '#/' || path.startsWith('#/book'))) || (href === '#/lists' && path.startsWith('#/list')) ? 'page' : null,
  }, icon(iconName), text, extra);
  if (!me) {
    nav.replaceChildren(h('span', { class: 'spacer' }), link('#/login', 'Sign in', 'user'), link('#/register', 'Create account', 'plus'));
    return;
  }
  nav.replaceChildren(...[
    link('#/', 'Search', 'search'),
    link('#/lists', 'Lists', 'list'),
    link('#/for-you', 'Recommended', 'sparkle'),
    link('#/dashboard', 'Dashboard', 'chart'),
    me.role === 'librarian' && link('#/desk', 'Librarian', 'desk'),
    me.role === 'admin' && link('#/admin', 'Accounts', 'shield'),
    h('span', { class: 'spacer' }),
    link('#/notifications', h('span', { class: 'collapse-label' }, 'Notifications'), 'bell', unread ? h('span', { class: 'count', 'aria-label': `${unread} unread` }, String(unread)) : null),
    link('#/profile', 'Profile', 'user'),
    h('span', { class: 'who', title: `${me.name} (${me.role})` }, h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(me.name)), h('span', { class: 'small' }, me.role)),
    h('button', { class: 'nav-button', type: 'button', title: 'Sign out', onclick: async () => { await api('POST', '/auth/logout').catch(() => {}); me = null; location.hash = '#/login'; render(); } }, icon('out'), h('span', { class: 'collapse-label' }, 'Sign out')),
  ].filter(Boolean));
}

navToggle.addEventListener('click', () => {
  const open = nav.classList.toggle('open');
  navToggle.setAttribute('aria-expanded', String(open));
});

async function refreshUnread() {
  if (!me) return;
  try {
    const n = await api('GET', '/notifications?limit=1');
    if (n.unread !== unread) { unread = n.unread; renderNav(); }
  } catch { /* ignore */ }
}
setInterval(refreshUnread, 60_000);

const routes = [
  [/^#\/login$/, viewLogin, true],
  [/^#\/register$/, viewRegister, true],
  [/^#?\/?$/, viewSearch],
  [/^#\/book\/(\d+)$/, viewBook],
  [/^#\/lists$/, viewLists],
  [/^#\/list\/(\d+)$/, viewList],
  [/^#\/profile$/, viewProfile],
  [/^#\/for-you$/, viewForYou],
  [/^#\/(?:dashboard|community)$/, viewDashboard],
  [/^#\/notifications$/, viewNotifications],
  [/^#\/desk$/, viewDesk],
  [/^#\/admin$/, viewAdmin],
];

function skeletonCards(n = 6) {
  return h('ul', { class: 'cards', 'aria-hidden': 'true' }, Array.from({ length: n }, () => h('li', { class: 'card skeleton' },
    h('div', { class: 'cover' }), h('div', { class: 'body' }, h('div', { class: 'bar', style: { width: '80%' } }), h('div', { class: 'bar', style: { width: '55%' } }), h('div', { class: 'bar', style: { width: '35%' } })))));
}

let renderToken = 0;
async function render({ keepScroll = false } = {}) {
  const token = ++renderToken;
  const hash = location.hash || '#/';
  const match = routes.map(([re, view, open]) => ({ m: re.exec(hash), view, open })).find((r) => r.m);
  if (!me && !(match && match.open)) {
    location.hash = '#/login';
    return;
  }
  cleanups.forEach((fn) => fn());
  cleanups = [];
  renderNav();
  nav.classList.remove('open');
  navToggle.setAttribute('aria-expanded', 'false');
  const scroll = window.scrollY;
  if (!keepScroll && !main.childElementCount) main.replaceChildren(skeletonCards());

  let content;
  try {
    content = match ? await match.view(...match.m.slice(1)) : h('div', {}, h('h1', {}, 'Page not found'), h('a', { href: '#/' }, 'Back to search'));
  } catch (err) {
    const title = err.status === 404 ? 'Not found' : err.status === 403 ? 'Not available to your role' : 'Something went wrong';
    content = h('div', { class: 'panel' }, h('h1', {}, title), h('p', {}, err.message),
      h('div', { class: 'row' }, h('a', { class: 'button secondary', href: '#/' }, 'Back to search'),
        err.status ? null : h('button', { type: 'button', onclick: () => render() }, 'Retry')));
  }
  if (token !== renderToken) return; // a newer navigation won
  main.replaceChildren(content);
  document.title = `${main.querySelector('h1')?.textContent || APP} · ${APP}`;
  if (keepScroll) window.scrollTo(0, scroll);
}

window.addEventListener('hashchange', () => {
  render().then(() => { window.scrollTo(0, 0); main.focus({ preventScroll: true }); });
  refreshUnread();
});

// --------------------------------------------------------------------- auth

function authCard(title, subtitle, body, footer) {
  return h('div', { class: 'auth panel' },
    h('div', { class: 'row center', style: { 'margin-bottom': '12px' } }, document.querySelector('.brand-mark').cloneNode(true),
      h('div', {}, h('div', { class: 'small muted' }, APP), h('h1', { style: { margin: '0' } }, title))),
    h('p', { class: 'muted' }, subtitle), body, footer);
}

function viewLogin() {
  const f = form([
    { name: 'email', label: 'Ashoka email', type: 'email', required: true, autocomplete: 'username', placeholder: 'you@ashoka.edu.in' },
    { name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' },
  ], async (v) => {
    me = (await api('POST', '/auth/login', v)).user;
    flashBox.replaceChildren();
    location.hash = '#/';
    refreshUnread();
    render();
  }, 'Sign in', { submitClass: 'grow' });
  const demo = ['aarav', 'kabir', 'sara', 'prof.rao', 'librarian', 'admin'];
  return authCard('Sign in', 'Search the catalogue, place holds, review books and share reading lists.', f,
    h('div', {},
      h('p', { class: 'small muted', style: { 'margin-top': '14px' } }, 'New here? ', h('a', { href: '#/register' }, 'Create an account'), '.'),
      h('details', { class: 'disclosure demo-accounts' }, h('summary', {}, 'Sample accounts'),
        h('p', { class: 'small muted' }, 'Fills in the email of a sample account; ask the team for the demo password.'),
        demo.map((local) => h('button', { type: 'button', class: 'secondary small', onclick: () => { f.elements.email.value = `${local}@ashoka.edu.in`; f.elements.password.focus(); } }, local)))));
}

function viewRegister() {
  return authCard('Create account', 'Use your Ashoka email. New accounts start as students; an administrator assigns other roles.',
    form([
      { name: 'name', label: 'Full name', required: true, autocomplete: 'name' },
      { name: 'email', label: 'Ashoka email', type: 'email', required: true, hint: 'Must end in @ashoka.edu.in', autocomplete: 'username' },
      { name: 'password', label: 'Password', type: 'password', required: true, hint: 'At least 8 characters', autocomplete: 'new-password' },
    ], async (v) => {
      me = (await api('POST', '/auth/register', v)).user;
      flash('Welcome to Ashoka CatalogIQ. Your account was created as a student.');
      location.hash = '#/';
      render();
    }, 'Create account', { submitClass: 'grow' }),
    h('p', { class: 'small muted', style: { 'margin-top': '14px' } }, 'Already have an account? ', h('a', { href: '#/login' }, 'Sign in'), '.'));
}

// ------------------------------------------------------------------ search

const searchState = { q: '', author: '', subject: '', year_from: '', year_to: '', available: false };

async function viewSearch() {
  const subjects = (await api('GET', '/subjects')).items;
  const results = h('ul', { class: 'cards', 'aria-live': 'polite' });
  const meta = h('div', { class: 'result-meta' });
  const more = h('button', { class: 'secondary', type: 'button', hidden: true }, 'Show more results');
  const fieldErrors = h('div', { class: 'field-error', role: 'alert' });
  let cursor = null;
  let controller = null;
  let debounce = null;

  const card = (e) => h('li', { class: 'card' },
    cover(e.cover_url, e.title, { shelf: e.call_number }),
    h('div', { class: 'body' },
      h('h3', { class: 'clamp-2' }, h('a', { href: `#/book/${e.book_id}` }, e.title)),
      h('div', { class: 'small' }, e.authors.join(', ') || 'Unknown author'),
      h('div', { class: 'tiny muted' }, [e.call_number && `Shelf ${e.call_number}`, e.publisher, e.pub_year].filter(Boolean).join(' · ')),
      h('div', { class: 'actions' }, availability(e))));

  async function load(reset) {
    controller?.abort();
    controller = new AbortController();
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(searchState)) if (v) params.set(k, v);
    if (!reset && cursor) params.set('cursor', cursor);
    if (reset) { results.replaceChildren(...skeletonCards(6).children); meta.textContent = 'Searching…'; }
    fieldErrors.textContent = '';
    try {
      const page = await api('GET', `/catalogue?${params}`, null, { signal: controller.signal });
      if (reset) results.replaceChildren();
      results.append(...page.items.map(card));
      cursor = page.next_cursor;
      more.hidden = !cursor;
      const n = results.children.length;
      const filtered = Object.entries(searchState).some(([k, v]) => k !== 'q' && v);
      meta.replaceChildren(
        h('span', {}, n ? `${plural(n, 'edition')}${cursor ? '+' : ''}${searchState.q ? ` for “${searchState.q}”` : ''}` : ''),
        filtered ? h('button', { type: 'button', class: 'link', onclick: () => { Object.assign(searchState, { author: '', subject: '', year_from: '', year_to: '', available: false }); render(); } }, 'Clear filters') : '');
      if (!n) results.replaceChildren(h('li', { style: { 'grid-column': '1 / -1' } }, emptyState('No books match.', 'Try removing a filter, or a shorter search like one word from the title.')));
    } catch (err) {
      if (err.name === 'AbortError') return;
      results.replaceChildren();
      meta.textContent = '';
      fieldErrors.textContent = err.message;
    }
  }
  more.addEventListener('click', () => load(false));

  const input = h('input', {
    type: 'search', value: searchState.q, placeholder: 'Search by title, author or ISBN, e.g. “operating systems”',
    'aria-label': 'Search the catalogue', autocomplete: 'off',
    oninput: (e) => {
      searchState.q = e.target.value;
      clearTimeout(debounce);
      debounce = setTimeout(() => load(true), 300); // A5 8: search 300 ms after the last keystroke
    },
  });
  cleanups.push(() => { clearTimeout(debounce); controller?.abort(); });

  const top = subjects.filter((s) => s.parent_id && s.books > 0).sort((a, b) => b.books - a.books).slice(0, 8);
  const chip = (name, label = name) => h('button', {
    type: 'button', class: 'chip', 'aria-pressed': String(searchState.subject === name),
    onclick: () => { searchState.subject = searchState.subject === name ? '' : name; render({ keepScroll: true }); },
  }, label);

  const filters = form([
    { name: 'author', label: 'Author', value: searchState.author, placeholder: 'e.g. Tanenbaum' },
    { name: 'subject', label: 'Subject', type: 'select', value: searchState.subject, options: [['', 'Any subject'], ...subjects.map((s) => [s.name, `${s.parent_id ? '— ' : ''}${s.name}${s.books ? ` (${s.books})` : ''}`])] },
    { name: 'year_from', label: 'Year from', type: 'number', narrow: true, value: searchState.year_from, min: 1000, max: 2100 },
    { name: 'year_to', label: 'Year to', type: 'number', narrow: true, value: searchState.year_to, min: 1000, max: 2100 },
    { name: 'available', label: 'Available now only', type: 'checkbox', value: searchState.available },
  ], async (v) => {
    Object.assign(searchState, v);
    await load(true);
  }, 'Apply filters', { inline: true, submitClass: 'secondary' });

  const anyFilter = searchState.author || searchState.year_from || searchState.year_to || searchState.available;
  load(true);
  return h('div', {},
    h('div', { class: 'hero' },
      h('h1', {}, `Find your next book, ${me.name.replace(/^(Prof|Dr)\.?\s+/i, '').split(' ')[0]}`),
      h('p', {}, 'The Ashoka University Library Computer Science collection: live availability, holds, reviews and reading lists.'),
      h('div', { class: 'searchbar' }, icon('search'), input),
      h('div', { class: 'chips', style: { 'margin-top': '14px' }, role: 'group', 'aria-label': 'Quick subject filters' },
        chip('', 'All subjects'), top.map((s) => chip(s.name))),
      h('details', { class: 'disclosure', open: anyFilter || null, style: { 'margin-top': '8px' } },
        h('summary', {}, 'More filters'), h('div', { class: 'filters' }, filters))),
    fieldErrors, meta, results, h('p', { style: { 'text-align': 'center', 'margin-top': '18px' } }, more));
}

// -------------------------------------------------------------------- book

function holdArea(book, e) {
  const area = h('div', { class: 'hold-area' });
  const alert = h('div', { class: 'field-error', role: 'alert' });
  const cancel = (label) => actionButton(label, () => act(() => api('DELETE', `/holds/${e.my_hold.id}`), 'Hold cancelled.'), { class: 'secondary small' });

  if (e.removed_at) area.append(badge('Removed from the catalogue'));
  else if (e.my_hold?.status === 'READY') {
    area.append(h('div', { class: 'notice ok' }, icon('check'),
      h('div', {}, h('strong', {}, 'Ready for you at the desk'), h('div', { class: 'small' }, `Collect by ${fmtDateTime(e.my_hold.expires_at)} or it passes to the next reader.`))), cancel('Cancel hold'));
  } else if (e.my_hold) {
    const ahead = e.my_hold.queue_position - 1;
    area.append(h('div', { class: 'notice warn' }, icon('clock'),
      h('div', {}, h('strong', {}, `You are number ${e.my_hold.queue_position} in the queue`),
        h('div', { class: 'small' }, `${ahead ? `${plural(ahead, 'person', 'people')} ahead of you. ` : 'You are next. '}Loans last ${book.loan_days} days, so a copy usually comes back within that time.`))), cancel('Cancel hold'));
  } else if (e.total_copies === 0) {
    area.append(h('span', { class: 'small muted' }, 'The library has no copies of this edition yet.'));
  } else if (e.available_copies > 0) {
    // A5 9.1 obs. 1: explain why there is no hold button.
    area.append(h('div', { class: 'notice ok' }, icon('book'),
      h('div', {}, h('strong', {}, 'Available now. Ask at the library desk.'),
        h('div', { class: 'small' }, e.call_number ? `Find it on the shelf at ${e.call_number}, then borrow it at the desk.` : 'No hold is needed; borrow it at the desk.'))));
  } else {
    const full = book.holds_used >= book.hold_limit;
    const btn = actionButton('Place hold', async () => {
      alert.textContent = '';
      try {
        const hold = await api('POST', `/editions/${e.id}/holds`);
        flash(`Hold placed. You are number ${hold.queue_position} in the queue.`);
        await render({ keepScroll: true });
      } catch (err) {
        alert.textContent = err.message; // ER2: the reason sits beside the button
        if (err.code === 'copy_available') render({ keepScroll: true });
      }
    }, { disabled: full || null });
    area.append(
      h('div', { class: 'row center' }, btn, h('span', { class: `small ${full ? '' : 'muted'}` }, `Holds used: ${book.holds_used} of ${book.hold_limit}`)),
      full ? h('div', { class: 'small' }, 'You have reached the hold limit. ', h('a', { href: '#/profile' }, 'Cancel a hold'), ' to place another.') : null,
      h('div', { class: 'small muted' }, e.queue_length ? `${plural(e.queue_length, 'person', 'people')} already waiting.` : 'Nobody is waiting; you would be first in line.'),
      alert);
  }
  return area;
}

async function viewBook(id) {
  const [book, lists, reviews] = await Promise.all([
    api('GET', `/books/${id}`), api('GET', '/lists/editable'), api('GET', `/books/${id}/reviews?limit=5`),
  ]);
  const staff = me.role === 'librarian';
  const live = book.editions.filter((e) => !e.removed_at);
  const shelf = [...new Set(live.map((e) => e.call_number).filter(Boolean))];
  const isbns = live.map((e) => e.isbn).filter(Boolean);
  const totalCopies = live.reduce((n, e) => n + e.total_copies, 0);
  const totalAvail = live.reduce((n, e) => n + e.available_copies, 0);

  const head = h('section', { class: 'panel' }, h('div', { class: 'book-head' },
    cover(book.editions.find((e) => e.cover_url)?.cover_url, book.title, { size: 'large', shelf: shelf[0] }),
    h('div', { class: 'body' },
      h('div', { class: 'small muted' }, h('a', { href: '#/' }, 'Search'), ' / Book'),
      h('h1', {}, book.title),
      h('div', { class: 'authors' }, book.authors.join(', ') || h('span', { class: 'muted' }, 'Author not recorded')),
      book.reviews.count
        ? h('a', { href: '#reviews', class: 'rating-line', onclick: (ev) => { ev.preventDefault(); document.getElementById('reviews')?.scrollIntoView({ behavior: 'smooth' }); } },
          stars(book.reviews.average), `${book.reviews.average.toFixed(1)} · ${plural(book.reviews.count, 'review')}`)
        : h('span', { class: 'rating-line' }, 'No reviews yet'),
      h('div', { class: 'chips', style: { margin: '12px 0' } }, book.subjects.map((s) => h('a', {
        class: 'chip', href: '#/', onclick: () => { Object.assign(searchState, { q: '', subject: s }); },
      }, s))),
      book.description && h('p', { class: 'muted' }, book.description),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Availability'), h('dd', {}, totalCopies ? `${totalAvail} of ${plural(totalCopies, 'copy', 'copies')} on the shelf` : 'No copies'),
        shelf.length > 0 && [h('dt', {}, 'Shelf mark'), h('dd', { class: 'mono' }, shelf.join(', '))],
        isbns.length > 0 && [h('dt', {}, 'ISBN'), h('dd', { class: 'mono' }, isbns.join(', '))],
        h('dt', {}, 'Editions'), h('dd', {}, String(live.length))))));

  const editions = h('section', { class: 'panel' },
    h('div', { class: 'panel-title' }, h('h2', {}, live.length > 1 ? `Editions (${live.length})` : 'Borrowing')),
    book.editions.length ? book.editions.map((e) => h('div', { class: 'edition' },
      h('div', { class: 'edition-head' },
        h('div', {},
          h('strong', {}, [e.publisher, e.pub_year].filter(Boolean).join(', ') || (e.isbn ? `ISBN ${e.isbn}` : `Edition ${e.id}`)),
          h('div', { class: 'small muted' }, [e.call_number && `Shelf ${e.call_number}`, e.isbn && (e.publisher || e.pub_year) && `ISBN ${e.isbn}`].filter(Boolean).join(' · ')),
          e.record_status === 'NEEDS_REVIEW' && badge('Needs review: hidden from search', 'bad')),
        availability(e)),
      holdArea(book, e),
      staff && !e.removed_at && h('div', { style: { 'margin-top': '8px' } }, h('button', { type: 'button', class: 'link small', onclick: () => {
        if (confirm('Remove this edition from the catalogue?')) act(() => api('DELETE', `/editions/${e.id}`), 'Edition removed.');
      } }, 'Remove edition')))) : emptyState('This book has no editions in the catalogue.'));

  const side = h('aside', { class: 'sticky' },
    h('div', { class: 'panel stack' },
      h('h2', {}, 'Save for later'),
      actionButton([icon('heart'), book.on_wishlist ? 'On your wishlist' : 'Add to wishlist'],
        () => act(() => api(book.on_wishlist ? 'DELETE' : 'PUT', `/wishlist/${book.id}`), book.on_wishlist ? 'Removed from your wishlist.' : 'Added to your wishlist.'),
        { class: book.on_wishlist ? '' : 'secondary', 'aria-pressed': String(book.on_wishlist) }),
      lists.items.length
        ? form([{ name: 'list', label: 'Add to a reading list', type: 'select', options: lists.items.map((l) => [l.id, l.title]) }],
          (v) => act(() => api('POST', `/lists/${v.list}/entries`, { book_id: book.id }), 'Added to the list.'), 'Add', { inline: true, submitClass: 'secondary' })
        : h('p', { class: 'small muted' }, h('a', { href: '#/lists' }, 'Create a reading list'), ' to start collecting books.')),
    h('div', { class: 'panel small muted' }, icon('info'), ' Holds are free. When a copy comes back it is kept for you for 48 hours and you get a notification.'));

  return h('div', {},
    h('div', { class: 'two-col' },
      h('div', {}, head, h('div', { style: { height: '16px' } }), editions, reviewSection(book, reviews), staff && librarianBookTools(book)),
      side));
}

function starInput(name, value) {
  const group = h('div', { class: 'star-input' });
  for (let i = 5; i >= 1; i -= 1) {
    const id = `${name}-${i}-${Math.random().toString(36).slice(2, 6)}`;
    group.append(
      h('input', { type: 'radio', name, id, value: String(i), checked: Number(value) === i }),
      h('label', { for: id, title: plural(i, 'star') }, h('span', { class: 'sr-only' }, plural(i, 'star')), h('span', { 'aria-hidden': 'true' }, '★')));
  }
  return h('fieldset', {}, h('legend', {}, 'Your rating'), group);
}

function reviewForm(book, existing) {
  const stars5 = starInput('rating', existing?.rating);
  const err = h('div', { class: 'field-error', role: 'alert' });
  const body = h('textarea', { name: 'body', maxlength: 2000, placeholder: 'What did you think? Who would you recommend it to? (optional)', 'aria-label': 'Review text' }, existing?.body ?? '');
  const counter = h('div', { class: 'hint' }, `${body.value.length} / 2000`);
  body.addEventListener('input', () => { counter.textContent = `${body.value.length} / 2000`; });
  const submit = h('button', { type: 'submit' }, existing ? 'Save changes' : 'Post review');
  const f = h('form', { class: 'stack' }, stars5, h('div', {}, body, counter), err,
    h('div', { class: 'row center' }, submit, existing && h('button', { type: 'button', class: 'danger', onclick: () => {
      if (confirm('Delete your review?')) act(() => api('DELETE', `/reviews/${existing.id}`), 'Review deleted.');
    } }, 'Delete review')));
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.textContent = '';
    const rating = f.querySelector('input[name="rating"]:checked')?.value;
    if (!rating) { err.textContent = 'Choose 1 to 5 stars.'; return; }
    submit.disabled = true;
    try {
      if (existing) await api('PATCH', `/reviews/${existing.id}`, { rating: Number(rating), body: body.value });
      else await api('POST', `/books/${book.id}/reviews`, { rating: Number(rating), body: body.value });
      flash(existing ? 'Review updated.' : 'Thanks, your review is posted.');
      await render({ keepScroll: true });
    } catch (e) {
      err.textContent = e.code === 'duplicate_review' ? 'You already reviewed this book. Edit your review instead.' : (e.fields?.rating || e.fields?.body || e.message);
    } finally { submit.disabled = false; }
  });
  return f;
}

function reviewSection(book, data) {
  const list = h('div', {});
  const more = h('button', { type: 'button', class: 'secondary', hidden: !data.next_cursor }, 'Show more reviews');
  let cursor = data.next_cursor;
  const item = (r) => h('article', { class: 'review' },
    h('div', { class: 'review-head' },
      h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(r.author_name)),
      h('strong', {}, r.mine ? `${r.author_name} (you)` : r.author_name), stars(r.rating),
      h('span', { class: 'tiny muted' }, fmtDate(r.created_at), r.updated_at !== r.created_at ? ' · edited' : ''),
      !r.mine && me.role === 'librarian' && h('button', { type: 'button', class: 'link tiny', onclick: () => {
        if (confirm('Remove this review for breaking the guidelines?')) act(() => api('DELETE', `/reviews/${r.id}`), 'Review removed.');
      } }, 'Remove')),
    r.body ? h('p', {}, r.body) : h('p', { class: 'small muted' }, 'Rated without a written review.'));
  list.append(...data.items.map(item));
  more.addEventListener('click', async () => {
    const page = await api('GET', `/books/${book.id}/reviews?limit=10&cursor=${cursor}`).catch((e) => flash(e.message, 'error'));
    if (!page) return;
    list.append(...page.items.map(item));
    cursor = page.next_cursor;
    more.hidden = !cursor;
  });

  const s = data.summary;
  const max = Math.max(1, ...Object.values(s.stars));
  const summary = s.count
    ? h('div', { class: 'row', style: { 'align-items': 'center', gap: '24px' } },
      h('div', {}, h('div', { class: 'big-rating' }, s.average.toFixed(1)), stars(s.average), h('div', { class: 'small muted' }, plural(s.count, 'review'))),
      h('div', { class: 'histogram grow' }, [5, 4, 3, 2, 1].map((n) => [
        h('span', {}, `${n} ★`), h('div', { class: 'track' }, h('div', { class: 'fill', style: { width: `${(s.stars[n] / max) * 100}%` } })), h('span', { class: 'muted' }, String(s.stars[n]))])))
    : h('p', { class: 'muted' }, 'No reviews yet. Be the first to say what you thought.');

  const mine = data.my_review;
  return h('section', { class: 'panel', id: 'reviews' },
    h('div', { class: 'panel-title' }, h('h2', {}, 'Reader reviews')),
    summary,
    h('div', { class: 'panel flat', style: { margin: '16px 0', background: 'var(--surface-2)' } },
      mine
        ? h('details', { class: 'disclosure' }, h('summary', {}, 'You rated this ', stars(mine.rating), ' · edit your review'), reviewForm(book, mine))
        : [h('h3', {}, 'Write a review'), reviewForm(book, null)]),
    list, h('p', {}, more));
}

function librarianBookTools(book) {
  const copies = book.editions.flatMap((e) => (e.copies || []).map((c) => [
    h('span', { class: 'mono' }, c.barcode),
    e.call_number || [e.publisher, e.pub_year].filter(Boolean).join(', ') || '—',
    badge(c.status.replace('_', ' ').toLowerCase(), c.status === 'AVAILABLE' ? 'ok' : 'warn'),
    c.borrower_email || c.reserved_for_email || '—',
    c.accessioned_on ? fmtDate(c.accessioned_on) : '—',
    c.status === 'AVAILABLE' ? h('button', { type: 'button', class: 'link small', onclick: () => act(() => api('DELETE', `/copies/${c.id}`), 'Copy removed.') }, 'Remove') : '',
  ]));
  const live = book.editions.filter((e) => !e.removed_at);
  const editionOptions = live.map((e) => [e.id, [e.call_number, e.publisher, e.pub_year, e.isbn].filter(Boolean).join(', ') || `Edition ${e.id}`]);

  return h('section', { class: 'panel', style: { 'margin-top': '16px' } },
    h('div', { class: 'panel-title' }, h('h2', {}, 'Librarian tools'), badge('Staff only', 'accent', 'plain')),
    h('h3', {}, 'Copies'),
    table(['Barcode', 'Edition', 'Status', 'With / reserved for', 'Accessioned', ''], copies, 'No copies yet.'),
    live.length > 0 && h('details', { class: 'disclosure', style: { 'margin-top': '12px' } }, h('summary', {}, 'Add a copy or a cover'),
      h('div', { class: 'stack' },
        form([
          { name: 'edition', label: 'Edition', type: 'select', options: editionOptions },
          { name: 'barcode', label: 'Barcode', hint: 'Leave empty to generate one' },
        ], (v) => act(async () => {
          const res = await api('POST', `/editions/${v.edition}/copies`, { barcode: v.barcode });
          flash(`Added copy ${res.barcode}${res.status === 'RESERVED' ? ', reserved for the first reader in the queue' : ''}.`);
        }), 'Add copy', { inline: true, submitClass: 'secondary' }),
        form([
          { name: 'edition', label: 'Edition', type: 'select', options: editionOptions },
          { name: 'file', label: 'Cover image', type: 'file', accept: 'image/jpeg,image/png', hint: 'JPEG or PNG, 2 MB or smaller' },
        ], async (v) => {
          if (!v.file) throw Object.assign(new Error('Choose an image first.'), { fields: { file: 'Choose a JPEG or PNG image.' } });
          const ticket = await api('POST', `/editions/${v.edition}/cover/upload-url`, { content_type: v.file.type, size: v.file.size })
            .catch((err) => { throw Object.assign(err, { fields: { file: err.fields?.cover } }); });
          const put = await fetch(ticket.upload.url, { method: ticket.upload.method, headers: ticket.upload.headers, body: v.file });
          if (!put.ok) throw new Error('The upload failed. The book keeps its placeholder cover; please retry the upload.');
          await api('POST', `/editions/${v.edition}/cover/confirm`, { pending_key: ticket.pending_key });
          flash('Cover saved.');
          await render({ keepScroll: true });
        }, 'Upload cover', { inline: true, submitClass: 'secondary' }))),
    h('details', { class: 'disclosure' }, h('summary', {}, 'Edit book details'),
      form([
        { name: 'title', label: 'Title', value: book.title, required: true },
        { name: 'authors', label: 'Authors', value: book.authors.join('; '), hint: 'Separate with semicolons' },
        { name: 'subjects', label: 'Subjects', value: book.subjects.join('; '), hint: 'Separate with semicolons' },
        { name: 'description', label: 'Description', type: 'textarea', value: book.description },
      ], (v) => act(() => api('PATCH', `/books/${book.id}`, { ...v, authors: splitList(v.authors), subjects: splitList(v.subjects) }), 'Book updated.'), 'Save changes')),
    live.length > 0 && h('div', { class: 'row center', style: { margin: '12px 0' } },
      live.map((e) => actionButton(`Fill in from Google Books${live.length > 1 ? ` (${e.isbn || e.call_number || e.id})` : ''}`, () => act(async () => {
        const r = await api('POST', `/editions/${e.id}/enrich`);
        const what = { pub_year: 'year', publisher: 'publisher', description: 'description', authors: 'authors' };
        const coverNote = r.cover === 'saved' ? ` Cover saved from ${r.cover_source === 'books.google.com' ? 'Google Books' : 'Open Library'}.` : r.cover === 'none' ? ' No cover image was found.' : '';
        flash(r.filled.length ? `Filled in ${r.filled.map((f) => what[f]).join(', ')} from Google Books.${coverNote}`
          : `${r.found ? 'Nothing was missing that Google Books could fill.' : 'Google Books has no details for this edition.'}${coverNote}`);
      }), { class: 'secondary small' })),
      h('span', { class: 'tiny muted' }, 'Fills only empty fields; nothing you entered is overwritten.')),
    live.map((e) => h('details', { class: 'disclosure' }, h('summary', {}, `Edit edition ${e.call_number || e.isbn || e.id}`),
      form(editionFields(e), (v) => act(() => api('PATCH', `/editions/${e.id}`, v), 'Edition updated.'), 'Save edition', { inline: true }))),
    h('details', { class: 'disclosure' }, h('summary', {}, 'Add another edition'),
      form([...editionFields(), { name: 'copies', label: 'Copies', type: 'number', narrow: true, value: 1, min: 0, max: 50 }],
        (v) => act(() => api('POST', `/books/${book.id}/editions`, v), 'Edition added.'), 'Add edition', { inline: true })));
}

const editionFields = (e = {}) => [
  { name: 'isbn', label: 'ISBN', value: e.isbn, hint: '10 or 13 digits' },
  { name: 'publisher', label: 'Publisher', value: e.publisher },
  { name: 'pub_year', label: 'Year', type: 'number', narrow: true, min: 1000, max: 2100, value: e.pub_year },
  { name: 'call_number', label: 'Call number', value: e.call_number, hint: 'e.g. 005.133 KER-C' },
];

// ------------------------------------------------------------ reading lists

const listState = { scope: 'public', sort: 'recent', q: '' };
const VIS_LABEL = { private: 'Private', shared: 'Shared', public: 'Public' };
const VIS_KIND = { private: '', shared: 'info', public: 'ok' };
const CHAT_LABEL = { open: 'Open discussion', moderated: 'Moderated discussion', off: 'No discussion' };

function chatModeField(courseCode, value) {
  const options = courseCode
    ? [['off', 'Off: no discussion room'], ['moderated', 'Moderated: I approve each message']]
    : [['open', 'Open: readers post straight away'], ['moderated', 'Moderated: I approve each message'], ['off', 'Off: no discussion room']];
  return {
    name: 'chat_mode', label: 'Discussion room', type: 'select', value: value ?? (courseCode ? 'off' : 'open'), options,
    hint: courseCode ? 'Course lists cannot have an open room: it is off, or moderated by you.' : 'Only public lists show their discussion room.',
  };
}

function newListDialog() {
  const dialog = h('dialog', { 'aria-labelledby': 'new-list-title' });
  const isProf = me.role === 'professor';
  const f = form([
    { name: 'title', label: 'Title', required: true, placeholder: 'e.g. Systems reading for the winter break' },
    { name: 'description', label: 'Description', type: 'textarea', placeholder: 'What is this list for? (optional)' },
    { name: 'visibility', label: 'Who can see it', type: 'select', value: 'private', options: [['private', 'Private: only me'], ['shared', 'Shared: me and people I invite'], ['public', 'Public: everyone signed in']] },
    isProf && { name: 'course_code', label: 'Course code (professors)', hint: 'Optional, e.g. CS-1203. Course lists can mark books as required.' },
    isProf ? { name: 'chat_mode', label: 'Discussion room', type: 'select', value: 'auto', options: [['auto', 'Automatic: open, or off for a course list'], ['moderated', 'Moderated: I approve each message'], ['off', 'Off']], hint: 'Course lists never have an open room.' }
      : chatModeField(null, 'open'),
  ], async (v) => {
    const body = { ...v };
    if (body.chat_mode === 'auto') delete body.chat_mode;
    const created = await api('POST', '/lists', body);
    dialog.close();
    flash('List created. Open a book and use “Add to a reading list” to fill it.');
    location.hash = `#/list/${created.id}`;
  }, 'Create list');
  dialog.append(h('div', { class: 'dialog-body' },
    h('div', { class: 'panel-title' }, h('h2', { id: 'new-list-title' }, 'New reading list'), h('button', { type: 'button', class: 'ghost small', onclick: () => dialog.close(), 'aria-label': 'Close' }, '×')), f));
  dialog.addEventListener('close', () => dialog.remove());
  return dialog;
}

async function viewLists() {
  const scopes = [['public', 'Public'], ['mine', 'My lists'], ['shared', 'Shared with me'], ['bookmarked', 'Bookmarked']];
  const params = new URLSearchParams({ scope: listState.scope, sort: listState.sort, limit: 50 });
  if (listState.q) params.set('q', listState.q);
  const { items } = await api('GET', `/lists?${params}`);

  const cards = items.length
    ? h('ul', { class: 'cards' }, items.map((l) => h('li', { class: 'card' }, h('div', { class: 'body' },
      h('div', { class: 'row tight center' }, l.course_code && badge(l.course_code, 'accent', 'plain'), badge(VIS_LABEL[l.visibility], VIS_KIND[l.visibility]), l.bookmarked && badge('Bookmarked', 'info', 'plain')),
      h('h3', { class: 'clamp-2' }, h('a', { href: `#/list/${l.id}` }, l.title)),
      h('div', { class: 'small muted' }, `by ${l.is_owner ? 'you' : l.owner_name} · ${plural(l.book_count, 'book')} · updated ${fmtDate(l.updated_at)}`),
      l.description && h('div', { class: 'small clamp-2' }, l.description),
      h('div', { class: 'actions row tight center small muted' },
        l.bookmark_count > 0 && h('span', {}, `★ ${l.bookmark_count}`),
        l.visibility === 'public' && l.chat_mode !== 'off' && h('span', { class: 'row tight center' }, icon('chat'), `${l.message_count} ${l.chat_mode === 'moderated' ? '· moderated' : ''}`))))))
    : emptyState(listState.scope === 'mine' ? 'You have no lists yet.' : 'No lists here yet.',
      listState.scope === 'public' ? 'Public lists made by anyone at Ashoka show up here.' : null,
      h('button', { type: 'button', onclick: () => { const d = newListDialog(); document.body.append(d); d.showModal(); } }, icon('plus'), 'New list'));

  let debounce;
  const search = h('input', {
    type: 'search', value: listState.q, placeholder: 'Search list titles', 'aria-label': 'Search list titles',
    oninput: (e) => { clearTimeout(debounce); debounce = setTimeout(() => { listState.q = e.target.value; render({ keepScroll: true }).then(() => main.querySelector('input[type="search"]')?.focus()); }, 350); },
  });
  cleanups.push(() => clearTimeout(debounce));

  return h('div', {},
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Reading lists'), h('p', {}, 'Course readings, shared collections and community picks. Public lists have a discussion room.')),
      h('button', { type: 'button', onclick: () => { const d = newListDialog(); document.body.append(d); d.showModal(); } }, icon('plus'), 'New list')),
    h('div', { class: 'tabs', role: 'tablist' }, scopes.map(([key, label]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(listState.scope === key), onclick: () => { listState.scope = key; render(); },
    }, label))),
    h('div', { class: 'row', style: { 'margin-bottom': '16px' } },
      h('div', { class: 'grow' }, search),
      h('div', { class: 'field narrow', style: { width: '210px' } },
        h('label', { for: 'list-sort', class: 'sr-only' }, 'Sort'),
        h('select', { id: 'list-sort', onchange: (e) => { listState.sort = e.target.value; render({ keepScroll: true }); } },
          [['recent', 'Recently updated'], ['bookmarks', 'Most bookmarked'], ['title', 'Title A–Z'], ['course', 'Course code']].map(([v, t]) => h('option', { value: v, selected: listState.sort === v }, t))))),
    cards);
}

async function viewList(id) {
  const list = await api('GET', `/lists/${id}`);
  const owner = list.access === 'owner';
  const isCourse = Boolean(list.course_code);
  const showRequired = isCourse || list.entries.some((e) => e.required);

  const move = (index, delta) => {
    const order = list.entries.map((e) => e.book_id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    return act(() => api('PUT', `/lists/${id}/entries/order`, { book_ids: order }));
  };
  const entryAvailability = (e) => {
    if (e.removed || e.editions === 0) return badge('No longer in the catalogue');
    return h('span', { class: 'row tight center' },
      badge(e.editions_available ? 'Available' : 'All out', e.editions_available ? 'ok' : 'warn'),
      e.queue_length > 0 && h('span', { class: 'tiny muted' }, `${e.queue_length} waiting`));
  };

  const required = list.entries.filter((e) => e.required).length;
  const entries = list.entries.length
    ? h('ol', { class: 'entry-list' }, list.entries.map((e, i) => h('li', {},
      h('span', { class: 'pos', 'aria-hidden': 'true' }, String(i + 1)),
      cover(e.cover_url, e.title, { size: 'tiny' }),
      h('div', { class: 'body' },
        h('h3', {}, e.removed ? e.title : h('a', { href: `#/book/${e.book_id}` }, e.title)),
        h('div', { class: 'small' }, e.authors.join(', ')),
        h('div', { class: 'row tight center' },
          showRequired && (e.required ? badge('Required', 'accent') : badge('Suggested', '')),
          entryAvailability(e)),
        e.note && h('div', { class: 'small muted' }, e.note)),
      list.can_edit && h('div', { class: 'entry-tools' },
        showRequired && h('button', { type: 'button', class: 'ghost small', onclick: () => act(() => api('PATCH', `/lists/${id}/entries/${e.book_id}`, { required: !e.required })) }, e.required ? 'Mark suggested' : 'Mark required'),
        h('button', { type: 'button', class: 'ghost small', disabled: i === 0, 'aria-label': `Move ${e.title} up`, onclick: () => move(i, -1) }, '↑'),
        h('button', { type: 'button', class: 'ghost small', disabled: i === list.entries.length - 1, 'aria-label': `Move ${e.title} down`, onclick: () => move(i, 1) }, '↓'),
        h('button', { type: 'button', class: 'ghost small', 'aria-label': `Remove ${e.title}`, onclick: () => act(() => api('DELETE', `/lists/${id}/entries/${e.book_id}`), 'Removed from the list.') }, 'Remove')))))
    : emptyState('No books on this list yet.', list.can_edit ? 'Search the catalogue, open a book and use “Add to a reading list”.' : null,
      list.can_edit ? h('a', { class: 'button secondary', href: '#/' }, icon('search'), 'Search the catalogue') : null);

  const settings = list.can_edit && h('details', { class: 'panel disclosure', style: { 'margin-top': '16px' } },
    h('summary', {}, 'List settings'),
    form([
      { name: 'title', label: 'Title', value: list.title, required: true },
      { name: 'description', label: 'Description', type: 'textarea', value: list.description },
      owner && { name: 'visibility', label: 'Who can see it', type: 'select', value: list.visibility, options: [['private', 'Private: only me'], ['shared', 'Shared: me and people I invite'], ['public', 'Public: everyone signed in']] },
      owner && me.role === 'professor' && { name: 'course_code', label: 'Course code', value: list.course_code || '' },
      owner && chatModeField(list.course_code, list.chat_mode),
    ], (v) => act(() => api('PATCH', `/lists/${id}`, v), 'List updated.'), 'Save settings'),
    owner && h('div', { style: { 'margin-top': '16px', 'border-top': '1px solid var(--line)', 'padding-top': '12px' } },
      h('button', { type: 'button', class: 'danger', onclick: async () => {
        if (!confirm('Delete this reading list and its discussion? This cannot be undone.')) return;
        try { await api('DELETE', `/lists/${id}`); flash('List deleted.'); location.hash = '#/lists'; } catch (err) { flash(err.message, 'error'); }
      } }, 'Delete list')));

  const people = list.access !== 'reader' && h('section', { class: 'panel', style: { 'margin-top': '16px' } },
    h('h2', {}, 'People'),
    table(['Name', 'Email', 'Role', ''], list.contributors.map((c) => [
      c.name, c.email, c.role === 'editor' ? 'Editor' : 'Viewer',
      (owner || c.user_id === me.id) && h('button', { type: 'button', class: 'link small', onclick: () => act(() => api('DELETE', `/lists/${id}/contributors/${c.user_id}`)) }, c.user_id === me.id ? 'Leave' : 'Remove'),
    ]), 'Nobody else has been invited.'),
    owner && h('div', { style: { 'margin-top': '12px' } }, form([
      { name: 'emails', label: 'Invite by email', hint: 'Separate several addresses with commas', placeholder: 'friend@ashoka.edu.in' },
      { name: 'role', label: 'As', type: 'select', narrow: true, options: [['viewer', 'Viewer'], ['editor', 'Editor']] },
    ], (v) => act(() => api('POST', `/lists/${id}/contributors`, {
      invites: v.emails.split(/[,\s]+/).filter(Boolean).map((email) => ({ email, role: v.role })),
    }).catch((err) => { throw Object.assign(err, { fields: { emails: err.fields?.invites } }); }), 'Invitations sent.'), 'Invite', { inline: true, submitClass: 'secondary' })),
    owner && list.visibility === 'private' && list.contributors.length > 0
      && h('p', { class: 'notice warn small', style: { 'margin-top': '12px' } }, icon('lock'), 'This list is private, so the people above cannot see it until you change it to Shared or Public.'));

  return h('div', {},
    h('div', { class: 'small muted', style: { 'margin-bottom': '6px' } }, h('a', { href: '#/lists' }, 'Reading lists'), ' / List'),
    h('div', { class: 'page-head' },
      h('div', {},
        h('div', { class: 'row tight center', style: { 'margin-bottom': '6px' } }, isCourse && badge(`Course ${list.course_code}`, 'accent', 'plain'), badge(VIS_LABEL[list.visibility], VIS_KIND[list.visibility])),
        h('h1', {}, list.title),
        h('p', {}, `by ${owner ? 'you' : list.owner_name} · ${plural(list.entries.length, 'book')}${showRequired ? ` · ${required} required` : ''} · updated ${fmtDate(list.updated_at)}`)),
      h('button', { type: 'button', class: list.bookmarked ? '' : 'secondary', 'aria-pressed': String(list.bookmarked), onclick: () => act(() => api(list.bookmarked ? 'DELETE' : 'PUT', `/lists/${id}/bookmark`), list.bookmarked ? 'Bookmark removed.' : 'List bookmarked.') },
        list.bookmarked ? '★ Bookmarked' : '☆ Bookmark')),
    list.description && h('p', {}, list.description),
    h('div', { class: 'two-col' },
      h('div', {}, h('section', { class: 'panel' }, entries), people, settings),
      h('aside', { class: 'sticky' }, discussionPanel(list))));
}

// -------------------------------------------------------- discussion room

function discussionPanel(list) {
  const id = list.id;
  const panel = h('section', { class: 'panel chat', 'aria-labelledby': 'chat-title' });

  if (!list.chat_available) {
    let why;
    if (list.visibility !== 'public') why = 'Discussion rooms are only on public lists, so private and shared lists stay private.';
    else if (list.course_code) why = 'Discussion is switched off for this course list.';
    else why = 'The owner has switched discussion off for this list.';
    const hint = list.access === 'owner' && (list.visibility !== 'public'
      ? 'Make the list public in List settings to open a room.'
      : list.course_code ? 'You can turn on a moderated room in List settings: you approve each message before others see it.' : 'You can turn it back on in List settings.');
    panel.classList.remove('chat');
    panel.append(h('div', { class: 'panel-title' }, h('h2', { id: 'chat-title' }, icon('chat'), 'Discussion')),
      h('p', { class: 'muted' }, why), hint && h('p', { class: 'small' }, hint));
    return panel;
  }

  const log = h('div', { class: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages' });
  const pendingBox = h('div', {});
  const older = h('button', { type: 'button', class: 'link small', hidden: true }, 'Load earlier messages');
  const modeNote = list.chat_mode === 'moderated'
    ? (list.can_moderate ? 'Moderated: messages from others wait for your approval.' : `Moderated: ${list.course_code ? 'the professor' : 'the owner'} approves messages before others see them.`)
    : 'Open: everyone who can see this list can read and post.';
  panel.append(h('div', { class: 'chat-head' },
    h('h2', { id: 'chat-title' }, icon('chat'), 'Discussion'),
    h('div', { class: 'tiny muted' }, modeNote), pendingBox));

  let items = [];
  let signature = '';
  let hasOlder = false;

  const messageEl = (m) => h('div', { class: `msg ${m.mine ? 'mine' : ''} ${m.status === 'pending' ? 'pending' : ''}`.trim() },
    h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(m.author_name)),
    h('div', { class: 'bubble' },
      h('div', { class: 'meta' }, h('strong', {}, m.mine ? 'You' : m.author_name), m.by_owner && badge(list.course_code ? 'Professor' : 'Owner', 'accent', 'plain'),
        h('time', { datetime: m.created_at, title: fmtDateTime(m.created_at) }, fmtAgo(m.created_at)),
        m.status === 'pending' && badge('Awaiting approval', 'warn', 'plain')),
      h('div', { class: 'text' }, m.body),
      (list.can_moderate || m.mine) && h('div', { class: 'msg-tools' },
        list.can_moderate && m.status === 'pending' && h('button', { type: 'button', class: 'secondary small', onclick: () => moderate(m.id, 'approve') }, icon('check'), 'Approve'),
        h('button', { type: 'button', class: 'link tiny', onclick: () => { if (confirm('Remove this message?')) moderate(m.id, 'remove'); } }, m.mine ? 'Delete' : 'Remove'))));

  function draw({ stick = false } = {}) {
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.replaceChildren(...[
      hasOlder ? h('div', { style: { 'text-align': 'center' } }, older) : null,
      ...(items.length ? items.map(messageEl) : [h('div', { class: 'muted small', style: { margin: 'auto', 'text-align': 'center' } }, 'No messages yet. Start the conversation.')]),
    ].filter(Boolean));
    if (stick || nearBottom) log.scrollTop = log.scrollHeight;
  }

  async function refresh({ stick = false } = {}) {
    const data = await api('GET', `/lists/${id}/messages?limit=50`);
    // keep any earlier pages that were loaded, replace the latest page
    const firstId = data.items[0]?.id ?? Infinity;
    const earlier = items.filter((m) => m.id < firstId);
    const next = [...earlier, ...data.items];
    const sig = JSON.stringify(next.map((m) => [m.id, m.status])) + data.pending_count;
    if (!earlier.length) hasOlder = data.has_older;
    pendingBox.replaceChildren(data.can_moderate && data.pending_count
      ? h('div', { class: 'notice warn small' }, icon('clock'), `${plural(data.pending_count, 'message')} waiting for your approval.`) : '');
    if (sig !== signature) { signature = sig; items = next; draw({ stick }); }
  }

  async function moderate(messageId, action) {
    try {
      await api('POST', `/lists/${id}/messages/${messageId}/${action}`);
      flash(action === 'approve' ? 'Message approved.' : 'Message removed.');
      await refresh();
    } catch (err) { flash(err.message, 'error'); }
  }

  older.addEventListener('click', async () => {
    const page = await api('GET', `/lists/${id}/messages?limit=50&before=${items[0].id}`).catch((e) => flash(e.message, 'error'));
    if (!page) return;
    items = [...page.items, ...items];
    hasOlder = page.has_older;
    const height = log.scrollHeight;
    draw();
    log.scrollTop = log.scrollHeight - height;
  });

  const box = h('textarea', { maxlength: 1000, rows: 2, placeholder: list.chat_mode === 'moderated' && !list.can_moderate ? 'Ask a question (shown after approval)…' : 'Write a message…', 'aria-label': 'Message' });
  const counter = h('span', { class: 'tiny muted' }, '0 / 1000');
  const err = h('div', { class: 'field-error', role: 'alert' });
  const send = h('button', { type: 'submit', class: 'small' }, 'Send');
  const composer = h('form', { class: 'chat-form' }, box, err,
    h('div', { class: 'row center', style: { 'justify-content': 'space-between' } }, h('span', { class: 'tiny muted' }, 'Enter to send · Shift+Enter for a new line · ', counter), send));
  box.addEventListener('input', () => { counter.textContent = `${box.value.length} / 1000`; });
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); composer.requestSubmit(); } });
  composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!box.value.trim()) return;
    err.textContent = '';
    send.disabled = true;
    try {
      const posted = await api('POST', `/lists/${id}/messages`, { body: box.value });
      box.value = '';
      counter.textContent = '0 / 1000';
      if (posted.status === 'pending') flash('Sent. It will appear for others once it is approved.');
      await refresh({ stick: true });
    } catch (ex) {
      err.textContent = ex.fields?.body || ex.message;
    } finally { send.disabled = false; box.focus(); }
  });

  panel.append(log, composer);
  refresh({ stick: true }).catch((e) => { log.replaceChildren(h('div', { class: 'notice bad small' }, e.message)); });
  // Poll while the page is open and visible; stop when the reader navigates away.
  const timer = setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 5000);
  cleanups.push(() => clearInterval(timer));
  return panel;
}

// ------------------------------------------------- profile and discovery

async function viewProfile() {
  const [p, subjects] = await Promise.all([api('GET', '/profile'), api('GET', '/subjects')]);
  const mine = new Set(p.interests.map((s) => s.id));
  const overdue = p.active_loans.filter((l) => l.overdue).length;
  const ready = p.holds.filter((x) => x.status === 'READY').length;

  return h('div', {},
    h('div', { class: 'page-head' },
      h('div', { class: 'row center' },
        h('span', { class: 'avatar', style: { width: '56px', height: '56px', 'font-size': '1.2rem' }, 'aria-hidden': 'true' }, initials(p.user.name)),
        h('div', {}, h('h1', { style: { margin: '0' } }, p.user.name), h('p', {}, `${p.user.email} · ${p.user.role}`))),
      h('p', { class: 'small' }, icon('lock'), ' Only you and the librarians can see your borrowing history.')),
    (overdue || ready) ? h('div', { class: 'stack', style: { 'margin-bottom': '16px' } },
      ready ? h('div', { class: 'notice ok' }, icon('check'), h('div', {}, h('strong', {}, `${plural(ready, 'hold')} ready for pickup.`), ' Collect at the desk before the time shown under Holds.')) : null,
      overdue ? h('div', { class: 'notice bad' }, icon('alert'), h('div', {}, h('strong', {}, `${plural(overdue, 'loan')} overdue.`), ' Please return to the library desk.')) : null) : null,
    tabs('profile', [
      { key: 'loans', label: 'On loan', count: p.active_loans.length, render: () => table(['Book', 'Due', 'Status'], p.active_loans.map((l) => [
        bookLink(l), fmtDate(l.due_at),
        l.overdue ? badge(`Overdue by ${plural(l.days_overdue, 'day')}`, 'bad') : badge('On loan', 'ok'),
      ]), emptyState('You have nothing on loan.', 'Borrow books at the library desk.')) },
      { key: 'holds', label: `Holds (${p.holds.length} of ${p.hold_limit})`, render: () => table(['Book', 'Status', ''], p.holds.map((x) => [
        bookLink(x),
        x.status === 'READY'
          ? [badge('Ready for pickup', 'ok'), h('div', { class: 'tiny muted' }, `Collect by ${fmtDateTime(x.expires_at)}`)]
          : [badge(`Number ${x.queue_position} of ${x.queue_length}`, 'warn'), h('div', { class: 'tiny muted' }, x.queue_position === 1 ? 'You are next' : `${x.queue_position - 1} ahead of you`)],
        actionButton('Cancel', () => act(() => api('DELETE', `/holds/${x.id}`), 'Hold cancelled.'), { class: 'secondary small' }),
      ]), emptyState('No holds yet.', 'When every copy of a book is out, place a hold from its page.', h('a', { class: 'button secondary', href: '#/' }, 'Search the catalogue'))) },
      { key: 'wishlist', label: 'Wishlist', count: p.wishlist.length, render: () => (p.wishlist.length
        ? h('ul', { class: 'cards' }, p.wishlist.map((w) => h('li', { class: 'card' }, cover(w.cover_url, w.title, { size: 'tiny' }),
          h('div', { class: 'body' }, h('h3', {}, h('a', { href: `#/book/${w.book_id}` }, w.title)), h('div', { class: 'small' }, w.authors.join(', ')),
            h('div', { class: 'actions' }, h('button', { type: 'button', class: 'link small', onclick: () => act(() => api('DELETE', `/wishlist/${w.book_id}`), 'Removed from your wishlist.') }, 'Remove'))))))
        : emptyState('Your wishlist is empty.', 'Use “Add to wishlist” on a book page to save it for later.')) },
      { key: 'reviews', label: 'Reviews', count: p.reviews.length, render: () => table(['Book', 'Rating', 'Review', 'Updated'], p.reviews.map((r) => [
        bookLink(r), stars(r.rating), h('span', { class: 'small clamp-2' }, r.body || '—'), fmtDate(r.updated_at),
      ]), emptyState('You have not reviewed any books yet.', 'Rate books you have read from their pages.')) },
      { key: 'lists', label: 'Lists', count: p.lists.length, render: () => table(['List', 'Visibility', 'You are'], p.lists.map((l) => [
        h('a', { href: `#/list/${l.id}` }, l.title), badge(VIS_LABEL[l.visibility], VIS_KIND[l.visibility]), l.relation,
      ]), emptyState('You have no lists yet.', null, h('a', { class: 'button secondary', href: '#/lists' }, 'Browse reading lists'))) },
      { key: 'interests', label: 'Interests', count: p.interests.length, render: () => {
        const boxes = subjects.items.filter((s) => s.books > 0).map((s) => h('label', { class: 'chip' }, h('input', { type: 'checkbox', value: s.id, checked: mine.has(s.id) }), s.name));
        return h('div', { class: 'panel stack' },
          h('p', { class: 'muted' }, 'Pick subjects you care about. They are used only to tune your recommendations.'),
          h('div', { class: 'chips' }, boxes),
          actionButton('Save interests', () => act(() => api('PUT', '/profile/interests', {
            subject_ids: boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.value)),
          }), 'Interests saved.')));
      } },
      { key: 'history', label: 'History', count: p.history.length, render: () => table(['Book', 'Borrowed', 'Returned'], p.history.map((l) => [bookLink(l), fmtDate(l.borrowed_at), fmtDate(l.returned_at)]), 'No past loans.') },
    ]));
}

async function viewForYou() {
  const rec = await api('GET', '/recommendations');
  return h('div', {},
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Recommended for you'),
      h('p', {}, rec.basis === 'popular'
        ? 'You have not borrowed or saved much yet, so these are what the community borrows most. Add interests in your profile to personalise them.'
        : 'Based on your loans, wishlist and interests, and on public reading lists that share books with you.'))),
    rec.items.length
      ? h('ul', { class: 'cards' }, rec.items.map((r) => h('li', { class: 'card' },
        cover(r.cover_url, r.title),
        h('div', { class: 'body' },
          h('h3', { class: 'clamp-2' }, h('a', { href: `#/book/${r.book_id}` }, r.title)),
          h('div', { class: 'small' }, r.authors.join(', ')),
          h('div', { class: 'small muted', style: { 'margin-top': '4px' } }, icon('sparkle'), ' ', r.reason)))))
      : emptyState('Nothing to recommend yet.', 'Borrow or wishlist a few books, or set your interests.', h('a', { class: 'button secondary', href: '#/profile' }, 'Set interests')));
}

async function viewDashboard() {
  const a = await api('GET', '/analytics');
  const rank = (rows, value, empty) => (rows.length
    ? h('ol', { class: 'rank' }, rows.map((r) => h('li', {}, h('a', { href: `#/book/${r.book_id}`, class: 'clamp-2' }, r.title), value(r))))
    : h('p', { class: 'muted' }, empty));
  const months = [...new Set(a.trends.map((t) => t.month))];
  const maxB = Math.max(1, ...a.trends.map((t) => t.borrowers));
  const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

  return h('div', {},
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Community dashboard'), h('p', {}, 'What Ashoka is reading. Totals only: no individual reader is ever shown.'))),
    h('div', { class: 'stat-grid' },
      h('section', { class: 'panel' }, h('h2', {}, 'Most borrowed'), h('p', { class: 'tiny muted' }, a.notes.popular),
        rank(a.popular, (r) => badge(plural(r.borrowers, 'reader'), 'info', 'plain'), 'No loans in the last 90 days.')),
      h('section', { class: 'panel' }, h('h2', {}, 'Top rated'), h('p', { class: 'tiny muted' }, a.notes.top_rated),
        rank(a.top_rated, (r) => h('span', { class: 'rating-line' }, stars(r.average), r.average.toFixed(1)), 'Not enough reviews yet.')),
      h('section', { class: 'panel' }, h('h2', {}, 'On the most reading lists'), h('p', { class: 'tiny muted' }, a.notes.frequently_curated),
        rank(a.frequently_curated, (r) => badge(plural(r.lists, 'list'), 'accent', 'plain'), 'No public lists yet.'))),
    h('section', { class: 'panel', style: { 'margin-top': '16px' } }, h('h2', {}, 'Borrowing trends by subject'), h('p', { class: 'tiny muted' }, a.notes.trends),
      months.length ? months.map((m) => h('div', { style: { 'margin-top': '12px' } },
        h('h3', { class: 'small' }, monthName(m)),
        a.trends.filter((t) => t.month === m).map((t) => h('div', { class: 'bar-row' },
          h('span', { class: 'clamp-2' }, t.subject),
          h('div', { class: 'bar-track', role: 'img', 'aria-label': `${t.subject}: ${t.borrowers} borrowers` }, h('div', { class: 'bar-fill', style: { width: `${(t.borrowers / maxB) * 100}%` } })),
          h('span', { class: 'num' }, String(t.borrowers))))))
        : h('p', { class: 'muted' }, 'Not enough data yet: a subject appears once at least three people borrow from it in a month.')));
}

async function viewNotifications() {
  const n = await api('GET', '/notifications?limit=50');
  if (n.unread) api('POST', '/notifications/read').then(() => { unread = 0; renderNav(); }).catch(() => {});
  const kindIcon = { hold_ready: 'check', hold_expired: 'clock', list_invite: 'list' };
  return h('div', {},
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Notifications'), h('p', {}, 'Holds ready for pickup, expired holds and list invitations. Important ones are also emailed.'))),
    n.items.length
      ? h('section', { class: 'panel' }, h('ul', { class: 'entry-list' }, n.items.map((x) => h('li', {},
        h('span', { class: 'avatar' }, icon(kindIcon[x.kind] || 'bell')),
        h('div', { class: 'body' },
          h('h3', {}, x.title, ' ', !x.read_at && badge('New', 'accent', 'plain')),
          h('div', {}, x.body),
          h('div', { class: 'tiny muted' }, fmtDateTime(x.created_at)))))))
      : emptyState('No notifications.', 'You will hear from us when a hold is ready.'));
}

// ------------------------------------------------------------ librarian desk

async function viewDesk() {
  const [overdue, open, review] = await Promise.all([api('GET', '/loans/overdue?limit=50'), api('GET', '/loans/open?limit=50'), api('GET', '/catalogue/review?limit=50')]);

  const loanRows = (items) => items.map((l) => [
    h('a', { href: `#/book/${l.book_id}` }, l.title), h('span', { class: 'mono' }, l.barcode), h('span', {}, l.borrower_name, h('div', { class: 'tiny muted' }, l.borrower_email)), fmtDate(l.due_at),
    l.overdue ? badge(`${plural(l.days_overdue, 'day')} overdue`, 'bad') : badge('On loan', 'ok'),
  ]);

  const result = h('div', { 'aria-live': 'polite' });
  const circulation = () => h('div', { class: 'stat-grid' },
    h('section', { class: 'panel' }, h('h2', {}, 'Check out'),
      form([
        { name: 'borrower_email', label: 'Borrower email', type: 'email', required: true, placeholder: 'student@ashoka.edu.in' },
        { name: 'barcode', label: 'Copy barcode', required: true, placeholder: 'Scan or type the barcode' },
      ], async (v, el) => {
        try {
          const out = await api('POST', '/loans/checkout', v);
          result.replaceChildren(h('div', { class: 'notice ok' }, icon('check'), h('div', {}, h('strong', {}, `Issued “${out.title}”`), h('div', { class: 'small' }, `Copy ${out.barcode} to ${out.borrower.name}. Due ${fmtDate(out.loan.due_at)}.`))));
          el.elements.barcode.value = '';
          el.elements.barcode.focus();
        } catch (err) {
          // ER3: the form keeps its values; nothing changed.
          result.replaceChildren(h('div', { class: 'notice bad', role: 'alert' }, icon('alert'), h('div', {}, h('strong', {}, 'Not issued. '), err.message)));
        }
      }, 'Confirm checkout')),
    h('section', { class: 'panel' }, h('h2', {}, 'Return'),
      form([{ name: 'barcode', label: 'Copy barcode', required: true, placeholder: 'Scan or type the barcode' }], async (v, el) => {
        try {
          const back = await api('POST', '/loans/return', v);
          result.replaceChildren(back.reserved_for
            ? h('div', { class: 'notice warn' }, icon('clock'), h('div', {}, h('strong', {}, `Keep “${back.title}” at the desk.`), h('div', { class: 'small' }, `Reserved for ${back.reserved_for.name} until ${fmtDateTime(back.reserved_for.expires_at)}. They have been notified.`)))
            : h('div', { class: 'notice ok' }, icon('check'), h('div', {}, h('strong', {}, `Returned “${back.title}”.`), h('div', { class: 'small' }, 'It can go back on the shelf.'))));
          el.elements.barcode.value = '';
          el.elements.barcode.focus();
        } catch (err) {
          result.replaceChildren(h('div', { class: 'notice bad', role: 'alert' }, icon('alert'), h('div', {}, h('strong', {}, 'Not returned. '), err.message)));
        }
      }, 'Confirm return')),
    h('div', { style: { 'grid-column': '1 / -1' } }, result));

  const duplicateBox = h('div', {});
  const addBook = () => h('section', { class: 'panel' }, h('h2', {}, 'Add a book'),
    form([
      { name: 'title', label: 'Title', required: true },
      { name: 'authors', label: 'Authors', hint: 'Separate with semicolons' },
      { name: 'subjects', label: 'Subjects', hint: 'Separate with semicolons' },
      ...editionFields(),
      { name: 'copies', label: 'Copies', type: 'number', narrow: true, value: 1, min: 0, max: 50 },
      { name: 'force_new', label: 'Create as a new book even if it looks like a duplicate', type: 'checkbox' },
    ], async (v) => {
      duplicateBox.replaceChildren();
      try {
        const created = await api('POST', '/books', { ...v, authors: splitList(v.authors), subjects: splitList(v.subjects) });
        flash('Book added to the catalogue.');
        location.hash = `#/book/${created.book_id}`;
      } catch (err) {
        if (err.code === 'probable_duplicate') {
          duplicateBox.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), h('div', {},
            h('strong', {}, 'This looks like a book that is already in the catalogue:'),
            h('ul', {}, err.candidates.map((c) => h('li', {}, h('a', { href: `#/book/${c.book_id}` }, c.title), ` (similarity ${c.similarity})`))),
            h('div', { class: 'small' }, 'Open it to add a copy or an edition, or tick the box to create a new book anyway.'))));
        } else if (err.code === 'duplicate_isbn') {
          duplicateBox.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), h('a', { href: `#/book/${err.existing.book_id}` }, `Open “${err.existing.title}” to add a copy`)));
        }
        throw err;
      }
    }, 'Add book'), duplicateBox);

  const importer = () => h('section', { class: 'panel' }, h('h2', {}, 'Import from Open Library'),
    h('p', { class: 'small muted' }, 'Fetches title, authors and cover by ISBN. The record is stored locally, so search never depends on Open Library.'),
    form([
      { name: 'isbn', label: 'ISBN', required: true },
      { name: 'copies', label: 'Copies', type: 'number', narrow: true, value: 1, min: 0, max: 50 },
    ], async (v) => {
      const res = await api('POST', '/catalogue/import', v);
      flash(`Imported “${res.title}”.${res.record_status === 'NEEDS_REVIEW' ? ' It is missing details and is hidden from search until completed.' : ''}${res.cover === 'saved' ? '' : ' No cover was saved; it shows a placeholder.'}`);
      location.hash = `#/book/${res.book_id}`;
    }, 'Import', { inline: true }));

  return h('div', {},
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Librarian desk'), h('p', {}, 'Circulation, overdue loans and catalogue upkeep.'))),
    tabs('desk', [
      { key: 'circ', label: 'Check out / return', render: circulation },
      { key: 'overdue', label: 'Overdue', count: overdue.items.length, render: () => table(['Book', 'Barcode', 'Borrower', 'Due', 'Status'], loanRows(overdue.items), emptyState('Nothing is overdue.')) },
      { key: 'open', label: 'Open loans', count: open.items.length, render: () => table(['Book', 'Barcode', 'Borrower', 'Due', 'Status'], loanRows(open.items), 'No open loans.') },
      { key: 'review', label: 'Needs review', count: review.items.length, render: () => h('div', { class: 'stack' },
        h('p', { class: 'small muted' }, 'Incomplete records are hidden from search. Most need an author; open one and use “Edit book details”.'),
        table(['Title', 'Authors', 'Shelf', 'ISBN'], review.items.map((e) => [
          h('a', { href: `#/book/${e.book_id}` }, e.title), e.authors.join(', ') || badge('Missing', 'bad'), e.call_number || '—', e.isbn || '—',
        ]), 'No incomplete records.')) },
      { key: 'add', label: 'Add a book', render: () => h('div', { class: 'stack' }, addBook(), importer()) },
    ]));
}

// -------------------------------------------------------------------- admin

async function viewAdmin() {
  const { items } = await api('GET', '/admin/users?limit=100');
  const roles = ['student', 'professor', 'researcher', 'staff', 'librarian', 'admin'];
  return h('div', {},
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Accounts'), h('p', {}, 'Role changes and deactivation apply on the person’s next request.'))),
    table(['Name', 'Email', 'Role', 'Status', ''], items.map((u) => [
      u.name, h('span', { class: 'small' }, u.email),
      h('select', { 'aria-label': `Role for ${u.name}`, onchange: (e) => act(() => api('PATCH', `/admin/users/${u.id}`, { role: e.target.value }), `${u.name} is now ${e.target.value}.`) },
        roles.map((r) => h('option', { value: r, selected: r === u.role }, r))),
      u.is_active ? badge('Active', 'ok') : badge('Deactivated', 'bad'),
      h('button', { type: 'button', class: 'link small', onclick: () => act(() => api('PATCH', `/admin/users/${u.id}`, { is_active: !u.is_active }), u.is_active ? 'Account deactivated.' : 'Account reactivated.') }, u.is_active ? 'Deactivate' : 'Reactivate'),
    ]), 'No accounts.'),
    h('details', { class: 'panel disclosure', style: { 'margin-top': '16px' } }, h('summary', {}, 'Create an account'),
      form([
        { name: 'name', label: 'Full name', required: true },
        { name: 'email', label: 'Ashoka email', type: 'email', required: true },
        { name: 'role', label: 'Role', type: 'select', value: 'librarian', options: roles.map((r) => [r, r]) },
        { name: 'password', label: 'Initial password', type: 'password', required: true, hint: 'At least 8 characters', autocomplete: 'new-password' },
      ], (v) => act(() => api('POST', '/admin/users', v), 'Account created.'), 'Create account')));
}

// --------------------------------------------------------------------- boot

me = (await api('GET', '/auth/me').catch(() => ({ user: null }))).user;
await render();
refreshUnread();
