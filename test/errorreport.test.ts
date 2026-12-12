// When the app offers a bug report, and when it never does (public/errorreport.js). The false-positive rate is the main risk of
// this feature, so the trigger matrix is a table here, row by row, and the offer rules (how often, how soon, how quietly) are
// driven through the real window events and the real request layer with the timers under the test's control.
// The sheet itself is in test/errorsheet.test.ts; what the server does with a report is in test/error-report.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApiError, REPORT_PATH, get } from '../public/api.js';
import { MAX_OFFERS, MODES, PENDING_MS, COALESCE_MS, REPEAT_MS, buildPayload, classifyApi, configureErrorReporting, describeError, installErrorReporting, modeKey, openReport, readMode, reportModeCard, reportShellError, saveMode, stopErrorReporting } from '../public/errorreport.js';
import { S } from '../public/strings.js';
import { sheet as makeSheet, errorState } from '../public/ui.js';
import { ADMIN, ANNA, BEN, NOW, Reply, all, byText, makeApp, one, refuse, until, win, withClient, type FakeDom, type FakeElement, type Routes } from './fake-dom.ts';
import type { ApiEvent } from '../public/api.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://car.example';
const RID = '0123456789ab';
const ISSUE = 'https://github.com/acme/car-app/issues/5';
const sent = (over: Record<string, unknown> = {}) => new Reply({ ok: true, number: 5, url: ISSUE, action: 'created', ...over }, 201);

/** An error the way a browser makes one: a class, a message and a stack with frames of this app. */
function appError(message: string, file = 'views/usage.js', fn = 'render', name = 'TypeError'): Error {
  return Object.assign(new Error(message), { name, stack: `${name}: ${message}\n    at ${fn} (${ORIGIN}/${file}:10:5)\n    at run (${ORIGIN}/app.js:99:1)` });
}
/** The same for Firefox and Safari ("fn@url:line:column"). */
const firefoxError = (message: string) => Object.assign(new Error(message), { name: 'TypeError', stack: `render@${ORIGIN}/views/usage.js:10:5\nrun@${ORIGIN}/app.js:99:1` });

function event(over: Partial<ApiEvent> = {}): ApiEvent {
  return { method: 'GET', path: '/api/things', status: 500, rid: RID, ms: 5, failure: null, shape: false, ...over };
}

// ----------------------------------------------------------------------------------------------- the harness

interface Rig {
  dom: FakeDom;
  tick: (ms: number) => void;
  posts: () => Array<Record<string, unknown>>;
  toasts: ReturnType<typeof makeApp>['toasts'];
  /** An uncaught error of the page. */
  fail: (err: unknown) => void;
  reject: (reason: unknown) => void;
  /** The report sheets that are open now. */
  sheets: () => FakeElement[];
  /** Let the coalescing delay pass: what is going to be offered, is. */
  settle: () => void;
  routes: Routes;
}

async function reporting(
  opts: { errorReports?: boolean; mode?: 'ask' | 'auto' | 'never'; routes?: Routes; me?: typeof ANNA; hash?: string; prepare?: () => (() => void) | void },
  fn: (rig: Rig) => Promise<void>,
): Promise<void> {
  const routes: Routes = { 'POST /api/feedback/error': () => sent(), ...(opts.routes ?? {}) };
  await withClient({ now: NOW, routes }, async ({ dom, api, tick }) => {
    const g = globalThis as Record<string, unknown>;
    const before = Object.getOwnPropertyDescriptor(g, 'location');
    Object.defineProperty(g, 'location', { value: { hash: opts.hash ?? '#/usage', origin: ORIGIN }, configurable: true, writable: true });
    const me = opts.me ?? ANNA;
    const t = makeApp(me, [ANNA, BEN, ADMIN], { errorReports: opts.errorReports ?? true });
    if (opts.mode) dom.storage.data.set(modeKey(me.id), opts.mode);
    // What the page has before the reporting starts (a test of the facts it looks up when it starts); the returned function puts it back.
    const undo = opts.prepare?.();
    stopErrorReporting();
    installErrorReporting();
    configureErrorReporting(t.app);
    try {
      await fn({
        dom,
        tick,
        posts: () => api.calls.filter((c) => c.path === REPORT_PATH).map((c) => c.body as Record<string, unknown>),
        toasts: t.toasts,
        fail: (err) => dom.window.emit('error', { error: err }),
        reject: (reason) => dom.window.emit('unhandledrejection', { reason }),
        sheets: () => dom.body.querySelectorAll('dialog[data-trace="off"]'),
        settle: () => tick(COALESCE_MS),
        routes,
      });
    } finally {
      stopErrorReporting();
      if (undo) undo();
      if (before) Object.defineProperty(g, 'location', before);
      else delete g['location'];
    }
  });
}

const closeAll = (dom: FakeDom) => dom.body.querySelectorAll('dialog').forEach((d) => d.close());

// ------------------------------------------------------------------------------- the matrix: errors of the page

test('describeError: an uncaught error with a frame of the app is a probable bug; Chrome and Firefox stacks are both read', () => {
  const chrome = describeError(appError('x is not a function'), 'error', ORIGIN);
  assert.deepEqual(chrome, { name: 'TypeError', message: 'x is not a function', frames: [{ file: 'views/usage.js', fn: 'render' }, { file: 'app.js', fn: 'run' }] });
  const firefox = describeError(firefoxError('x is not a function'), 'rejection', ORIGIN);
  assert.deepEqual(firefox?.frames, chrome?.frames);
});

test('describeError: what is never a bug of the app is null', () => {
  const never: Array<[string, unknown]> = [
    ['a string', 'boom'],
    ['null', null],
    ['undefined', undefined],
    ['an ApiError (the app explains those)', new ApiError(500, 'internal', 'x')],
    ['an object without a name', { message: 'x', stack: '' }],
    ['Script error. from another origin', Object.assign(new Error('Script error.'), { stack: '' })],
    ['ResizeObserver noise', appError('ResizeObserver loop completed with undelivered notifications.', 'views/agenda.js')],
    ['a browser extension', Object.assign(new Error('x'), { name: 'TypeError', stack: `TypeError: x\n    at f (chrome-extension://abcdef/content.js:1:1)\n    at render (${ORIGIN}/views/usage.js:1:1)` })],
    ['an error of a script of somebody else', Object.assign(new Error('x'), { name: 'TypeError', stack: 'TypeError: x\n    at f (https://ads.example/x.js:1:1)' })],
    ['a stack without any frame (not placeable)', Object.assign(new Error('x'), { name: 'TypeError', stack: 'TypeError: x' })],
    ['a failed fetch', Object.assign(new Error('Failed to fetch'), { name: 'TypeError', stack: `TypeError: Failed to fetch\n    at get (${ORIGIN}/api.js:1:1)` })],
    ['Load failed (Safari)', appError('Load failed')],
    ['NetworkError (Firefox)', appError('NetworkError when attempting to fetch resource.')],
    ['a cancelled request', appError('The user aborted a request.', 'api.js', 'get', 'AbortError')],
    ['a blocked clipboard', appError('Write permission denied.', 'views/feedback.js', 'copy', 'NotAllowedError')],
    ['a full disk', appError('The quota has been exceeded.', 'storage.js', 'set', 'QuotaExceededError')],
    ['a security error', appError('The operation is insecure.', 'storage.js', 'set', 'SecurityError')],
    ['an error that began in the reporting code', appError('x', 'errorreport.js', 'consider')],
    ['an error that began in the report sheet', appError('x', 'errorsheet.js', 'showReportSheet')],
    ['an error that began in the trail', appError('x', 'trace.js', 'push')],
    ['an error that began in the label policy', appError('x', 'tracelabels.js', 'buildPolicy')],
  ];
  for (const [what, err] of never) assert.equal(describeError(err, 'error', ORIGIN), null, what);
});

test('describeError: the shell knows it was the app, so a caught error without a frame is still a bug; the message is scrubbed and capped', () => {
  const plain = Object.assign(new Error('Cannot read properties of undefined (reading \'name\')'), { name: 'TypeError', stack: 'TypeError: x' });
  assert.deepEqual(describeError(plain, 'shell', ORIGIN)?.frames, []);
  assert.equal(describeError(plain, 'error', ORIGIN), null);
  const secret = `pat_${'A'.repeat(43)}`;
  const leaky = appError(`bad "Zorro Zuidema" with ${secret} and Bearer abcdefghijklmnop for anna@example.org ${'y'.repeat(500)}`);
  const facts = describeError(leaky, 'error', ORIGIN);
  assert.ok(facts);
  assert.ok(facts.message.length <= 200);
  for (const never of ['Zorro Zuidema', secret, 'anna@example.org', 'abcdefghijklmnop']) assert.ok(!facts.message.includes(never), never);
  const deep = Object.assign(new Error('x'), { name: 'TypeError', stack: `TypeError: x\n${Array.from({ length: 30 }, (_, i) => `    at f${i} (${ORIGIN}/app.js:1:1)`).join('\n')}` });
  assert.equal(describeError(deep, 'error', ORIGIN)?.frames.length, 8, 'at most 8 frames');
});

// ---------------------------------------------------------------------------------- the matrix: answers of the server

test('classifyApi: only the server\'s own 500, 501 or 507, or a wrong shape of a 2xx, is a probable bug; everything else is never offered', () => {
  const offered: Array<Partial<ApiEvent>> = [{ status: 500 }, { status: 501 }, { status: 507 }, { status: 200, shape: true }, { status: 201, shape: true, method: 'POST' }];
  for (const over of offered) assert.ok(classifyApi(event(over)), JSON.stringify(over));
  assert.equal(classifyApi(event({ status: 500 })), 'api');
  assert.equal(classifyApi(event({ status: 200, shape: true })), 'shape');
  const never: Array<[string, Partial<ApiEvent>]> = [
    ['500 without the server\'s request id (Caddy, a captive portal, a test fake)', { rid: null }],
    ['502', { status: 502 }],
    ['503', { status: 503 }],
    ['504', { status: 504 }],
    ['505', { status: 505 }],
    ['508', { status: 508 }],
    ['400', { status: 400 }],
    ['401', { status: 401 }],
    ['403', { status: 403 }],
    ['404', { status: 404 }],
    ['409', { status: 409 }],
    ['413', { status: 413 }],
    ['422', { status: 422 }],
    ['429', { status: 429 }],
    ['no connection', { status: 0, rid: null, failure: 'network' }],
    ['a cancelled request', { status: 0, rid: null, failure: 'aborted' }],
    ['a body that could not be read', { status: 200, failure: 'network', shape: true }],
    ['a wrong shape without the request id', { status: 200, rid: null, shape: true }],
    ['a wrong shape that is not a 2xx', { status: 404, shape: true }],
    ['a 204 that claims a wrong shape', { status: 204, shape: true }],
    ['a 200 that is fine', { status: 200 }],
    ['a path outside the API', { path: '/something' }],
    ['the report request itself', { path: REPORT_PATH, method: 'POST' }],
    ['a method the server does not know', { method: 'TRACE' }],
  ];
  for (const [what, over] of never) assert.equal(classifyApi(event(over)), null, what);
});

// ------------------------------------------------------------------------------------------ the offers (ask mode)

test('an uncaught error with a frame of the app opens the sheet after a moment; an unhandled rejection too', () =>
  reporting({}, async ({ dom, fail, reject, settle, sheets }) => {
    fail(appError('x is not a function'));
    assert.equal(sheets().length, 0, 'not at once: related problems are one');
    settle();
    assert.equal(sheets().length, 1);
    assert.equal(one(sheets()[0], '.sheet-title').textContent, S.errorReport.title);
    closeAll(dom);
    reject(appError('promise failed', 'views/car.js', 'load'));
    settle();
    assert.equal(sheets().length, 1);
  }));

test('what is never a bug opens nothing: errors of the environment, other scripts, extensions and the reporting itself', () =>
  reporting({}, async ({ fail, reject, settle, sheets, posts }) => {
    fail('boom');
    fail(null);
    fail(Object.assign(new Error('Script error.'), { stack: '' }));
    fail(appError('ResizeObserver loop limit exceeded'));
    reject(new ApiError(404, 'not_found', 'x'));
    reject(appError('Failed to fetch', 'api.js', 'get'));
    reject(appError('x', 'errorreport.js', 'consider'));
    settle();
    assert.equal(sheets().length, 0);
    assert.deepEqual(posts(), []);
  }));

test('a server error (500 with the server\'s own request id) and a wrong shape open the sheet; the same answers without that id do not', () => {
  const routes: Routes = {
    'GET /api/boom': () => new Reply({ error: { code: 'internal', message: 'x' } }, 500, { 'X-Request-Id': RID }),
    'GET /api/boom-no-id': () => new Reply({ error: { code: 'internal', message: 'x' } }, 500),
    'GET /api/shape': () => new Reply('not an object', 200, { 'X-Request-Id': RID }),
    'GET /api/shape-no-id': () => new Reply('not an object', 200),
  };
  return reporting({ routes }, async ({ dom, settle, sheets }) => {
    await get('/api/boom-no-id').catch(() => null);
    await get('/api/shape-no-id').catch(() => null);
    settle();
    assert.equal(sheets().length, 0, 'no id: a proxy, a captive portal or a fake');
    await get('/api/boom').catch(() => null);
    settle();
    assert.equal(sheets().length, 1);
    assert.match(sheets()[0]?.textContent ?? '', new RegExp(S.errorReport.what.api.replace('.', '\\.')));
    closeAll(dom);
    await get('/api/shape').catch(() => null);
    settle();
    assert.equal(sheets().length, 1);
    assert.match(sheets()[0]?.textContent ?? '', new RegExp(S.errorReport.what.shape.slice(0, 20)));
  });
});

test('answers the app explains, gateway errors and a lost connection are never offered; a gateway error is counted in the trail only', () => {
  const answerWith = (status: number) => () => new Reply({ error: { code: 'x', message: 'x' } }, status, { 'X-Request-Id': RID });
  const routes: Routes = Object.fromEntries([400, 401, 403, 404, 409, 413, 422, 429, 502, 503, 504, 505].map((s) => [`GET /api/s${s}`, answerWith(s)]));
  return reporting({ routes }, async ({ dom, settle, sheets }) => {
    for (const s of [400, 401, 403, 404, 409, 413, 422, 429, 502, 503, 504, 505]) await get(`/api/s${s}`).catch(() => null);
    (globalThis as Record<string, unknown>)['fetch'] = async () => {
      throw new TypeError('Failed to fetch');
    };
    await get('/api/offline').catch(() => null);
    settle();
    assert.equal(sheets().length, 0);
    assert.equal(dom.dialogs.length, 0);
  });
});

test('the trail of the moment is in the problem: a gateway error before the bug is one of its steps', () => {
  const routes: Routes = {
    'GET /api/gateway': () => new Reply({ error: { code: 'x', message: 'x' } }, 502, { 'X-Request-Id': RID }),
    'GET /api/boom': () => new Reply({ error: { code: 'internal', message: 'x' } }, 500, { 'X-Request-Id': 'abcdefabcdef' }),
  };
  return reporting({ routes }, async ({ settle, sheets }) => {
    await get('/api/gateway').catch(() => null);
    await get('/api/boom').catch(() => null);
    settle();
    const text = sheets()[0]?.textContent ?? '';
    assert.ok(text.includes('GET /api/gateway'), 'the earlier answer is a step');
    assert.ok(text.includes('502'));
    assert.ok(text.includes('abcdefabcdef'), 'and the request id of the failed call is in the details');
  });
});

// ------------------------------------------------------------------------------------------------ the offer rules

test('at most 3 offers per session, and the same problem only once in ten minutes', () =>
  reporting({}, async ({ dom, tick, fail, settle, sheets }) => {
    const distinct = ['alpha failed', 'beta broke', 'gamma crashed', 'delta died'];
    for (const [i, message] of distinct.entries()) {
      fail(appError(message, `views/v${'abcd'[i]}.js`));
      settle();
      assert.equal(sheets().length, i < MAX_OFFERS ? 1 : 0, `problem ${i + 1}`);
      closeAll(dom);
    }
    assert.equal(MAX_OFFERS, 3);
    tick(REPEAT_MS + 1);
    fail(appError('alpha failed', 'views/va.js'));
    settle();
    assert.equal(sheets().length, 0, 'three offers are all there are, however long ago the first was');
  }));

test('the same problem is not offered again within ten minutes, and is when the ten minutes have passed', () =>
  reporting({}, async ({ dom, tick, fail, settle, sheets }) => {
    fail(appError('same bug'));
    settle();
    assert.equal(sheets().length, 1);
    closeAll(dom);
    for (let i = 0; i < 3; i++) {
      tick(60_000);
      fail(appError('same bug'));
      settle();
    }
    assert.equal(sheets().length, 0, 'a few minutes later it is the same problem');
    tick(REPEAT_MS);
    fail(appError('same bug'));
    settle();
    assert.equal(sheets().length, 1);
    assert.match(sheets()[0]?.textContent ?? '', /5/, 'and it says how often it was seen');
  }));

test('problems that follow each other within a second and a half are one: the first is offered', () =>
  reporting({}, async ({ fail, settle, sheets, posts, dom }) => {
    fail(appError('first bug', 'views/a.js'));
    fail(appError('second bug', 'views/b.js'));
    settle();
    assert.equal(sheets().length, 1);
    assert.match(sheets()[0]?.textContent ?? '', /views\/a\.js/);
    assert.doesNotMatch(sheets()[0]?.textContent ?? '', /views\/b\.js/);
    closeAll(dom);
    assert.deepEqual(posts(), []);
  }));

test('never while another sheet is open: it waits for the sheet, and is dropped after a minute', () =>
  reporting({}, async ({ dom, tick, fail, settle, sheets }) => {
    const other = makeSheet({ title: 'Iets anders', body: 'x' });
    other.open();
    fail(appError('waits for the sheet'));
    settle();
    assert.equal(sheets().length, 0);
    tick(4000);
    assert.equal(sheets().length, 0, 'still open');
    other.close();
    tick(5000);
    assert.equal(sheets().length, 1, 'offered as soon as the other sheet is gone');
    closeAll(dom);

    const second = makeSheet({ title: 'Nog iets', body: 'x' });
    second.open();
    fail(appError('waits too long'));
    settle();
    for (let waited = 0; waited <= PENDING_MS; waited += 5000) tick(5000);
    second.close();
    tick(10_000);
    assert.equal(sheets().length, 0, 'a minute later nobody remembers it');
  }));

// The tests above take their times from the exported constants. These say them in plain numbers, so that a changed value is noticed.
test('the offer rules in plain time: 1.5 seconds to gather problems, ten minutes before the same one again', () =>
  reporting({}, async ({ dom, tick, fail, sheets }) => {
    fail(appError('timing bug', 'views/t1.js'));
    tick(1499);
    assert.equal(sheets().length, 0, 'not yet after 1.499 seconds');
    tick(1);
    assert.equal(sheets().length, 1, 'there after 1.5 seconds');
    closeAll(dom);
    tick(10 * 60_000 - 1);
    fail(appError('timing bug', 'views/t1.js'));
    tick(1500);
    assert.equal(sheets().length, 0, 'a millisecond short of ten minutes it is still the same problem');
    fail(appError('timing bug', 'views/t1.js'));
    tick(1500);
    assert.equal(sheets().length, 1, 'ten minutes after the offer it is heard again');
  }));

test('a sheet that is open for 50 seconds does not cost the offer, one that is open for over a minute does', () =>
  reporting({}, async ({ dom, tick, fail, settle, sheets }) => {
    const first = makeSheet({ title: 'Iets anders', body: 'x' });
    first.open();
    fail(appError('waits fifty seconds', 'views/w1.js'));
    settle();
    tick(50_000);
    assert.equal(sheets().length, 0, 'still waiting');
    first.close();
    tick(5000);
    assert.equal(sheets().length, 1, 'offered once the sheet was gone');
    closeAll(dom);
    // Another problem, so that the ten-minute rule is not what is being looked at.
    const second = makeSheet({ title: 'Nog iets', body: 'x' });
    second.open();
    fail(appError('waits over a minute', 'views/w2.js'));
    settle();
    tick(70_000);
    second.close();
    tick(10_000);
    assert.equal(sheets().length, 0, 'after more than a minute nobody remembers it');
  }));

test('Nooit chosen in the moment between the error and the offer: nothing is offered (the choice is read again when the offer is made)', () =>
  reporting({ mode: 'ask' }, async ({ tick, fail, settle, sheets, posts }) => {
    fail(appError('about to be offered'));
    tick(500);
    assert.equal(saveMode(ANNA.id, 'never'), true);
    settle();
    assert.equal(sheets().length, 0);
    assert.deepEqual(posts(), []);
  }));

test('the facts of the device in a report: the size class by width, installed or in a tab, and whether the phone is online', () =>
  reporting({}, async ({ dom }) => {
    const g = globalThis as Record<string, unknown>;
    const win = g['window'] as { innerWidth?: number };
    const navigatorBefore = Object.getOwnPropertyDescriptor(g, 'navigator');
    let n = 0;
    const facts = () => reportShellError(appError(`device probe ${n}`, `views/p${n++}.js`))?.context;
    const setNavigator = (value: Record<string, unknown>) => Object.defineProperty(g, 'navigator', { value, configurable: true, writable: true });
    try {
      for (const [width, viewport] of [[undefined, 'unknown'], [0, 'unknown'], [320, 'phone'], [767, 'phone'], [768, 'tablet'], [1023, 'tablet'], [1024, 'desktop'], [1920, 'desktop']] as const) {
        win.innerWidth = width;
        assert.equal(facts()?.viewport, viewport, `width ${width}`);
      }
      win.innerWidth = 390;
      setNavigator({ onLine: true });
      assert.deepEqual(facts(), { viewport: 'phone', standalone: false, online: true, cache: '' }, 'a tab on a phone that is online');
      dom.window.setMedia('(display-mode: standalone)', true);
      assert.equal(facts()?.standalone, true, 'installed, as the display mode says');
      dom.window.setMedia('(display-mode: standalone)', false);
      setNavigator({ onLine: true, standalone: true });
      assert.equal(facts()?.standalone, true, 'installed, as Safari on iOS says');
      setNavigator({ onLine: true, standalone: false });
      assert.equal(facts()?.standalone, false);
      setNavigator({ onLine: false });
      assert.equal(facts()?.online, false, 'the phone says it is offline');
      setNavigator({});
      assert.equal(facts()?.online, true, 'a browser that does not say is taken as online');
    } finally {
      win.innerWidth = undefined;
      if (navigatorBefore) Object.defineProperty(g, 'navigator', navigatorBefore);
      else delete g['navigator'];
    }
  }));

test('the cache of this version of the app is the highest car-static-v number the browser has, by number, and none when it has none or cannot say', async () => {
  const g = globalThis as Record<string, unknown>;
  const cases: Array<[string, unknown, string]> = [
    ['the newest by number, not by letters', { keys: async () => ['workbox-precache', 'car-static-v9', 'car-static-v14', 'car-static-v2', 'car-static-vx', 'car-static-v123456'] }, 'car-static-v14'],
    ['a single one', { keys: async () => ['car-static-v3'] }, 'car-static-v3'],
    ['none of the app\'s own', { keys: async () => ['other', 'car-static'] }, ''],
    ['the browser refuses to say', { keys: async () => Promise.reject(new Error('denied')) }, ''],
    ['no cache storage at all', undefined, ''],
  ];
  for (const [label, caches, expected] of cases) {
    await reporting(
      {
        prepare: () => {
          if (caches === undefined) delete g['caches'];
          else g['caches'] = caches;
          return () => void delete g['caches'];
        },
      },
      async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(reportShellError(appError(`cache probe ${label}`))?.context.cache, expected, label);
      },
    );
  }
});

test('one problem waits in line: a newer one takes its place', () =>
  reporting({}, async ({ tick, fail, settle, sheets }) => {
    const other = makeSheet({ title: 'Iets anders', body: 'x' });
    other.open();
    fail(appError('older bug', 'views/old.js'));
    settle();
    tick(2000);
    fail(appError('newer bug', 'views/new.js'));
    settle();
    other.close();
    tick(5000);
    assert.equal(sheets().length, 1);
    assert.match(sheets()[0]?.textContent ?? '', /views\/new\.js/);
  }));

test('nothing while the page is hidden or the device is offline: the problem is dropped, not queued', async () => {
  await reporting({}, async ({ dom, tick, fail, settle, sheets }) => {
    dom.setHidden(true);
    fail(appError('hidden bug'));
    settle();
    dom.setHidden(false);
    tick(20_000);
    assert.equal(sheets().length, 0);
  });
  await reporting({}, async ({ fail, settle, sheets }) => {
    const g = globalThis as Record<string, unknown>;
    const before = Object.getOwnPropertyDescriptor(g, 'navigator');
    Object.defineProperty(g, 'navigator', { value: { onLine: false }, configurable: true, writable: true });
    try {
      fail(appError('offline bug'));
      settle();
      assert.equal(sheets().length, 0);
    } finally {
      if (before) Object.defineProperty(g, 'navigator', before);
    }
  });
});

test('never when signed out, never when the server has the feature off, never in Nooit', async () => {
  await reporting({ errorReports: false }, async ({ fail, settle, sheets, posts, dom }) => {
    fail(appError('server flag off'));
    settle();
    assert.equal(sheets().length, 0);
    assert.deepEqual(posts(), []);
    assert.equal(dom.session.data.size, 0, 'and nothing is mirrored to sessionStorage');
    assert.equal(reportShellError(appError('x')), null);
  });
  await reporting({ mode: 'never' }, async ({ fail, settle, sheets, posts }) => {
    fail(appError('never mode'));
    settle();
    assert.equal(sheets().length, 0);
    assert.deepEqual(posts(), []);
    assert.equal(reportShellError(appError('x')), null, 'and the shell shows no button');
  });
  await reporting({}, async ({ fail, settle, sheets }) => {
    stopErrorReporting();
    fail(appError('signed out'));
    settle();
    assert.equal(sheets().length, 0);
    assert.equal(reportShellError(appError('x')), null);
  });
});

test('a failure inside the reporting path is never itself reported, and a report that fails to send is not offered again as a bug', () =>
  reporting({ routes: { 'POST /api/feedback/error': () => new Reply({ error: { code: 'error_report_unavailable', message: 'x' } }, 500, { 'X-Request-Id': RID }) } }, async ({ dom, tick, fail, settle, sheets, posts }) => {
    fail(appError('a real bug'));
    settle();
    await byText(sheets()[0], 'button', S.errorReport.send).fire('click');
    await until(() => posts().length === 1 && sheets()[0]?.querySelector('.form-error')?.hidden === false, 'the report to be posted and the failure to show');
    tick(5000);
    settle();
    assert.equal(posts().length, 1, 'no second post');
    assert.equal(sheets().length, 1, 'the sheet is still the one sheet (it stays for a retry)');
    assert.equal(dom.dialogs.length, 1);
  }));

// --------------------------------------------------------------------------------------------------- the payload

test('Melden posts the report as the sheet shows it, and the sheet goes', () =>
  reporting({}, async ({ dom, fail, settle, sheets, posts, toasts }) => {
    fail(appError('x is not a function'));
    settle();
    const note = one(sheets()[0], 'textarea');
    note.value = 'Ik drukte op opslaan';
    await byText(sheets()[0], 'button', S.errorReport.send).fire('click');
    await until(() => posts().length === 1, 'the report to be posted');
    const body = posts()[0] as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['context', 'error', 'kind', 'note', 'screen', 'seen', 'steps']);
    assert.equal(body['kind'], 'error');
    assert.equal(body['screen'], 'usage');
    assert.deepEqual(body['error'], { name: 'TypeError', message: 'x is not a function', frames: [{ file: 'views/usage.js', fn: 'render' }, { file: 'app.js', fn: 'run' }] });
    assert.equal(body['note'], 'Ik drukte op opslaan');
    assert.equal(body['seen'], 1);
    assert.deepEqual(Object.keys(body['context'] as object).sort(), ['cache', 'online', 'standalone', 'viewport']);
    assert.ok(Array.isArray(body['steps']) && body['steps'].length >= 1, 'the screen is the first step');
    await until(() => sheets().length === 0, 'the sheet to close');
    assert.equal(dom.dialogs.length, 1);
    assert.deepEqual(toasts.map((t) => t.message), [S.errorReport.sent]);
  }));

// The empty first segment of the address is the Agenda (public/app.js), and Start is #/home: a problem on the most used screen
// must not be filed under Start (its title, its fingerprint and its steps all carry the screen).
for (const [hash, screen] of [
  ['#/', 'agenda'],
  ['#/?view=week&date=2026-06-15', 'agenda'],
  ['#/agenda', 'agenda'],
  ['#/home', 'home'],
  ['#/usage?view=week', 'usage'],
] as const) {
  test(`a problem on ${hash} is reported from the screen "${screen}"`, () =>
    reporting({ hash }, async ({ fail, settle, sheets, posts }) => {
      fail(appError('x is not a function'));
      settle();
      await byText(sheets()[0], 'button', S.errorReport.send).fire('click');
      await until(() => posts().length === 1, 'the report to be posted');
      assert.equal((posts()[0] as Record<string, unknown>)['screen'], screen);
    }));
}

test('buildPayload keeps only what the contract has, leaves omitted steps out and caps what it counts', () => {
  const problem = {
    kind: 'api' as const,
    key: 'k',
    screen: 'fuel',
    api: { method: 'GET', path: `/api/calendar/${'f'.repeat(43)}.ics`, status: 500, requestId: RID, ms: 4 },
    steps: [
      { t: 9, kind: 'route' as const, text: 'fuel' },
      { t: 5, kind: 'tap' as const, text: 'Boeken' },
      { t: 1, kind: 'api' as const, text: '', api: { method: 'GET', path: '/api/fuel', status: 500, requestId: RID, ms: 4 } },
    ],
    context: { viewport: 'phone', standalone: false, online: true, cache: 'car-static-v14' },
    seen: 400,
    extra: 'never sent',
  };
  const payload = buildPayload(problem as never, new Set([1]), 'een notitie');
  assert.deepEqual(Object.keys(payload).sort(), ['api', 'context', 'kind', 'note', 'screen', 'seen', 'steps']);
  assert.equal(payload.steps.length, 2);
  assert.deepEqual(payload.steps.map((s) => s.kind), ['route', 'api']);
  assert.equal(payload.seen, 99);
  assert.ok(!JSON.stringify(payload).includes('f'.repeat(43)), 'the path is redacted once more');
  assert.ok(!('text' in (payload.steps[1] as object)), 'an empty text is not sent');
  assert.equal(buildPayload(problem as never).seen, 99);
  assert.equal(buildPayload({ ...problem, seen: 0 } as never).seen, 1);
});

// ------------------------------------------------------------------------------------------- Automatisch melden

test('Automatisch melden: no sheet, the report is posted, and a toast with the link to the issue says so', () =>
  reporting({ mode: 'auto' }, async ({ dom, fail, settle, sheets, posts, toasts }) => {
    fail(appError('automatic bug'));
    settle();
    await until(() => toasts.length === 1, 'the toast');
    assert.equal(sheets().length, 0);
    assert.equal(dom.dialogs.length, 0);
    assert.equal(posts().length, 1);
    assert.equal(posts()[0]?.['note'], '');
    assert.equal(toasts[0]?.message, S.errorReport.sent);
    assert.equal(toasts[0]?.isError, false);
    assert.equal(toasts[0]?.action?.label, S.errorReport.view);
    const opened: unknown[][] = [];
    win().open = (...args: unknown[]) => void opened.push(args);
    toasts[0]?.action?.run();
    assert.deepEqual(opened, [[ISSUE, '_blank', 'noopener,noreferrer']]);
  }));

test('Automatisch melden: a link that is not an issue of GitHub is not offered, and a repeat says what happened', () =>
  reporting({ mode: 'auto', routes: { 'POST /api/feedback/error': () => sent({ url: 'https://evil.example/x', action: 'commented' }) } }, async ({ fail, settle, posts, toasts }) => {
    fail(appError('automatic bug'));
    settle();
    await until(() => toasts.length === 1, 'the toast');
    assert.equal(posts().length, 1);
    assert.equal(toasts[0]?.message, S.errorReport.sentAgain);
    assert.equal(toasts[0]?.action, undefined);
  }));

test('Automatisch melden: a failure is silent and is not retried, and the same problem is posted once', () =>
  reporting({ mode: 'auto', routes: { 'POST /api/feedback/error': () => refuse(502, 'error_report_unavailable') } }, async ({ dom, tick, fail, settle, sheets, posts, toasts }) => {
    fail(appError('automatic bug'));
    settle();
    await until(() => posts().length === 1, 'the post');
    tick(120_000);
    fail(appError('automatic bug'));
    settle();
    tick(120_000);
    assert.equal(posts().length, 1, 'no retry loop, and no second attempt for the same problem within ten minutes');
    assert.deepEqual(toasts, [], 'a failure the person did not ask for says nothing');
    assert.equal(sheets().length, 0);
    assert.equal(dom.dialogs.length, 0);
  }));

test('Automatisch melden still waits for a quiet moment and obeys the three-a-session rule', () =>
  reporting({ mode: 'auto' }, async ({ tick, fail, settle, posts }) => {
    for (const [i, message] of ['alpha failed', 'beta broke', 'gamma crashed', 'delta died'].entries()) {
      fail(appError(message, `views/v${'abcd'[i]}.js`));
      settle();
      await until(() => posts().length === Math.min(i + 1, MAX_OFFERS), `post ${i + 1}`);
    }
    tick(1000);
    assert.equal(posts().length, MAX_OFFERS);
  }));

// ------------------------------------------------------------------------------------------- the person's choice

test('the choice is per person and per device, defaults to Vraag eerst, and a value nobody wrote is Vraag eerst', async () => {
  await withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    assert.deepEqual([...MODES], ['ask', 'auto', 'never']);
    assert.equal(modeKey(1), 'car:errreport:1');
    assert.equal(readMode(1), 'ask');
    assert.equal(saveMode(1, 'auto'), true);
    assert.equal(readMode(1), 'auto');
    assert.equal(readMode(2), 'ask', 'another person on the same device');
    dom.storage.data.set(modeKey(2), 'sometimes');
    assert.equal(readMode(2), 'ask');
    dom.storage.blocked = true;
    assert.equal(readMode(1), 'ask', 'with storage blocked the default holds');
    assert.equal(saveMode(1, 'never'), false, 'and a choice that cannot be kept says so');
  });
});

test('a person who chose Automatisch is not asked, and another person on the same device still is', async () => {
  await reporting({ me: BEN }, async ({ dom, fail, settle, sheets }) => {
    dom.storage.data.set(modeKey(ANNA.id), 'auto');
    fail(appError('ben is asked'));
    settle();
    assert.equal(sheets().length, 1);
  });
});

test('the Account card: only when the server has the feature on; the segmented choice saves, says so, and shows the matching hint', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    assert.equal(reportModeCard(makeApp(ANNA, [ANNA], { errorReports: false }).app), null);
    const t = makeApp(ANNA, [ANNA], { errorReports: true });
    const card = dom.mount(reportModeCard(t.app));
    const M = S.errorReport.mode;
    assert.equal(one(card, 'h3').textContent, M.title);
    const buttons = all(card, '.segmented button');
    assert.deepEqual(buttons.map((b) => b.textContent), [M.ask, M.auto, M.never]);
    assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['true', 'false', 'false']);
    assert.equal(one(card, '.hint').textContent, M.hints.ask);
    await (buttons[1] as FakeElement).fire('click');
    assert.equal(dom.storage.data.get(modeKey(ANNA.id)), 'auto');
    assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false']);
    assert.equal(one(card, '.hint').textContent, M.hints.auto);
    assert.deepEqual(t.toasts.at(-1), { message: M.saved, isError: false });
    dom.storage.blocked = true;
    await (buttons[2] as FakeElement).fire('click');
    assert.deepEqual(t.toasts.at(-1), { message: M.notSaved, isError: true });
    assert.equal(all(card, 'ul').length, 2, 'what a report can hold, and what it never holds');
    assert.equal(all(card, 'ul li').length, M.collects.length + M.neverItems.length);
  }));

// ----------------------------------------------------------------------------------------- the shell's button

test('the shell: a caught error gives a problem to offer a button for, the same error the same problem, and a request error finds its own', () => {
  const routes: Routes = { 'GET /api/boom': () => new Reply({ error: { code: 'internal', message: 'x' } }, 500, { 'X-Request-Id': RID }), 'GET /api/missing': () => refuse(404, 'not_found') };
  return reporting({ routes }, async ({ dom, settle, sheets }) => {
    const err = appError('cannot read properties');
    const problem = reportShellError(err);
    assert.ok(problem);
    assert.equal(problem?.kind, 'shell');
    assert.equal(reportShellError(err), problem, 'the same error is the same problem');
    settle();
    assert.equal(sheets().length, 1, 'and it is offered like any other');
    closeAll(dom);

    const boom = await get('/api/boom').catch((e: unknown) => e);
    assert.ok(boom instanceof ApiError);
    assert.equal(reportShellError(boom)?.kind, 'api');
    assert.equal(reportShellError(boom)?.api?.requestId, RID);
    const missing = await get('/api/missing').catch((e: unknown) => e);
    assert.equal(reportShellError(missing), null, 'an answer the app explains has no button');
    assert.equal(reportShellError(new ApiError(500, 'internal', 'x')), null, 'a 500 that did not come with the request id has none either');
    assert.equal(reportShellError('a string'), null);
    assert.equal(reportShellError(null), null);
  });
});

test('openReport opens one sheet at a time (the offer and the button can come together)', () =>
  reporting({}, async ({ settle, sheets, fail }) => {
    const problem = reportShellError(appError('shell bug')) as NonNullable<ReturnType<typeof reportShellError>>;
    settle();
    assert.equal(sheets().length, 1);
    openReport(problem);
    assert.equal(sheets().length, 1);
    void fail;
  }));

test('the error state has an extra button next to Opnieuw proberen only when it is given one', () =>
  withClient({ now: NOW, routes: {} }, async () => {
    const calls: string[] = [];
    const plain = errorState('Laden is niet gelukt.', () => calls.push('retry'));
    assert.deepEqual(all(plain, 'button').map((b) => b.textContent), [S.retry]);
    const extra = errorState('Laden is niet gelukt.', () => calls.push('retry'), { label: S.errorReport.reportProblem, onclick: () => calls.push('report') });
    const buttons = all(extra, 'button');
    assert.deepEqual(buttons.map((b) => b.textContent), [S.retry, S.errorReport.reportProblem]);
    assert.ok((buttons[1] as FakeElement).className.includes('ghost'), 'trying again stays the main action, reporting is the quieter one');
    assert.equal((buttons[0] as FakeElement).parent, (buttons[1] as FakeElement).parent, 'both are in one row of actions (a gap between them, not two touching buttons)');
    assert.ok(((buttons[0] as FakeElement).parent as FakeElement).className.includes('actions'));
    await (buttons[1] as FakeElement).fire('click');
    await (buttons[0] as FakeElement).fire('click');
    assert.deepEqual(calls, ['report', 'retry']);
  }));

// --------------------------------------------------------------------------------- wiring in the app (source)

test('the app starts the reporting first, restarts it for every session and stops it on sign-out, and offers the button in its error state', () => {
  const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  assert.match(app, /installErrorReporting\(\)/);
  assert.match(app, /configureErrorReporting\(app\)/);
  assert.match(app, /stopErrorReporting\(\)/);
  assert.match(app, /reportShellError\(err\)/);
  assert.match(app, /S\.errorReport\.reportProblem/);
  const account = fs.readFileSync(path.join(root, 'public/views/account.js'), 'utf8');
  assert.match(account, /reportModeCard\(app\)/);
  const reporter = fs.readFileSync(path.join(root, 'public/errorreport.js'), 'utf8');
  assert.ok(!/console\./.test(reporter), 'it never writes to the console');
});
