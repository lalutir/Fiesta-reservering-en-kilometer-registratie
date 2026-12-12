// The bug report of an error: what counts as a probable bug, when the person is asked, and what is posted.
//
// The false-positive rate is the main risk of this feature (a sheet over a normal failure, or noise on a public repository), so
// the rule is narrow and written down as a matrix (test/errorreport.test.ts pins every row):
//
//   offered      an uncaught exception or an unhandled rejection that has a frame of the app; an exception the shell caught while
//                drawing a screen; a request the SERVER answered with 500, 501 or 507; a 2xx answer of the server that is not
//                a JSON object.
//   trail only   502, 503, 504 and the other 5xx (a proxy or the server restarting); any answer without the server's own
//                X-Request-Id (Caddy, a captive portal, a test that fakes an answer).
//   never        400, 401, 403, 404, 409, 422, 429 (the app explains those in a Dutch sentence), no connection, a request that
//                was cancelled, ResizeObserver noise, "Script error." from another origin, a browser extension, an error
//                that began in the reporting code itself, and the report request.
//
// Who is asked, and how often: per person and per device a choice (Vraag eerst, Automatisch melden, Nooit; Account page); at
// most 3 offers per session; the same problem at most once in 10 minutes; never while a sheet is open (it waits at most a
// minute), never while the page is hidden or offline, never when signed out or when the server has the feature off. A failure
// inside this code is swallowed: it is never itself reported.
//
// The server decides what happens next (create an issue, add one comment, start a new issue after a closed one) and checks
// everything again (src/error-report.ts): nothing here is trusted by being run in the browser.
import { redactPath, normaliseMessage, parseFrames, scrubMessage } from '../shared/redact.js';
import { ApiError, REPORT_PATH, onApiEvent, post } from './api.js';
import { showReportSheet } from './errorsheet.js';
import { h } from './dom.js';
import { storageGet, storageSet } from './storage.js';
import { S } from './strings.js';
import { configureTrace, installTrace, screenOfSegment, stopTrace, traceApi, traceSnapshot } from './trace.js';
import { overlayOpen, segmented } from './ui.js';
import { isGithubLink } from './views/feedback.js';

export const MAX_OFFERS = 3;
/** The same problem is offered at most once in this long. */
export const REPEAT_MS = 10 * 60_000;
/** After a first problem, related ones that follow within this long are not offered again (a 500 and the screen error it causes). */
export const COALESCE_MS = 1500;
/** A problem that waited for an open sheet to close is dropped after this long. */
export const PENDING_MS = 60_000;
const RETRY_MS = 5000;
/** The request kinds the server knows. */
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
const OFFERABLE_STATUSES = [500, 501, 507];
/** Errors of the environment (a cancelled request, a blocked clipboard, a full disk): not a bug in the app. */
const ENVIRONMENT_ERRORS = new Set(['AbortError', 'NotAllowedError', 'SecurityError', 'QuotaExceededError', 'NetworkError', 'TimeoutError']);
const NETWORK_MESSAGE = /failed to fetch|networkerror|load failed|network request failed|network connection was lost|fetch failed/i;
/** The files of this feature: an error that begins in one of them is never reported (that would be the reporting reporting itself). */
const REPORTING_FILES = new Set(['errorreport.js', 'errorsheet.js', 'trace.js', 'tracelabels.js']);

/** @typedef {'error' | 'rejection' | 'shell' | 'api' | 'shape'} Kind */
/** @typedef {'ask' | 'auto' | 'never'} Mode */
/** @typedef {{ file: string, fn: string }} Frame */
/** @typedef {{ name: string, message: string, frames: Frame[] }} ErrorFacts */
/** @typedef {{ method: string, path: string, status: number, requestId: string, ms: number }} ApiFacts */
/** @typedef {{ viewport: string, standalone: boolean, online: boolean, cache: string }} Context */
/**
 * What happened, as it is kept until it is offered or sent. The steps are the trail at the moment it happened.
 * @typedef {object} Problem
 * @property {Kind} kind
 * @property {string} key what makes two of them "the same problem" in this session
 * @property {string} screen the name of the screen it happened on
 * @property {ErrorFacts} [error]
 * @property {ApiFacts} [api]
 * @property {import('./trace.js').Step[]} steps
 * @property {Context} context
 * @property {number} seen how many times this problem was seen this session
 */

// -------------------------------------------------------------------------------------------------- the person's choice

export const MODES = /** @type {const} */ (['ask', 'auto', 'never']);
export const modeKey = (/** @type {number} */ userId) => `car:errreport:${userId}`;

/**
 * @param {number} userId
 * @returns {Mode} what this device does for this person: ask first unless they chose otherwise
 */
export function readMode(userId) {
  const stored = storageGet(modeKey(userId));
  return stored === 'auto' || stored === 'never' ? stored : 'ask';
}

/**
 * @param {number} userId
 * @param {Mode} mode
 * @returns {boolean} false when the choice could not be kept
 */
export const saveMode = (userId, mode) => storageSet(modeKey(userId), mode);

// ------------------------------------------------------------------------------------------------------ classifying

/**
 * What an error is, when it is worth reporting: its class, its message (secrets and quoted values out) and the frames of
 * the app. Null for everything the matrix says is never a bug of ours.
 * @param {unknown} err
 * @param {'error' | 'rejection' | 'shell'} kind
 * @param {string} [origin] the address of the app, to tell its files from other scripts
 * @returns {ErrorFacts | null}
 */
export function describeError(err, kind, origin = typeof location === 'undefined' ? '' : location.origin) {
  if (err === null || typeof err !== 'object' || err instanceof ApiError) return null;
  const { name, message, stack } = /** @type {{ name?: unknown, message?: unknown, stack?: unknown }} */ (err);
  if (typeof name !== 'string' || typeof message !== 'string') return null;
  if (ENVIRONMENT_ERRORS.has(name) || NETWORK_MESSAGE.test(message)) return null;
  if (message === 'Script error.' || /ResizeObserver loop/i.test(message)) return null;
  const frames = parseFrames(typeof stack === 'string' ? stack : '', origin);
  if (frames.some((f) => f.kind === 'extension')) return null;
  const own = frames.filter((f) => f.kind === 'app');
  // An error that began in the code of this feature is never reported.
  const first = own[0];
  if (first !== undefined && REPORTING_FILES.has(first.file.split('/').pop() ?? '')) return null;
  // A script error with no frame of the app is somebody else's script (or a bug we cannot place): only the shell knows it was ours.
  if (kind !== 'shell' && own.length === 0) return null;
  return { name: name.slice(0, 80), message: scrubMessage(message, 200), frames: own.slice(0, 8).map(({ file, fn }) => ({ file, fn })) };
}

/**
 * Is a finished request a problem of the app, and which kind?
 * @param {import('./api.js').ApiEvent} event
 * @returns {'api' | 'shape' | null}
 */
export function classifyApi(event) {
  // The server's own answer only: no request id means a proxy, a captive portal, or a made-up answer.
  if (event.rid === null || event.failure !== null) return null;
  if (!METHODS.includes(event.method) || !event.path.startsWith('/api/') || event.path === REPORT_PATH) return null;
  if (event.shape) return event.status >= 200 && event.status < 300 && event.status !== 204 ? 'shape' : null;
  return OFFERABLE_STATUSES.includes(event.status) ? 'api' : null;
}

/** The name of the screen from the address. */
function screenNow() {
  const hash = typeof location === 'undefined' ? '' : (location.hash ?? '');
  const first = hash.replace(/^#/, '').split('?')[0]?.split('/').filter(Boolean)[0] ?? '';
  return screenOfSegment(first, 'unknown');
}

/** The first frame as a name for "the same bug". */
const frameKey = (/** @type {Frame | undefined} */ frame) => (frame ? `${frame.file}:${frame.fn.slice(frame.fn.lastIndexOf('.') + 1)}` : '');

/**
 * What the device is, as the report says it.
 * @returns {Context}
 */
function contextNow() {
  const width = typeof window === 'undefined' ? 0 : Number(window.innerWidth);
  const standalone = (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)')?.matches === true) || (typeof navigator !== 'undefined' && /** @type {{ standalone?: boolean }} */ (navigator).standalone === true);
  return {
    viewport: !(width > 0) ? 'unknown' : width < 768 ? 'phone' : width < 1024 ? 'tablet' : 'desktop',
    standalone,
    online: typeof navigator === 'undefined' || navigator.onLine !== false,
    cache: state.cache,
  };
}

/**
 * @param {Kind} kind
 * @param {{ error?: ErrorFacts, api?: ApiFacts }} facts
 * @returns {Problem}
 */
function makeProblem(kind, facts) {
  const screen = screenNow();
  const key = facts.api
    ? [kind, facts.api.method, facts.api.path.replace(/\/\d+(?=\/|$)/g, '/:id'), facts.api.status].join('|')
    : [kind, facts.error?.name, normaliseMessage(facts.error?.message ?? ''), frameKey(facts.error?.frames[0]), screen].join('|');
  return { kind, key, screen, ...facts, steps: traceSnapshot(), context: contextNow(), seen: 1 };
}

// ------------------------------------------------------------------------------------------------------------ state

const state = {
  /** Signed in, and the server has error reports on. */
  active: false,
  /** @type {import('./api.js').App | null} */
  app: null,
  offers: 0,
  /** @type {Map<string, number>} when each problem was last offered */
  lastOffered: new Map(),
  /** @type {Map<string, number>} how often each problem was seen */
  seen: new Map(),
  /** @type {{ problem: Problem, until: number } | null} */
  pending: null,
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  coalescing: undefined,
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  retry: undefined,
  /** The name of the cache of the service worker ("car-static-v14"), found once. */
  cache: '',
};
/** @type {WeakMap<object, Problem>} the problems the shell can still offer a button for */
const shellProblems = new WeakMap();
/** @type {Map<string, Problem>} the last few failed requests, by request id, for the shell's button */
const apiProblems = new Map();
/** The api observers are added once (api.js lives as long as the page); the window listeners once per window. */
let hooked = false;
/** @type {object | null} */
let listenedOn = null;

/** @returns {Mode} */
const modeNow = () => (state.app ? readMode(state.app.session.user.id) : 'ask');

// ------------------------------------------------------------------------------------------------ the payload

/**
 * The report as it is posted, and as the sheet shows it. `omitted` are the indexes of steps the person left out.
 * @param {Problem} problem
 * @param {ReadonlySet<number>} [omitted]
 * @param {string} [note]
 */
export function buildPayload(problem, omitted = new Set(), note = '') {
  return {
    kind: problem.kind,
    screen: problem.screen,
    ...(problem.error ? { error: { name: problem.error.name, message: problem.error.message, frames: problem.error.frames.map((f) => ({ file: f.file, fn: f.fn })) } } : {}),
    ...(problem.api ? { api: { ...problem.api, path: redactPath(problem.api.path) } } : {}),
    steps: problem.steps.filter((_, i) => !omitted.has(i)).map((s) => ({ t: s.t, kind: s.kind, ...(s.text ? { text: s.text } : {}), ...(s.api ? { api: s.api } : {}) })),
    context: problem.context,
    seen: Math.min(99, Math.max(1, problem.seen)),
    note,
  };
}

/**
 * Tell the person it was sent, with a link to the issue when there is one.
 * @param {import('./api.js').App} app
 * @param {{ url?: unknown, duplicate?: boolean, action?: string }} sent
 */
function toastSent(app, sent) {
  const message = sent.duplicate ? S.errorReport.sentBefore : sent.action === 'commented' ? S.errorReport.sentAgain : S.errorReport.sent;
  const link = isGithubLink(sent.url) ? sent.url : null;
  app.toast(message, false, link ? { label: S.errorReport.view, run: () => void window.open(link, '_blank', 'noopener,noreferrer') } : undefined);
}

/** Automatic mode: no sheet. It tells the person afterwards, and says nothing at all when it fails (no retry loop either). */
async function sendAuto(/** @type {Problem} */ problem) {
  const app = state.app;
  if (!app) return;
  try {
    const sent = await post(REPORT_PATH, buildPayload(problem));
    toastSent(app, sent);
  } catch {
    // silent: the person did not ask for this, and a failure of the reporting is never itself reported
  }
}

/**
 * Open the sheet for a problem.
 * @param {Problem} problem
 */
export function openReport(problem) {
  const app = state.app;
  if (!app || !state.active) return;
  // One report sheet at a time: the offer and the button of the error state can come within a second of each other.
  if (document.querySelector('dialog[data-trace="off"]') !== null) return;
  showReportSheet({
    problem,
    payloadOf: (omitted, note) => buildPayload(problem, omitted, note),
    send: async (payload) => {
      const sent = await post(REPORT_PATH, payload);
      toastSent(app, sent);
    },
  });
}

// ---------------------------------------------------------------------------------------------------- the offering

function clearTimers() {
  clearTimeout(state.coalescing);
  clearTimeout(state.retry);
  state.coalescing = undefined;
  state.retry = undefined;
}

/** Give a problem to the person: a sheet, or the automatic send. */
function offerNow(/** @type {Problem} */ problem) {
  const mode = modeNow();
  if (!state.active || mode === 'never') return;
  state.offers++;
  state.lastOffered.set(problem.key, Date.now());
  if (mode === 'auto') void sendAuto(problem);
  else openReport(problem);
}

/** A sheet is open: try again in a few seconds, for at most a minute, with one problem in line (a newer one replaces it). */
function postpone(/** @type {Problem} */ problem) {
  state.pending = { problem, until: Date.now() + PENDING_MS };
  if (state.retry !== undefined) return;
  const tick = () => {
    state.retry = undefined;
    const waiting = state.pending;
    if (!waiting || !state.active) return;
    if (Date.now() > waiting.until) {
      state.pending = null;
      return;
    }
    if (overlayOpen()) {
      state.retry = setTimeout(tick, RETRY_MS);
      return;
    }
    state.pending = null;
    deliver(waiting.problem);
  };
  state.retry = setTimeout(tick, RETRY_MS);
}

function deliver(/** @type {Problem} */ problem) {
  if (!state.active) return;
  // Hidden or offline: nobody is looking, or the report could not leave. The problem is dropped, not queued.
  if (document.hidden || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  if (overlayOpen()) postpone(problem);
  else offerNow(problem);
}

/**
 * A problem was seen. It is offered when the rules allow: not in "Nooit", not more than 3 times a session, not the same one
 * within 10 minutes, and not while a sheet is open. Several problems that follow each other within a second and a half
 * (a failed request and the screen error it causes) are one: the first is offered.
 * @param {Problem} problem
 */
function consider(problem) {
  try {
    if (!state.active || !state.app || modeNow() === 'never') return;
    const times = Math.min(99, (state.seen.get(problem.key) ?? 0) + 1);
    if (state.seen.size > 50) state.seen.clear();
    state.seen.set(problem.key, times);
    problem.seen = times;
    const last = state.lastOffered.get(problem.key);
    if (last !== undefined && Date.now() - last < REPEAT_MS) return;
    if (state.offers >= MAX_OFFERS || state.coalescing !== undefined) return;
    state.coalescing = setTimeout(() => {
      state.coalescing = undefined;
      try {
        deliver(problem);
      } catch {
        // never reported
      }
    }, COALESCE_MS);
  } catch {
    // never reported
  }
}

// ---------------------------------------------------------------------------------------------------- the sources

/** @param {{ error?: unknown, reason?: unknown }} event */
function fromWindow(event, /** @type {'error' | 'rejection'} */ kind) {
  try {
    if (!state.active) return;
    const facts = describeError(kind === 'error' ? event.error : event.reason, kind);
    if (facts) consider(makeProblem(kind, { error: facts }));
  } catch {
    // never reported
  }
}

/** @param {import('./api.js').ApiEvent} event */
function fromApi(event) {
  try {
    if (!state.active) return;
    const kind = classifyApi(event);
    if (kind === null || event.rid === null) return;
    const problem = makeProblem(kind, { api: { method: event.method, path: redactPath(event.path).slice(0, 120), status: event.status, requestId: event.rid, ms: Math.min(3_600_000, Math.max(0, Math.round(event.ms))) } });
    apiProblems.set(event.rid, problem);
    if (apiProblems.size > 10) apiProblems.delete(/** @type {string} */ (apiProblems.keys().next().value));
    consider(problem);
  } catch {
    // never reported
  }
}

/**
 * The shell caught an error while drawing a screen. Returns the problem the error state can offer a button for (Meld dit
 * probleem), or null when there is nothing to report or the person chose Nooit. A failed request that the server answered
 * with a 5xx was already considered when the answer came in; here it only finds its problem again.
 * @param {unknown} err
 * @returns {Problem | null}
 */
export function reportShellError(err) {
  try {
    if (!state.active || modeNow() === 'never') return null;
    if (err instanceof ApiError) return err.requestId === null ? null : (apiProblems.get(err.requestId) ?? null);
    const known = shellProblems.get(/** @type {object} */ (err));
    if (known) return known;
    const facts = describeError(err, 'shell');
    if (!facts) return null;
    const problem = makeProblem('shell', { error: facts });
    shellProblems.set(/** @type {object} */ (err), problem);
    consider(problem);
    return problem;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------------ the switches

/** Start listening. Safe to call again. Nothing is recorded or offered until configureErrorReporting() has run. */
export function installErrorReporting() {
  installTrace();
  if (!hooked) {
    hooked = true;
    // The trail first, then the reporter: when the reporter looks at the trail the failed request is in it.
    onApiEvent(traceApi);
    onApiEvent(fromApi);
  }
  if (listenedOn === window) return;
  listenedOn = window;
  try {
    window.addEventListener('error', (event) => fromWindow(event, 'error'));
    window.addEventListener('unhandledrejection', (event) => fromWindow(event, 'rejection'));
  } catch {
    // no window events: nothing is reported
  }
}

/** The name of the cache of this version of the app, for the report ("car-static-v14"); '' when there is none. */
async function lookUpCache() {
  try {
    const keys = await caches.keys();
    const names = keys.filter((k) => /^car-static-v\d{1,4}$/.test(k)).sort((a, b) => Number(a.slice(12)) - Number(b.slice(12)));
    state.cache = names[names.length - 1] ?? '';
  } catch {
    state.cache = '';
  }
}

/**
 * The person is signed in and the server has said whether error reports are on (session.errorReports).
 * @param {import('./api.js').App} app
 */
export function configureErrorReporting(app) {
  clearTimers();
  state.pending = null;
  state.offers = 0;
  state.lastOffered.clear();
  state.seen.clear();
  apiProblems.clear();
  state.app = app;
  state.active = app.session.errorReports === true;
  configureTrace(state.active);
  if (state.active) void lookUpCache();
}

/** Signed out (or the person was signed out): nothing is recorded, offered or kept. */
export function stopErrorReporting() {
  clearTimers();
  state.active = false;
  state.app = null;
  state.pending = null;
  apiProblems.clear();
  stopTrace();
}

// ----------------------------------------------------------------------------------------------------- the Account card

/**
 * The choice of what the app does with an error, and what a report holds and never holds. Null when the server has the
 * feature off (then nothing is offered, so there is nothing to choose).
 * @param {import('./api.js').App} app
 * @returns {HTMLElement | null}
 */
export function reportModeCard(app) {
  if (app.session.errorReports !== true) return null;
  const M = S.errorReport.mode;
  const userId = app.session.user.id;
  const hint = h('p', { class: 'hint', text: M.hints[readMode(userId)] });
  const control = segmented({
    label: M.label,
    value: readMode(userId),
    options: MODES.map((value) => ({ value, label: M[value] })),
    onChange: (value) => {
      const mode = value === 'auto' || value === 'never' ? value : 'ask';
      if (!saveMode(userId, mode)) app.toast(M.notSaved, true);
      else app.toast(M.saved);
      hint.textContent = M.hints[mode];
    },
  });
  return h('section', { class: 'card error-report-card' }, [
    h('h3', { text: M.title }),
    h('p', { text: M.intro }),
    control.el,
    hint,
    h('h4', { text: M.collectsTitle }),
    h('ul', { class: 'notify-list' }, M.collects.map((text) => h('li', { text }))),
    h('h4', { text: M.neverTitle }),
    h('ul', { class: 'notify-list' }, M.neverItems.map((text) => h('li', { text }))),
  ]);
}

