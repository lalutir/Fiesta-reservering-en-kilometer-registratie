// The trail: the last steps a person took in the app, kept so that a bug report can say what led up to an error. It is the
// part of the error reporting that sees everything people do, so it is written to see almost nothing:
//
//  - It records THAT something happened and WHERE, never WHAT was typed. No value of an input, textarea, select or editable
//    element is ever read, and a password field leaves no entry at all (not even its label).
//  - A control is named only when its name is a sentence of the app itself (public/tracelabels.js: "Boeken", "Rit opslaan",
//    or the template of a sentence with gaps). Any other name (a note, a person, an amount) is replaced by the role of the
//    control and the screen: "button on agenda".
//  - A route entry holds the screen and only the two query keys that say how the screen looks (view, date). A request entry
//    holds the method, the path (ids kept, query dropped, redacted), the status, the server's request id and the time it took:
//    no body, no header, no cookie.
//  - It holds at most 30 entries, none older than ten minutes. It lives in memory and is mirrored to sessionStorage (so a
//    reload keeps the trail, a closed tab does not). It records and mirrors NOTHING until configureTrace(true) has run, which
//    happens once the server has said that error reports are on, and it is emptied when the person signs out.
//  - It never throws, never writes to the console, ignores what its own code raises (a flag against re-entry), listens with
//    passive capture listeners and reads no layout, so it cannot slow typing or scrolling.
// The server does not trust any of this: src/error-report-text.ts validates and redacts what arrives again.
import { redactPath } from '../shared/redact.js';
import { sessionGet, sessionRemove, sessionSet } from './storage.js';
import { nameOf, plain } from './tracelabels.js';

export const TRACE_MAX = 30;
export const TRACE_MAX_AGE_MS = 10 * 60_000;
export const TRACE_KEY = 'car:trace';
/** The most a step's text may hold (the server cuts at the same length). */
const TEXT_MAX = 120;
/** How long a change waits before it is written to sessionStorage: typing and tapping stay free of storage writes. */
const FLUSH_MS = 400;

/** @typedef {'route' | 'tap' | 'key' | 'submit' | 'field' | 'sheet' | 'sheet-close' | 'api' | 'online' | 'offline' | 'visible' | 'update' | 'csp'} StepKind */
/** @typedef {{ method: string, path: string, status: number, requestId: string, ms: number }} StepApi */
/** @typedef {{ at: number, kind: StepKind, text: string, api?: StepApi }} Entry */
/** @typedef {{ t: number, kind: StepKind, text: string, api?: StepApi }} Step seconds before the moment of the snapshot */

/** @type {readonly StepKind[]} */
export const STEP_KINDS = ['route', 'tap', 'key', 'submit', 'field', 'sheet', 'sheet-close', 'api', 'online', 'offline', 'visible', 'update', 'csp'];

let enabled = false;
/** The document the listeners are on: a page has one, a test makes a new one for every test. */
/** @type {Document | null} */
let installedOn = null;
/** @type {Entry[]} */
let entries = [];
/** @type {ReturnType<typeof setTimeout> | undefined} */
let flushTimer;
/** Set while an entry is being written: whatever that raises is not recorded. */
let busy = false;
/** The name of the screen the person is on, for "button on agenda". */
let view = '';

/** Controls whose activation is a step. A text field is not one: its change is. */
const CLICKABLE = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="switch"], summary';

// ------------------------------------------------------------------------------------------------ what a control is

/** @param {unknown} node @returns {node is Element} */
const isElement = (node) => typeof node === 'object' && node !== null && typeof /** @type {Element} */ (node).closest === 'function' && typeof /** @type {Element} */ (node).getAttribute === 'function';

/** A path without its query: what a person filtered or searched for never belongs in a step. @param {string} path */
const pathOnly = (path) => path.split('?')[0] ?? '';

/** @param {Element} el */
const tagOf = (el) => el.tagName.toLowerCase();

/** @param {Element} el */
const typeOf = (el) => (el.getAttribute('type') ?? '').toLowerCase();

/**
 * Is this a field that holds a secret? Its trail entry does not exist: not the label, not that it was touched.
 * @param {Element} el
 */
function isSecretField(el) {
  if (tagOf(el) !== 'input') return false;
  return typeOf(el) === 'password' || /password/i.test(el.getAttribute('autocomplete') ?? '');
}

/**
 * Something a person types into or picks from: its value is never looked at.
 * @param {Element} el
 */
function isEntryField(el) {
  const tag = tagOf(el);
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !['button', 'submit', 'reset', 'image', 'hidden'].includes(typeOf(el));
  const editable = el.getAttribute('contenteditable');
  return editable !== null && editable !== 'false';
}

/** @param {Element} el */
function roleOf(el) {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit.split(/\s+/)[0] ?? 'control';
  const tag = tagOf(el);
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return 'select';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'form') return 'form';
  if (tag === 'input') {
    const type = typeOf(el);
    return type === 'checkbox' || type === 'radio' ? type : type === 'submit' || type === 'button' ? 'button' : 'textbox';
  }
  return el.getAttribute('contenteditable') !== null ? 'textbox' : 'control';
}

/**
 * The name a person (or a screen reader) knows the control by. For a field it is its LABEL, never its content.
 * @param {Element} el
 * @returns {string}
 */
function accessibleName(el) {
  const label = el.getAttribute('aria-label');
  if (label) return label;
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const text = by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    if (plain(text) !== '') return text;
  }
  if (isEntryField(el)) {
    const own = /** @type {{ labels?: ArrayLike<Element> }} */ (/** @type {unknown} */ (el)).labels?.[0];
    if (own?.textContent) return own.textContent;
    const id = el.getAttribute('id');
    if (id && /^[\w-]+$/.test(id)) {
      const forLabel = document.querySelector(`label[for="${id}"]`);
      if (forLabel?.textContent) return forLabel.textContent;
    }
    return el.closest('label')?.textContent ?? '';
  }
  return el.textContent ?? '';
}

/**
 * What a step says about a control: its name when it is a sentence of the app, otherwise only what kind of control it is and
 * on which screen.
 * @param {Element} el
 * @returns {string}
 */
function describe(el) {
  const name = nameOf(accessibleName(el));
  return (name ?? `${roleOf(el)} on ${view || 'app'}`).slice(0, TEXT_MAX);
}

/** @param {Element} el is this part of something that is not to be recorded (the report sheet)? */
const ignored = (el) => el.closest('[data-trace="off"]') !== null;

// -------------------------------------------------------------------------------------------------------- the route

/**
 * The name of a screen from the first segment of the address, read the way the shell reads it (public/app.js currentRoute):
 * the EMPTY segment is the Agenda (#/ and #/?view=week), and Start has its own address, #/home. The trail and the bug report
 * both ask this, so a problem on the most used screen is never filed under Start.
 * @param {string} first the first segment of the address, '' when there is none
 * @param {string} other what a segment that is not a plain lower-case word is called
 */
export const screenOfSegment = (first, other) => (first === '' ? 'agenda' : /^[a-z]{1,20}$/.test(first) ? first : other);

/** @returns {{ name: string, text: string }} the screen and how it looks, from the address (view and date only) */
function routeNow() {
  const hash = typeof location === 'undefined' ? '' : (location.hash ?? '');
  const [pathPart = '', queryPart = ''] = hash.replace(/^#/, '').split('?');
  const first = pathPart.split('/').filter(Boolean)[0] ?? '';
  const name = screenOfSegment(first, '?');
  const params = new URLSearchParams(queryPart);
  const shown = params.get('view');
  const date = params.get('date');
  const text = [name, shown !== null && /^[a-z0-9]{1,12}$/.test(shown) ? `view=${shown}` : '', date !== null && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `date=${date}` : ''].filter(Boolean).join(' ');
  return { name, text };
}

// ------------------------------------------------------------------------------------------------------ the ring

/** @param {number} now */
function prune(now) {
  entries = entries.filter((e) => now - e.at <= TRACE_MAX_AGE_MS && now >= e.at - 1000);
  while (entries.length > TRACE_MAX) entries.shift();
}

/**
 * @param {StepKind} kind
 * @param {string} text
 * @param {StepApi} [api]
 */
function push(kind, text, api) {
  if (!enabled || busy) return;
  busy = true;
  try {
    const now = Date.now();
    prune(now);
    const last = entries[entries.length - 1];
    // The same field changed again and again (every keystroke) is one step.
    if (kind === 'field' && last?.kind === 'field' && last.text === text) last.at = now;
    else entries.push({ at: now, kind, text: text.slice(0, TEXT_MAX), ...(api ? { api } : {}) });
    while (entries.length > TRACE_MAX) entries.shift();
    scheduleFlush();
  } catch {
    // the trail is a convenience: it never breaks the page
  } finally {
    busy = false;
  }
}

function scheduleFlush() {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(flush, FLUSH_MS);
}

/** Write the trail to sessionStorage now (also when the page is being closed). Does nothing while recording is off. */
export function flush() {
  if (flushTimer !== undefined) clearTimeout(flushTimer);
  flushTimer = undefined;
  if (!enabled) return;
  try {
    prune(Date.now());
    sessionSet(TRACE_KEY, JSON.stringify(entries));
  } catch {
    // not saved: the trail stays in memory
  }
}

/**
 * What was stored by an earlier page of this tab, checked entry by entry: stored text is not trusted either.
 * @returns {Entry[]}
 */
function restore() {
  try {
    const raw = sessionGet(TRACE_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      sessionRemove(TRACE_KEY);
      return [];
    }
    const now = Date.now();
    /** @type {Entry[]} */
    const out = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') continue;
      const { at, kind, text, api } = item;
      if (typeof at !== 'number' || !Number.isFinite(at) || now - at > TRACE_MAX_AGE_MS || at > now + 1000) continue;
      if (!STEP_KINDS.includes(kind) || typeof text !== 'string') continue;
      /** @type {Entry} */
      const entry = { at, kind, text: text.slice(0, TEXT_MAX) };
      if (kind === 'api') {
        if (api === null || typeof api !== 'object' || typeof api.method !== 'string' || typeof api.path !== 'string' || !Number.isInteger(api.status) || !Number.isInteger(api.ms)) continue;
        entry.api = { method: api.method, path: redactPath(pathOnly(api.path)), status: api.status, requestId: typeof api.requestId === 'string' ? api.requestId : '', ms: api.ms };
      }
      out.push(entry);
    }
    return out.slice(-TRACE_MAX);
  } catch {
    sessionRemove(TRACE_KEY);
    return [];
  }
}

// -------------------------------------------------------------------------------------------------------- public

/**
 * The steps so far, oldest first, as the report posts them: seconds before now, none older than ten minutes, at most 30.
 * @param {number} [now]
 * @returns {Step[]}
 */
export function traceSnapshot(now = Date.now()) {
  if (!enabled) return [];
  prune(now);
  return entries.map((e) => ({ t: Math.min(600, Math.max(0, Math.round((now - e.at) / 1000))), kind: e.kind, text: e.text, ...(e.api ? { api: { ...e.api } } : {}) }));
}

/** Is the trail being recorded? */
export const tracing = () => enabled;

/** Forget everything, in memory and in sessionStorage. Recording continues (a new person signed in, the same page). */
export function clearTrace() {
  if (flushTimer !== undefined) clearTimeout(flushTimer);
  flushTimer = undefined;
  entries = [];
  sessionRemove(TRACE_KEY);
}

/** Stop recording and forget everything (signed out, or the server has error reports off). */
export function stopTrace() {
  enabled = false;
  clearTrace();
}

/**
 * Called once the server has said whether error reports are on. With false nothing is recorded or mirrored and what an
 * earlier page stored is removed; with true the trail of this tab is picked up again and the current screen is the first step.
 * @param {boolean} on
 */
export function configureTrace(on) {
  if (!on) {
    stopTrace();
    return;
  }
  enabled = true;
  entries = restore();
  const route = routeNow();
  view = route.name;
  push('route', route.text);
}

/**
 * A sheet or drawer opened or closed, by its title when that is a sentence of the app.
 * @param {'open' | 'close'} action
 * @param {string} title
 */
export function traceSheet(action, title) {
  if (!enabled) return;
  push(action === 'open' ? 'sheet' : 'sheet-close', nameOf(title) ?? `sheet on ${view || 'app'}`);
}

/**
 * A finished request (api.js onApiEvent). A request that got no answer is not a step: the offline event says it better.
 * @param {import('./api.js').ApiEvent} event
 */
export function traceApi(event) {
  if (!enabled || event.failure !== null || event.status < 100) return;
  push('api', '', {
    method: event.method,
    path: redactPath(pathOnly(event.path)).slice(0, 120),
    status: event.status,
    requestId: event.rid ?? '',
    ms: Math.min(3_600_000, Math.max(0, Math.round(event.ms))),
  });
}

// ------------------------------------------------------------------------------------------------------ listeners

/** @param {(event: any) => void} fn */
const guarded = (fn) => (/** @type {any} */ event) => {
  if (!enabled || busy) return;
  try {
    fn(event);
  } catch {
    // never throws
  }
};

const onClick = guarded((event) => {
  const target = event.target;
  if (!isElement(target) || ignored(target)) return;
  const control = target.closest(CLICKABLE);
  if (control === null || isSecretField(control) || isEntryField(control)) return;
  // A click with no pointer (detail 0) is a key press on the control: Enter or Space.
  push(event.detail === 0 ? 'key' : 'tap', describe(control));
});

const onSubmit = guarded((event) => {
  const form = event.target;
  if (!isElement(form) || ignored(form)) return;
  const named = nameOf(form.getAttribute('aria-label')) ?? nameOf(form.querySelector('button[type="submit"]')?.textContent);
  push('submit', (named ?? `form on ${view || 'app'}`).slice(0, TEXT_MAX));
});

const onFieldChange = guarded((event) => {
  const field = event.target;
  if (!isElement(field) || ignored(field) || !isEntryField(field) || isSecretField(field)) return;
  push('field', describe(field));
});

const onHash = guarded(() => {
  const route = routeNow();
  view = route.name;
  push('route', route.text);
});

// flush() and push() already check the switch, swallow what they raise and ignore re-entry.
const onVisibility = () => {
  if (document.hidden) flush();
  else push('visible', '');
};

const onCsp = guarded((event) => {
  const directive = String(event.effectiveDirective ?? event.violatedDirective ?? '').split(' ')[0] ?? '';
  push('csp', /^[a-z-]{1,40}$/.test(directive) ? directive : '');
});

/**
 * Start listening. Safe to call more than once. Nothing is recorded until configureTrace(true).
 */
export function installTrace() {
  if (installedOn === document) return;
  installedOn = document;
  const options = { capture: true, passive: true };
  try {
    document.addEventListener('click', onClick, options);
    document.addEventListener('submit', onSubmit, options);
    document.addEventListener('input', onFieldChange, options);
    document.addEventListener('change', onFieldChange, options);
    document.addEventListener('visibilitychange', onVisibility, options);
    document.addEventListener('securitypolicyviolation', onCsp, options);
    window.addEventListener('hashchange', onHash, options);
    window.addEventListener('online', guarded(() => push('online', '')), options);
    window.addEventListener('offline', guarded(() => push('offline', '')), options);
    window.addEventListener('pagehide', () => flush(), options);
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('controllerchange', guarded(() => push('update', '')), options);
    }
  } catch {
    // a browser without these events simply records less
  }
}
