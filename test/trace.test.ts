// The trail of steps (public/trace.js): the part of the error reporting that sees everything people do, so what these tests
// pin is mostly what it must NOT record. The real module runs against the fake DOM (test/fake-dom.ts: no bubbling, so a
// document-level listener is driven with dom.emitDocument and an element's own with fire), with timers and the clock under the
// test's control. The server re-checks everything it receives (test/error-report-text.test.ts); this is the browser's half.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { h } from '../public/dom.js';
import { S } from '../public/strings.js';
import { buildPolicy } from '../public/tracelabels.js';
import { TRACE_KEY, TRACE_MAX, TRACE_MAX_AGE_MS, clearTrace, configureTrace, flush, installTrace, stopTrace, traceApi, traceSheet, traceSnapshot, tracing } from '../public/trace.js';
import { NOW, withClient, type FakeDom, type FakeElement } from './fake-dom.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'public/trace.js'), 'utf8');

const SECRET = 'pat_' + 'A'.repeat(43);
const FEED = 'f'.repeat(43);
const hostile = 'Zorro Zuidema';

/** Every test starts from a recorder that is off and empty, with the listeners on this test's document. */
async function trail(fn: (c: { dom: FakeDom; tick: (ms: number) => void; tap: (el: FakeElement, detail?: number) => void; kinds: () => string[]; texts: () => string[] }) => Promise<void> | void): Promise<void> {
  await withClient({ now: NOW, routes: {} }, async ({ dom, tick }) => {
    stopTrace();
    installTrace();
    const tap = (el: FakeElement, detail = 1) => dom.emitDocument('click', { target: el, detail });
    try {
      await fn({ dom, tick, tap, kinds: () => traceSnapshot().map((s) => s.kind), texts: () => traceSnapshot().map((s) => s.text) });
    } finally {
      stopTrace();
    }
  });
}

/** Run a body with a location (the fake page has none). */
function withLocation(hash: string, fn: () => void): void {
  const g = globalThis as Record<string, unknown>;
  const before = Object.getOwnPropertyDescriptor(g, 'location');
  Object.defineProperty(g, 'location', { value: { hash, origin: 'https://car.example' }, configurable: true, writable: true });
  try {
    fn();
  } finally {
    if (before) Object.defineProperty(g, 'location', before);
    else delete g['location'];
  }
}

const button = (label: string, extra: Record<string, unknown> = {}) => h('button', { type: 'button', ...extra }, label);

// ------------------------------------------------------------------------------------------------ the ring

test('nothing is recorded, read or written before configureTrace(true): the server has not said yet that error reports are on', () =>
  trail(({ dom, tap, tick }) => {
    class Counting extends Map<string, string> {
      reads = 0;
      writes = 0;
      override get(k: string) {
        this.reads++;
        return super.get(k);
      }
      override set(k: string, v: string) {
        this.writes++;
        return super.set(k, v);
      }
    }
    const data = new Counting();
    data.set(TRACE_KEY, JSON.stringify([{ at: Date.now() - 1000, kind: 'tap', text: 'Boeken' }]));
    const before = data.writes;
    dom.session.data = data;
    const b = dom.mount(button(S.nav.reserve));
    tap(b);
    traceSheet('open', S.errorReport.title);
    tick(2000);
    flush();
    assert.equal(tracing(), false);
    assert.deepEqual(traceSnapshot(), []);
    assert.equal(data.reads, 0, 'the stored trail of an earlier page is not read');
    assert.equal(data.writes, before, 'and nothing is written');
  }));

test('the ring holds at most 30 entries and drops the oldest', () =>
  trail(({ dom, tap }) => {
    configureTrace(true);
    const b = dom.mount(button(S.nav.reserve));
    for (let i = 0; i < 45; i++) tap(b);
    assert.equal(traceSnapshot().length, TRACE_MAX);
    assert.equal(TRACE_MAX, 30);
  }));

test('an entry older than ten minutes is dropped, and the times are seconds before the moment of the snapshot', () =>
  trail(({ dom, tap, tick }) => {
    configureTrace(true);
    const b = dom.mount(button(S.nav.reserve));
    tap(b);
    tick(TRACE_MAX_AGE_MS - 1000);
    tap(b);
    tick(500);
    const fresh = traceSnapshot();
    assert.equal(fresh.length, 3, 'the first screen, and two taps');
    assert.ok(fresh.every((s) => s.t >= 0 && s.t <= 600));
    assert.equal(fresh[fresh.length - 1]?.t, 1, 'the last tap was half a second ago, rounded');
    tick(1000);
    assert.equal(traceSnapshot().length, 1, 'only the second tap is still younger than ten minutes');
    tick(TRACE_MAX_AGE_MS);
    assert.deepEqual(traceSnapshot(), []);
  }));

test('the trail is mirrored to sessionStorage, comes back after a reload, and is checked entry by entry when it does', () =>
  trail(({ dom, tap, tick }) => {
    configureTrace(true);
    const b = dom.mount(button(S.nav.reserve));
    tap(b);
    assert.equal(dom.session.data.has(TRACE_KEY), false, 'a write waits a moment (typing and tapping stay free of storage writes)');
    tick(500);
    const raw = dom.session.data.get(TRACE_KEY);
    assert.ok(raw, 'mirrored after the delay');
    stopTrace();
    assert.equal(dom.session.data.has(TRACE_KEY), false);
    // A reload: memory is gone, the tab's storage is not. A hand-edited entry is dropped, a good one comes back.
    const stored = JSON.parse(raw as string) as Array<Record<string, unknown>>;
    const tampered = [...stored, { at: Date.now(), kind: 'tap', text: 5 }, { at: 'now', kind: 'tap', text: 'x' }, { at: Date.now(), kind: 'weird', text: 'x' }, { at: Date.now(), kind: 'api', text: '', api: { method: 'GET', path: `/api/calendar/${FEED}.ics?x=1`, status: 200, requestId: 'abc', ms: 5 } }, null, 7];
    dom.session.data.set(TRACE_KEY, JSON.stringify(tampered));
    configureTrace(true);
    const back = traceSnapshot();
    assert.ok(back.some((s) => s.kind === 'tap' && s.text === S.nav.reserve), 'the earlier tap is back');
    assert.equal(back.filter((s) => s.kind === 'weird' as string).length, 0);
    assert.equal(back.filter((s) => typeof s.text !== 'string').length, 0);
    const api = back.find((s) => s.kind === 'api');
    assert.ok(api?.api && !JSON.stringify(api).includes(FEED), 'a secret that came back from storage is redacted again');
    assert.equal(api?.api?.requestId, 'abc', 'a request id that is not ours is kept as the string it is (the server decides what to do with it)');
  }));

test('when the clock goes back, steps from the future are dropped, not shown with a negative time; a small jump keeps them at zero', () =>
  trail(({ dom, tap, kinds }) => {
    configureTrace(true);
    tap(dom.mount(button(S.nav.reserve)));
    assert.deepEqual(kinds(), ['route', 'tap']);
    const now = Date.now();
    assert.deepEqual(traceSnapshot(now - 500).map((s) => s.t), [0, 0], 'half a second back: still the same moment');
    assert.deepEqual(traceSnapshot(now - 5000), [], 'five seconds back: these steps cannot be real');
    assert.deepEqual(kinds(), [], 'and they are gone, not only hidden');
  }));

test('stored garbage is removed, not trusted', () =>
  trail(({ dom }) => {
    dom.session.data.set(TRACE_KEY, '{not json');
    configureTrace(true);
    assert.equal(dom.session.data.has(TRACE_KEY), false);
    dom.session.data.set(TRACE_KEY, JSON.stringify({ not: 'a list' }));
    configureTrace(true);
    assert.equal(dom.session.data.has(TRACE_KEY), false);
    assert.ok(traceSnapshot().length >= 1, 'it keeps recording');
  }));

test('signing out empties the trail in memory and in storage; clearTrace keeps recording, stopTrace does not', () =>
  trail(({ dom, tap, tick, kinds }) => {
    configureTrace(true);
    const b = dom.mount(button(S.nav.reserve));
    tap(b);
    tick(500);
    assert.ok(dom.session.data.has(TRACE_KEY));
    clearTrace();
    assert.equal(dom.session.data.has(TRACE_KEY), false);
    assert.deepEqual(kinds(), []);
    assert.equal(tracing(), true, 'a new person signed in on the same page: recording goes on');
    tap(b);
    assert.deepEqual(kinds(), ['tap']);
    stopTrace();
    assert.equal(tracing(), false);
    tap(b);
    assert.deepEqual(kinds(), []);
    assert.equal(dom.session.data.has(TRACE_KEY), false);
  }));

test('with the server flag off nothing is recorded or mirrored, and what an earlier page stored is removed', () =>
  trail(({ dom, tap, tick, kinds }) => {
    dom.session.data.set(TRACE_KEY, JSON.stringify([{ at: Date.now(), kind: 'tap', text: 'Boeken' }]));
    configureTrace(false);
    assert.equal(dom.session.data.has(TRACE_KEY), false);
    tap(dom.mount(button(S.nav.reserve)));
    tick(1000);
    flush();
    assert.deepEqual(kinds(), []);
    assert.equal(dom.session.data.has(TRACE_KEY), false);
  }));

test('with sessionStorage blocked or full the trail still works in memory', () =>
  trail(({ dom, tap, tick, kinds }) => {
    dom.session.blocked = true;
    configureTrace(true);
    const b = dom.mount(button(S.nav.reserve));
    tap(b);
    tick(1000);
    flush();
    assert.deepEqual(kinds(), ['route', 'tap']);
    dom.session.blocked = false;
    dom.session.full = true;
    tap(b);
    tick(1000);
    flush();
    assert.deepEqual(kinds(), ['route', 'tap', 'tap']);
  }));

// ------------------------------------------------------------------------------------ never throws, never talks

test('it never throws and never writes to the console, whatever the page hands it', () =>
  trail(({ dom, tap }) => {
    const said: unknown[][] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
    const saved = methods.map((m) => [m, console[m]] as const);
    for (const m of methods) console[m] = (...args: unknown[]) => void said.push(args);
    try {
      configureTrace(true);
      const evil = h('button', { type: 'button' }, 'x');
      Object.defineProperty(evil, 'textContent', {
        get() {
          throw new Error('boom');
        },
      });
      const odd: unknown[] = [null, undefined, 7, 'text', {}, { closest: 1, getAttribute: 2 }, { closest: () => { throw new Error('boom'); }, getAttribute: () => null }, evil];
      for (const target of odd) {
        for (const type of ['click', 'submit', 'input', 'change', 'securitypolicyviolation']) dom.emitDocument(type, { target, detail: 1 });
      }
      dom.emitDocument('visibilitychange');
      dom.window.emit('hashchange');
      dom.window.emit('online');
      dom.window.emit('offline');
      dom.window.emit('pagehide');
      tap(dom.mount(button(S.nav.reserve)));
      traceApi({ method: 'GET', path: '/api/x', status: 200, rid: null, ms: Number.NaN, failure: null, shape: false });
      assert.ok(traceSnapshot().length >= 1);
    } finally {
      for (const [m, fn] of saved) console[m] = fn;
    }
    assert.deepEqual(said, [], 'nothing is logged');
  }));

test('an event raised while the trail is writing a step is ignored: it never records its own doing and never recurses', () =>
  trail(({ dom, tap, kinds, texts }) => {
    configureTrace(true);
    flush(); // nothing is pending now, so the next step has to schedule its write from inside itself
    const outer = dom.mount(button(S.nav.reserve));
    const inner = dom.mount(button(S.nav.agenda));
    const g = globalThis as Record<string, unknown>;
    const real = g['setTimeout'] as (fn: () => void, ms?: number) => unknown;
    let raised = 0;
    g['setTimeout'] = (fn: () => void, ms?: number) => {
      raised++;
      tap(inner); // an event that code inside the trail itself makes happen
      return real(fn, ms);
    };
    try {
      tap(outer);
    } finally {
      g['setTimeout'] = real;
    }
    assert.equal(raised, 1, 'the write was scheduled from inside the step, so the event really was raised there');
    assert.deepEqual(kinds(), ['route', 'tap']);
    assert.deepEqual(texts().slice(1), [S.nav.reserve], 'only the step of the person');
    // The guard is for the moment of writing only: the next tap of a person is a step again.
    tap(inner);
    assert.deepEqual(texts().slice(1), [S.nav.reserve, S.nav.agenda]);
  }));

test('a control inside something marked data-trace="off" (the report sheet) is not a step', () =>
  trail(({ dom, tap, kinds }) => {
    configureTrace(true);
    const inside = button(S.errorReport.send);
    const sheet = dom.mount(h('dialog', { 'data-trace': 'off' }, [inside, h('textarea', { name: 'note' })]));
    tap(inside);
    dom.emitDocument('input', { target: sheet.querySelector('textarea') });
    dom.emitDocument('change', { target: sheet.querySelector('textarea') });
    assert.deepEqual(kinds(), ['route']);
  }));

// ------------------------------------------------------------------------------------------------ privacy

test('no value of an input, textarea, select or editable element is ever read or stored, and a field is recorded by its label only', () =>
  trail(({ dom, kinds, texts }) => {
    configureTrace(true);
    const reads: string[] = [];
    const watch = (el: FakeElement, name: string) => {
      Object.defineProperty(el, 'value', {
        get() {
          reads.push(name);
          return `${hostile} 12,50 ${SECRET}`;
        },
        set() {},
        configurable: true,
      });
      return el;
    };
    const page = dom.mount(
      h('form', {}, [
        h('label', { for: 'note' }, S.feedback.description),
        watch(h('textarea', { id: 'note', name: 'note' }), 'textarea'),
        h('label', { for: 'amount' }, 'Bedrag van Zorro Zuidema'),
        watch(h('input', { id: 'amount', type: 'text', name: 'amount' }), 'input'),
        h('label', { for: 'pick' }, S.feedback.type),
        watch(h('select', { id: 'pick', name: 'pick' }, [h('option', { value: 'a' }, 'A')]), 'select'),
        watch(h('div', { contenteditable: 'true', 'aria-label': `Eigen tekst ${hostile}` }), 'editable'),
      ]),
    );
    for (const el of [...page.querySelectorAll('textarea'), ...page.querySelectorAll('input'), ...page.querySelectorAll('select'), ...page.querySelectorAll('[contenteditable]')]) {
      dom.emitDocument('input', { target: el });
      dom.emitDocument('change', { target: el });
    }
    assert.deepEqual(reads, [], 'no value getter was ever called');
    const all = JSON.stringify(traceSnapshot());
    for (const never of [hostile, '12,50', SECRET, 'Bedrag van']) assert.ok(!all.includes(never), `"${never}" is in the trail`);
    assert.deepEqual(kinds(), ['route', 'field', 'field', 'field', 'field']);
    assert.equal(texts()[1], S.feedback.description, 'a static label of the app is recorded as it is');
    assert.equal(texts()[2], 'textbox on agenda', 'any other label is only a role and a screen');
    assert.equal(texts()[4], 'textbox on agenda');
  }));

test('a field that is changed again and again is one step', () =>
  trail(({ dom, kinds }) => {
    configureTrace(true);
    const page = dom.mount(h('div', {}, [h('label', { for: 'n' }, S.feedback.description), h('textarea', { id: 'n' })]));
    const area = page.querySelector('textarea') as FakeElement;
    for (let i = 0; i < 20; i++) dom.emitDocument('input', { target: area });
    dom.emitDocument('change', { target: area });
    assert.deepEqual(kinds(), ['route', 'field']);
  }));

test('a password field leaves no entry at all, not even its label', () =>
  trail(({ dom, tap, kinds }) => {
    configureTrace(true);
    const page = dom.mount(
      h('form', { 'aria-label': S.login.title }, [
        h('label', { for: 'p' }, S.login.password),
        h('input', { id: 'p', type: 'password', name: 'password' }),
        h('label', { for: 'q' }, S.login.password),
        h('input', { id: 'q', type: 'text', autocomplete: 'current-password', name: 'q' }),
        h('label', { for: 'r' }, S.login.password),
        h('input', { id: 'r', type: 'text', autocomplete: 'new-password', name: 'r' }),
      ]),
    );
    for (const el of page.querySelectorAll('input')) {
      dom.emitDocument('input', { target: el });
      dom.emitDocument('change', { target: el });
      tap(el);
    }
    assert.deepEqual(kinds(), ['route']);
    assert.ok(!JSON.stringify(traceSnapshot()).includes(S.login.password));
  }));

test('a button whose name holds a note and another person is recorded as its role and the screen, and a static sentence of the app as itself', () =>
  trail(({ dom, tap, texts }) => {
    withLocation('#/agenda', () => {
      configureTrace(true);
      tap(dom.mount(button(`Annuleer de reservering van ${hostile}: ${hostile} bellen voor de sleutel`)));
      tap(dom.mount(button(hostile)));
      tap(dom.mount(h('a', { href: '#/usage' }, `Open ${hostile}`)));
      tap(dom.mount(button(S.nav.reserve)));
      assert.deepEqual(texts(), ['agenda', 'button on agenda', 'button on agenda', 'link on agenda', 'Boeken']);
    });
  }));

test('a sentence with gaps is recorded as the template, never with what stood in the gaps; an identity function is never a wildcard', () =>
  trail(({ dom, tap, texts }) => {
    const policy = buildPolicy(S);
    const sample = findTemplate(S, policy);
    assert.ok(sample, 'the dictionary has a template with gaps');
    configureTrace(true);
    tap(dom.mount(button(sample?.filled as string)));
    const recorded = texts()[texts().length - 1] as string;
    assert.equal(recorded, sample?.template);
    assert.ok(!recorded.includes(hostile), 'the dynamic part is not in the trail');
    // The names of people and amounts that pass through identity-like functions of the dictionary are not labels.
    tap(dom.mount(button(hostile)));
    assert.match(texts()[texts().length - 1] as string, /^button on /);
    for (const value of functionsOf(S)) {
      const out = safely(() => value(hostile, hostile, hostile));
      if (typeof out === 'string' && out.includes(hostile)) assert.ok(!(policy.nameOf(out) ?? '').includes(hostile), `${out} would leak a name`);
    }
  }));

test('a route entry holds the screen and only the view and date of it: no other query key, no id, no secret', () =>
  trail(({ dom, kinds, texts }) => {
    withLocation('#/usage?view=week&date=2026-06-15&token=' + SECRET + '&note=' + encodeURIComponent(hostile), () => {
      configureTrace(true);
      assert.equal(texts()[0], 'usage view=week date=2026-06-15');
    });
    // The empty first segment is the Agenda (public/app.js: `segments[0] ?? 'agenda'`), not Start: Start is #/home.
    withLocation('#/', () => {
      dom.window.emit('hashchange');
      assert.equal(texts()[1], 'agenda');
    });
    withLocation(`#/${FEED}/x?view=<script>&date=2026-13-45`, () => {
      dom.window.emit('hashchange');
      assert.equal(texts()[2], '? date=2026-13-45', 'a first segment that is not a screen name is only a question mark (and a date-shaped number, which holds nothing)');
    });
    withLocation('#/agenda?view=day&date=not-a-date', () => {
      dom.window.emit('hashchange');
      assert.equal(texts()[3], 'agenda view=day');
    });
    assert.deepEqual(kinds(), ['route', 'route', 'route', 'route']);
    assert.ok(!JSON.stringify(traceSnapshot()).includes(SECRET));
  }));

test('the Agenda (#/ and #/?view=..) is the screen "agenda", Start (#/home) is "home": the two are never mixed up', () =>
  trail(({ dom, tap, texts }) => {
    const names = (hash: string) => {
      let seen = '';
      withLocation(hash, () => {
        dom.window.emit('hashchange');
        seen = texts()[texts().length - 1] as string;
      });
      return seen;
    };
    withLocation('#/', () => configureTrace(true));
    assert.equal(texts()[0], 'agenda', 'the address of the Agenda is the empty one');
    assert.equal(names('#/?view=week&date=2026-06-15'), 'agenda view=week date=2026-06-15');
    assert.equal(names('#/home'), 'home');
    // The control steps that follow name the screen the same way.
    withLocation('#/?view=day', () => {
      dom.window.emit('hashchange');
      tap(dom.mount(button(`Annuleer ${hostile}`)));
      assert.equal(texts()[texts().length - 1], 'button on agenda');
    });
    withLocation('#/home', () => {
      dom.window.emit('hashchange');
      tap(dom.mount(button(`Annuleer ${hostile}`)));
      assert.equal(texts()[texts().length - 1], 'button on home');
    });
  }));

test('a request entry holds the method, the path with ids kept and the query dropped, the status, the request id and the time: no body, header or secret', () =>
  trail(() => {
    configureTrace(true);
    traceApi({ method: 'GET', path: '/api/reservations/42?from=2026-01-01&token=' + SECRET, status: 200, rid: 'a1b2c3d4e5f6', ms: 12.4, failure: null, shape: false });
    traceApi({ method: 'GET', path: `/api/calendar/${FEED}.ics`, status: 200, rid: null, ms: 3, failure: null, shape: false });
    traceApi({ method: 'POST', path: '/api/usage', status: 500, rid: '0123456789ab', ms: 999_999_999, failure: null, shape: false });
    traceApi({ method: 'GET', path: '/api/x', status: 0, rid: null, ms: 5, failure: 'network', shape: false });
    traceApi({ method: 'GET', path: '/api/y', status: 200, rid: null, ms: 5, failure: 'aborted', shape: false });
    const api = traceSnapshot().filter((s) => s.kind === 'api');
    assert.equal(api.length, 3, 'a request that got no answer is not a step: the offline event says it better');
    assert.deepEqual(api[0]?.api, { method: 'GET', path: '/api/reservations/42', status: 200, requestId: 'a1b2c3d4e5f6', ms: 12 });
    assert.ok(!JSON.stringify(api).includes(FEED));
    assert.ok(!JSON.stringify(api).includes(SECRET));
    assert.equal(api[1]?.api?.requestId, '');
    assert.equal(api[2]?.api?.ms, 3_600_000, 'a time is capped');
    for (const s of api) assert.deepEqual(Object.keys(s.api as object).sort(), ['method', 'ms', 'path', 'requestId', 'status']);
  }));

test('a sheet that opens or closes is a step, named by its title when that is a sentence of the app', () =>
  trail(({ kinds, texts }) => {
    configureTrace(true);
    traceSheet('open', S.errorReport.title);
    traceSheet('close', S.errorReport.title);
    traceSheet('open', `${hostile} wil iets anders`);
    assert.deepEqual(kinds(), ['route', 'sheet', 'sheet-close', 'sheet']);
    assert.equal(texts()[1], S.errorReport.title);
    assert.equal(texts()[3], 'sheet on agenda');
  }));

test('a key press on a control (a click with no pointer) is a key step; a form is named by a static submit text; the rest of the events', () =>
  trail(({ dom, tap, kinds, texts }) => {
    configureTrace(true);
    const save = button(S.nav.reserve);
    tap(save, 0);
    tap(save, 1);
    const form = dom.mount(h('form', { 'aria-label': hostile }, [h('button', { type: 'submit' }, S.nav.reserve)]));
    dom.emitDocument('submit', { target: form });
    const unnamed = dom.mount(h('form', {}, [h('button', { type: 'submit' }, `Verstuur ${hostile}`)]));
    dom.emitDocument('submit', { target: unnamed });
    dom.setHidden(true);
    dom.emitDocument('visibilitychange');
    dom.setHidden(false);
    dom.emitDocument('visibilitychange');
    dom.window.emit('offline');
    dom.window.emit('online');
    dom.emitDocument('securitypolicyviolation', { effectiveDirective: 'img-src', blockedURI: `https://evil.example/${SECRET}` });
    dom.emitDocument('securitypolicyviolation', { effectiveDirective: `${hostile} x` });
    assert.deepEqual(kinds(), ['route', 'key', 'tap', 'submit', 'submit', 'visible', 'offline', 'online', 'csp', 'csp']);
    assert.equal(texts()[3], S.nav.reserve);
    assert.equal(texts()[4], 'form on agenda', 'a label with a name in it is not used for a form');
    assert.equal(texts()[8], 'img-src', 'only the directive of a CSP violation, never the address');
    assert.equal(texts()[9], '', 'a directive that is not a word of ours is dropped');
    assert.ok(!JSON.stringify(traceSnapshot()).includes(SECRET));
  }));

// --------------------------------------------------------------------------------------------- how it listens

test('it listens with passive capture listeners only, reads no layout, never touches a value and never logs (source)', () => {
  const code = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
  const adds = [...code.matchAll(/addEventListener\([^;]*;/g)].map((m) => m[0]);
  assert.ok(adds.length >= 10, 'the listeners are in the source');
  for (const call of adds) assert.match(call, /, options\);$/, `${call} is not added with the options`);
  assert.match(code, /const options = \{ capture: true, passive: true \}/);
  for (const forbidden of ['getBoundingClientRect', 'getComputedStyle', 'offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight', 'scrollTop', 'scrollHeight', 'innerWidth', 'innerHeight', 'offsetTop']) {
    assert.ok(!code.includes(forbidden), `${forbidden} forces a layout`);
  }
  assert.ok(!/\.value\b/.test(code), 'no value of a field is read');
  assert.ok(!/\.innerText\b/.test(code), 'innerText forces a layout');
  assert.ok(!/console\./.test(code), 'it never writes to the console');
  assert.ok(!/\bimport .*\/api\.js/.test(code), 'it does not import the request layer (no cycle): the reporter wires the two together');
});

// ---------------------------------------------------------------------------------------------- helpers

function functionsOf(node: unknown): Array<(...args: unknown[]) => unknown> {
  if (typeof node === 'function') return [node as (...args: unknown[]) => unknown];
  if (node !== null && typeof node === 'object') return Object.values(node).flatMap(functionsOf);
  return [];
}

function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** A function of the dictionary with one argument whose text, filled with a name, is recorded as a template. */
function findTemplate(dictionary: unknown, policy: ReturnType<typeof buildPolicy>): { template: string; filled: string } | null {
  for (const fn of functionsOf(dictionary)) {
    if (fn.length !== 1) continue;
    const filled = safely(() => String(fn(hostile)));
    if (filled === undefined || !filled.includes(hostile) || filled.length > 80) continue;
    const template = policy.nameOf(filled);
    if (template !== null && template.includes('…')) return { template, filled };
  }
  return null;
}
