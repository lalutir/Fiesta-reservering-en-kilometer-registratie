// The text rules of an error report (src/error-report-text.ts, src/error-report-titles.ts): what the server accepts from a
// browser, the fingerprint, the exact title, and the body of the issue and of a comment. The body is read with the strict
// fence reader of test/issue-body-strict.ts: whatever a hostile client sends must end up inside a fence that nothing in it can
// close, and only fixed lines may stand outside.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { titleOf } from '../public/nav.js';
import {
  FRAMES_MAX,
  MAX_STEPS,
  NOTE_MAX,
  commentBody,
  fingerprintFor,
  fingerprintOf,
  markerLine,
  parseReport,
  reportBody,
  reportTitle,
  stepsText,
  titleFacts,
  type ParsedReport,
} from '../src/error-report-text.ts';
import { ERROR_NAMES, SCREEN_LABELS, generatedTitle } from '../src/error-report-titles.ts';
import { FINGERPRINT_LINE_RE, ISSUE_TITLE_MAX, cleanName, codePointLength, hasReference } from '../src/feedback-text.ts';
import { SCREENS } from '../src/feedback.ts';
import { ValidationError } from '../src/validate.ts';
import type { ServerError } from '../src/error-ring.ts';
import { HOSTILE, readFences } from './issue-body-strict.ts';

const RID = '0123456789ab';
// Built from pieces, so that the scan for tokens in test/deploy.test.ts does not take these made-up ones for real.
const GHP = `ghp_${'abcdefghij'.repeat(4)}`;
const FINE_GRAINED = `github_pat_${'11ABCDEFG0'}${'abcdefghijkl_mnopqrstuvwxyz'}`;

// Written as code points, not typed: an invisible character in source is invisible in review.
const ZWSP = String.fromCodePoint(0x200b);
const RLO = String.fromCodePoint(0x202e);
const PDF = String.fromCodePoint(0x202c);
const LINE_SEP = String.fromCodePoint(0x2028);
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}]/u;
const template = (method: string, path: string): string | undefined => {
  if (method === 'POST' && /^\/api\/usage$/.test(path)) return '/api/usage';
  if (method === 'GET' && /^\/api\/usage\/\d+$/.test(path)) return '/api/usage/:id';
  if (method === 'PATCH' && /^\/api\/usage\/[A-Za-z0-9_.-]+$/.test(path)) return '/api/usage/:id';
  return undefined;
};
const parse = (input: Record<string, unknown>): ParsedReport => parseReport(input, { template });

const context = () => ({ viewport: 'phone', standalone: false, online: true, cache: 'car-static-v14' });
const errorReport = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'error',
  screen: 'agenda',
  error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'x')", frames: [{ file: 'views/usage.js', fn: 'render' }] },
  steps: [
    { t: 30, kind: 'route', text: 'agenda' },
    { t: 5, kind: 'tap', text: 'Boeken' },
  ],
  context: context(),
  seen: 1,
  note: '',
  ...over,
});
const apiReport = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'api',
  screen: 'usage',
  api: { method: 'GET', path: '/api/usage/12', status: 500, requestId: RID, ms: 120 },
  steps: [],
  context: context(),
  ...over,
});

function codesOf(input: Record<string, unknown>): Record<string, string> {
  try {
    parse(input);
  } catch (err) {
    assert.ok(err instanceof ValidationError, String(err));
    return err.fields ?? {};
  }
  return {};
}

// ------------------------------------------------------------------------------------------------ parseReport: shape

test('a valid report of each kind is accepted and comes out in the shape the rest of the code uses', () => {
  const error = parse(errorReport());
  assert.equal(error.kind, 'error');
  assert.equal(error.screen, 'agenda');
  assert.deepEqual(error.error, { name: 'TypeError', message: "Cannot read properties of undefined (reading '…')", frames: [{ file: 'views/usage.js', fn: 'render' }] });
  assert.equal(error.api, null);
  assert.equal(error.steps.length, 2);
  assert.equal(error.seen, 1);
  const api = parse(apiReport());
  assert.deepEqual(api.api, { method: 'GET', path: '/api/usage/12', status: 500, requestId: RID, ms: 120 });
  assert.equal(api.template, '/api/usage/:id');
  assert.equal(api.error, null);
  assert.equal(parse(apiReport({ kind: 'shape', api: { method: 'GET', path: '/api/usage/12', status: 200, requestId: RID, ms: 5 } })).kind, 'shape');
  for (const kind of ['rejection', 'shell']) assert.equal(parse(errorReport({ kind })).kind, kind);
});

test('one 422 code per top-level field, from the codes the app has sentences for', () => {
  const table: Array<[string, Record<string, unknown>, Record<string, string>]> = [
    ['no kind', { ...errorReport(), kind: undefined }, { kind: 'required' }],
    ['a kind that does not exist', errorReport({ kind: 'crash' }), { kind: 'invalid_value' }],
    ['kind of the wrong type', errorReport({ kind: 5 }), { kind: 'invalid_value' }],
    ['an error report without an error', { ...errorReport(), error: undefined }, { error: 'required' }],
    ['an error that is not an object', errorReport({ error: 'boom' }), { error: 'invalid_value' }],
    ['an error without frames', errorReport({ error: { name: 'Error', message: 'x' } }), { error: 'invalid_value' }],
    ['frames that are not a list', errorReport({ error: { name: 'Error', message: 'x', frames: 'a' } }), { error: 'invalid_value' }],
    ['a frame that is not an object', errorReport({ error: { name: 'Error', message: 'x', frames: ['a'] } }), { error: 'invalid_value' }],
    ['too many frames', errorReport({ error: { name: 'Error', message: 'x', frames: Array.from({ length: 21 }, () => ({ file: 'app.js', fn: 'f' })) } }), { error: 'too_many' }],
    ['a message of 2001 characters', errorReport({ error: { name: 'Error', message: 'x'.repeat(2001), frames: [] } }), { error: 'invalid_value' }],
    ['an api report without a request', { ...apiReport(), api: undefined }, { api: 'required' }],
    ['a request that is not an object', apiReport({ api: 'GET /api/usage' }), { api: 'invalid_value' }],
    ['a request without an id', apiReport({ api: { method: 'GET', path: '/api/usage/12', status: 500, ms: 1 } }), { api: 'required' }],
    ['an id that is not 12 hex characters', apiReport({ api: { method: 'GET', path: '/api/usage/12', status: 500, requestId: 'forged-by-me', ms: 1 } }), { api: 'invalid_value' }],
    ['a method that does not exist', apiReport({ api: { method: 'TRACE', path: '/api/usage/12', status: 500, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a path outside /api/', apiReport({ api: { method: 'GET', path: '/etc/passwd', status: 500, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a path with a query', apiReport({ api: { method: 'GET', path: '/api/usage/12?token=x', status: 500, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a path that is no route', apiReport({ api: { method: 'GET', path: '/api/nothing', status: 500, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a 4xx is never a bug', apiReport({ api: { method: 'GET', path: '/api/usage/12', status: 404, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a 502 is only counted', apiReport({ api: { method: 'GET', path: '/api/usage/12', status: 502, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a shape report needs a 2xx', apiReport({ kind: 'shape', api: { method: 'GET', path: '/api/usage/12', status: 500, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['a 204 has no body to be wrong', apiReport({ kind: 'shape', api: { method: 'GET', path: '/api/usage/12', status: 204, requestId: RID, ms: 1 } }), { api: 'invalid_value' }],
    ['steps that are not a list', errorReport({ steps: 'a' }), { steps: 'invalid_value' }],
    ['31 steps', errorReport({ steps: Array.from({ length: MAX_STEPS + 1 }, () => ({ t: 1, kind: 'tap', text: 'x' })) }), { steps: 'too_many' }],
    ['a step of a kind that does not exist', errorReport({ steps: [{ t: 1, kind: 'keylog', text: 'x' }] }), { steps: 'invalid_value' }],
    ['a step from before the ten minutes', errorReport({ steps: [{ t: 601, kind: 'tap', text: 'x' }] }), { steps: 'invalid_value' }],
    ['a step from the future', errorReport({ steps: [{ t: -1, kind: 'tap', text: 'x' }] }), { steps: 'invalid_value' }],
    ['a step time that is not a whole number', errorReport({ steps: [{ t: 1.5, kind: 'tap', text: 'x' }] }), { steps: 'invalid_value' }],
    ['a step text that is not text', errorReport({ steps: [{ t: 1, kind: 'tap', text: 5 }] }), { steps: 'invalid_value' }],
    ['an api step without its request', errorReport({ steps: [{ t: 1, kind: 'api' }] }), { steps: 'invalid_value' }],
    ['no context', { ...errorReport(), context: undefined }, { context: 'required' }],
    ['a context that is not an object', errorReport({ context: 'phone' }), { context: 'invalid_value' }],
    ['a context without the flags', errorReport({ context: { viewport: 'phone' } }), { context: 'invalid_value' }],
    ['seen that is not a number', errorReport({ seen: 'x' }), { seen: 'must_be_integer' }],
    ['seen below 1', errorReport({ seen: 0 }), { seen: 'too_small' }],
    ['seen above 99', errorReport({ seen: 100 }), { seen: 'too_large' }],
    ['a note that is not text', errorReport({ note: 5 }), { note: 'must_be_string' }],
    ['a note of 1001 characters', errorReport({ note: 'x '.repeat(501) }), { note: 'too_long' }],
    ['two problems at once', errorReport({ kind: 'error', error: 'x', steps: 5 }), { error: 'invalid_value', steps: 'invalid_value' }],
  ];
  for (const [name, input, want] of table) assert.deepEqual(codesOf(input), want, name);
});

test('a screen the server does not know is "unknown", never an error: an old copy of the app may send one', () => {
  assert.equal(parse(errorReport({ screen: 'brand-new-screen' })).screen, 'unknown');
  assert.equal(parse(errorReport({ screen: 5 })).screen, 'unknown');
  assert.equal(parse({ ...errorReport(), screen: undefined }).screen, 'unknown');
  for (const screen of SCREENS) assert.equal(parse(errorReport({ screen })).screen, screen);
});

test('an unknown extra key is ignored, and the note and seen are optional', () => {
  const report = parse({ ...errorReport(), extra: { a: 1 }, __proto__: { x: 1 }, seen: undefined, note: undefined });
  assert.equal(report.seen, 1);
  assert.equal(report.note, '');
  assert.ok(!('extra' in report));
});

test('the step limit in plain numbers: 30 steps are taken, 31 are refused', () => {
  const steps = (n: number) => Array.from({ length: n }, (_, i) => ({ t: i, kind: 'tap', text: 'x' }));
  assert.equal(parse(errorReport({ steps: steps(30) })).steps.length, 30);
  assert.deepEqual(codesOf(errorReport({ steps: steps(31) })), { steps: 'too_many' });
});

test('what a report may hold is capped: 8 frames of the app, 30 steps, a note of 1000 characters, a message of 200', () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ file: `views/f${i}.js`, fn: `fn${i}` }));
  const report = parse(errorReport({ error: { name: 'Error', message: 'word '.repeat(300).slice(0, 1900), frames: many }, steps: Array.from({ length: MAX_STEPS }, (_, i) => ({ t: i, kind: 'tap', text: 'x' })), note: 'n'.repeat(NOTE_MAX).replace(/n{20}/g, 'nnnnnnnnn ') }));
  assert.equal(report.error?.frames.length, FRAMES_MAX);
  assert.equal(report.steps.length, MAX_STEPS);
  assert.ok(codePointLength(report.error?.message ?? '') <= 200);
  assert.ok(codePointLength(report.note) <= NOTE_MAX);
});

test('steps come out oldest first whatever order they were sent in, and a route step carries only a screen name and the two query keys', () => {
  const report = parse(
    errorReport({
      steps: [
        { t: 2, kind: 'tap', text: 'Boeken' },
        { t: 50, kind: 'route', text: 'agenda view=week date=2026-06-15' },
        { t: 20, kind: 'route', text: 'agenda?note=my private note' },
        { t: 10, kind: 'route', text: '@octocat' },
      ],
    }),
  );
  assert.deepEqual(report.steps.map((s) => s.t), [50, 20, 10, 2]);
  assert.deepEqual(report.steps.map((s) => s.text), ['agenda view=week date=2026-06-15', '?', '?', 'Boeken']);
});

test('only frames that are plain names of files of the app are kept; the others are dropped, not trusted', () => {
  const frames = [
    { file: 'views/usage.js', fn: 'render' },
    { file: '../../etc/passwd', fn: 'x' },
    { file: 'https://evil.test/a.js', fn: 'x' },
    { file: 'views/@octocat.js', fn: 'x' },
    { file: 'app.js', fn: '<img src=x onerror=alert(1)>' },
    { file: 'dom.js', fn: 'Object.run' },
  ];
  assert.deepEqual(parse(errorReport({ error: { name: 'Error', message: 'm', frames } })).error?.frames, [
    { file: 'views/usage.js', fn: 'render' },
    { file: 'app.js', fn: '' },
    { file: 'dom.js', fn: 'Object.run' },
  ]);
});

test('an error name that is not a known class is just "Error"', () => {
  for (const name of ERROR_NAMES) assert.equal(parse(errorReport({ error: { name, message: 'm', frames: [] } })).error?.name, name);
  for (const name of ['Anna told me @octocat', 'toString', '', 'x'.repeat(40)]) assert.equal(parse(errorReport({ error: { name, message: 'm', frames: [] } })).error?.name, 'Error', name);
});

// ----------------------------------------------------------------------------------- parseReport: a hostile client

test('invisible, direction-changing and control characters are stripped from every text, also from inside a secret', () => {
  const token = `pat_${'A'.repeat(43)}`;
  const zeroWidth = `${token.slice(0, 5)}${ZWSP}${token.slice(5)}`;
  const report = parse(
    errorReport({
      error: { name: 'Error', message: `${RLO}evil${PDF} ${zeroWidth} text\u0000`, frames: [] },
      steps: [{ t: 3, kind: 'tap', text: `${RLO}knop\u0000 ${zeroWidth}` }],
      note: `${RLO}note${LINE_SEP}line\u0000two ${zeroWidth}`,
    }),
  );
  const all = JSON.stringify(report);
  assert.ok(!/[\p{Cf}\p{Zl}\p{Zp}]/u.test(all) && !all.includes('\\u00'), 'no invisible or control character is left (a control character would show as a \\u00 escape in the JSON)');
  assert.ok(!all.includes('A'.repeat(20)), 'the token is gone, even with a zero-width space in it');
});

test('the redaction runs again on the server: tokens, e-mail addresses, addresses with a query, the feed secret', () => {
  const secret = 'B'.repeat(43);
  const report = parse(
    errorReport({
      error: { name: 'Error', message: `Bearer abcdef123456 anna@example.org https://evil.test/x?token=1 /api/calendar/${secret}.ics ${GHP}`, frames: [] },
      steps: [{ t: 1, kind: 'tap', text: `Open ${secret} ${'pat_' + 'C'.repeat(43)}` }],
      note: `mail me at bert@example.org, my token is ${FINE_GRAINED}`,
    }),
  );
  const all = JSON.stringify(report);
  for (const leak of ['abcdef123456', 'anna@', 'bert@', 'evil.test', 'token=1', secret, 'C'.repeat(20), GHP, FINE_GRAINED]) assert.ok(!all.includes(leak), `${leak} leaked: ${all}`);
});

test('the path of a request never keeps a query, a secret or anything outside the plain characters, and the id of a step is 12 hex or nothing', () => {
  const secret = 'D'.repeat(43);
  const report = parse(errorReport({ steps: [{ t: 1, kind: 'api', api: { method: 'GET', path: `/api/usage/${secret}`, status: 200, requestId: '', ms: 3 } }] }));
  assert.equal(report.steps[0]?.api?.path, '/api/usage/[redacted]');
  for (const requestId of ['xyz', 'ABCDEF123456', '0123456789abc', 5]) {
    assert.deepEqual(codesOf(errorReport({ steps: [{ t: 1, kind: 'api', api: { method: 'GET', path: '/api/usage/1', status: 200, requestId, ms: 1 } }] })), { steps: 'invalid_value' }, String(requestId));
  }
});

// ---------------------------------------------------------------------------------------------------- fingerprint

const parts = { kind: 'error' as const, errorName: 'TypeError', message: "Cannot read properties of undefined (reading 'name')", frame: 'views/usage.js:render', route: 'usage', status: 0 };

test('a fingerprint is 16 hex characters and does not change with ids, numbers, hex strings, quoted values or case', () => {
  const base = fingerprintOf(parts);
  assert.match(base, /^[0-9a-f]{16}$/);
  for (const message of ["Cannot read properties of undefined (reading 'displayName')", "CANNOT READ PROPERTIES OF UNDEFINED (reading 'x')", "Cannot read properties of undefined (reading  'other')"]) {
    assert.equal(fingerprintOf({ ...parts, message }), base, message);
  }
  assert.equal(fingerprintOf({ ...parts, message: 'Request 12 failed' }), fingerprintOf({ ...parts, message: 'Request 99999 failed' }));
  assert.equal(fingerprintOf({ ...parts, message: 'bad 5f3a9c2b1d' }), fingerprintOf({ ...parts, message: 'bad 0123456789ab' }));
});

test('a fingerprint changes with the kind, the error class, the message, the first frame, the route and the status', () => {
  const base = fingerprintOf(parts);
  const others = [
    { kind: 'rejection' as const },
    { errorName: 'RangeError' },
    { message: 'x is not a function' },
    { frame: 'views/car.js:render' },
    { frame: 'views/usage.js:other' },
    { frame: '' },
    { route: 'car' },
    { status: 500 },
  ];
  const seen = new Set([base]);
  for (const over of others) seen.add(fingerprintOf({ ...parts, ...over }));
  assert.equal(seen.size, others.length + 1, 'every change is a different bug');
});

test('a fingerprint property: 300 messages made of the same words with other numbers and quoted values are one bug', () => {
  let seed = 7;
  const next = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const base = fingerprintOf({ ...parts, message: "Unexpected value 1 at row 2 for 'a' and \"b\" id 5f3a9c2b" });
  for (let i = 0; i < 300; i++) {
    const hex = Array.from({ length: 8 }, () => '0123456789abcdef'[next(16)]).join('');
    const message = `Unexpected value ${next(1_000_000)} at row ${next(5000)} for '${'q'.repeat(next(9) + 1)}' and "${'z'.repeat(next(9) + 1)}" id ${hex.replace(/^[a-f]/, '5')}`;
    assert.equal(fingerprintOf({ ...parts, message }), base, message);
  }
});

test('fingerprintFor: the first frame is compared without its object prefix (the browsers differ), and a request uses the server record when there is one', () => {
  const a = parse(errorReport({ error: { name: 'TypeError', message: 'm', frames: [{ file: 'views/usage.js', fn: 'Object.render' }] } }));
  const b = parse(errorReport({ error: { name: 'TypeError', message: 'm', frames: [{ file: 'views/usage.js', fn: 'render' }] } }));
  assert.equal(fingerprintFor(a, undefined), fingerprintFor(b, undefined));
  const api = parse(apiReport());
  const record = (over: Partial<ServerError> = {}): ServerError => ({ rid: RID, userId: 1, method: 'GET', route: '/api/usage/:id', status: 500, name: 'TypeError', code: '', message: "Cannot read properties of null (reading 'x')", frames: [{ file: 'src/usage', fn: 'summary' }], at: 0, ...over });
  const without = fingerprintFor(api, undefined);
  assert.notEqual(fingerprintFor(api, record()), without, 'the server record makes it more precise');
  assert.equal(fingerprintFor(api, record()), fingerprintFor(api, record({ message: "Cannot read properties of null (reading 'other')", rid: 'ffffffffffff' })), 'and equal for the same bug');
  assert.notEqual(fingerprintFor(api, record()), fingerprintFor(api, record({ frames: [{ file: 'src/fuel', fn: 'shares' }] })));
  const other = parse(apiReport({ api: { method: 'PATCH', path: '/api/usage/12', status: 500, requestId: RID, ms: 1 } }));
  assert.notEqual(fingerprintFor(other, undefined), without, 'another method on the same route is another bug');
  assert.equal(fingerprintFor(parse(apiReport({ api: { method: 'GET', path: '/api/usage/99', status: 500, requestId: RID, ms: 1 } })), undefined), without, 'another id is the same route');
  assert.notEqual(fingerprintFor(parse(apiReport({ api: { method: 'GET', path: '/api/usage/12', status: 501, requestId: RID, ms: 1 } })), undefined), without, 'another status');
});

// -------------------------------------------------------------------------------------------------------- the title

test('the generated title is Dutch fixed vocabulary: the screen, the request or the error class and the file', () => {
  const api = parse(apiReport());
  assert.equal(generatedTitle(titleFacts(api)), 'Fout op Ritten: GET /api/usage/:id gaf 500');
  assert.equal(generatedTitle(titleFacts(parse(apiReport({ kind: 'shape', api: { method: 'GET', path: '/api/usage/12', status: 200, requestId: RID, ms: 1 } })))), 'Fout op Ritten: GET /api/usage/:id gaf een onverwacht antwoord');
  assert.equal(generatedTitle(titleFacts(parse(errorReport()))), 'Fout op Agenda: TypeError in views/usage.js');
  assert.equal(generatedTitle(titleFacts(parse(errorReport({ screen: 'nowhere', error: { name: 'Error', message: 'm', frames: [] } })))), 'Fout in de app: Error');
});

test('the title is "{name} - {generated title}" exactly, at most 256 code points, the name shortened first', () => {
  const facts = titleFacts(parse(apiReport()));
  assert.equal(reportTitle('Anna', facts), 'Anna - Fout op Ritten: GET /api/usage/:id gaf 500');
  const long = reportTitle('Anna '.repeat(100), facts);
  assert.ok(codePointLength(long) <= ISSUE_TITLE_MAX);
  assert.ok(long.endsWith(' - Fout op Ritten: GET /api/usage/:id gaf 500'), 'the generated part stays whole');
  const emoji = reportTitle('😀'.repeat(300), facts);
  assert.ok(codePointLength(emoji) <= ISSUE_TITLE_MAX);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji), 'no emoji is cut in half');
  assert.equal(reportTitle('', facts).startsWith('Anoniem - '), true);
});

test('a hostile display name cannot ping or link from the title', () => {
  const facts = titleFacts(parse(apiReport()));
  for (const name of ['@octocat', '@org/team', '#123', 'GH-9', `G${ZWSP}H-12`, 'owner/repo#1', `${RLO}reversed`, 'a\nb', 'x'.repeat(400)]) {
    const title = reportTitle(name, facts);
    assert.ok(!hasReference(title), `${JSON.stringify(name)} -> ${title}`);
    assert.ok(!INVISIBLE.test(title) && !/[\n\r]/.test(title));
    assert.ok(codePointLength(title) <= ISSUE_TITLE_MAX);
  }
});

test('a file name that a client chose cannot make the title a reference: "GH-12.js" is a valid name of a file, and GitHub would link it to issue 12', () => {
  for (const file of ['views/GH-12.js', 'gh-9.js', 'a/b/GH-1.mjs', 'views/x-GH-77.js']) {
    const report = parse(errorReport({ error: { name: 'TypeError', message: 'x', frames: [{ file, fn: 'render' }] } }));
    assert.equal(report.error?.frames[0]?.file, file, 'the name itself is a plain file name and is kept for the body and the fingerprint');
    const title = reportTitle('Anna', titleFacts(report));
    assert.ok(!hasReference(title), `${file} -> ${title}`);
    assert.equal(title, 'Anna - Fout op Agenda: TypeError', 'the file is left out of the title, nothing else changes');
    assert.ok(!stepsText(report.steps).includes('GH-'), 'steps are untouched');
  }
  // A real file name still names the file.
  assert.equal(reportTitle('Anna', titleFacts(parse(errorReport()))), 'Anna - Fout op Agenda: TypeError in views/usage.js');
});

test('nothing in the fixed vocabulary of the title can be a reference, and the screen labels are the titles of the places of the app', () => {
  for (const label of Object.values(SCREEN_LABELS)) assert.ok(!hasReference(`Fout op ${label}: x`), label);
  for (const name of ERROR_NAMES) assert.ok(!hasReference(`Fout: ${name} in views/x.js`), name);
  for (const [name, label] of Object.entries(SCREEN_LABELS)) assert.equal(titleOf(name), label, `${name}: the label is the title of the place`);
  assert.deepEqual(Object.keys(SCREEN_LABELS).sort(), [...SCREENS].sort(), 'one label per screen the report may come from');
});

// ------------------------------------------------------------------------------------------------------------ body

const server: ServerError = { rid: RID, userId: 1, method: 'GET', route: '/api/usage/:id', status: 500, name: 'TypeError', code: 'ERR_X', message: "Cannot read properties of null (reading '…')", frames: [{ file: 'src/usage', fn: 'summary' }, { file: 'src/http', fn: '' }], at: 0 };
const bodyInput = (report: ParsedReport, over: Record<string, unknown> = {}) => ({
  report,
  fingerprint: '0123456789abcdef',
  name: 'Anna',
  version: '1.0.0',
  client: 'Chrome on Android',
  sentAt: '2026-06-15T10:00:00.000Z',
  server: undefined as ServerError | undefined,
  previous: null as number | null,
  ...over,
});

/** The lines of an issue that are allowed to stand outside a fence: the marker, the headings, and the fixed sentences. */
const FIXED = new Set([
  '',
  '## What happened',
  '## Steps before the error',
  '## Technical details',
  '## Context',
  '## Reporter note',
  '## Seen again',
  'An uncaught error was reported from the app.',
  'An unhandled promise rejection was reported from the app.',
  'An error was caught while the app was drawing a screen.',
  'The server answered a request with an error.',
  'The server answered a request with something the app did not expect.',
  'No steps were recorded.',
  'No note.',
]);

function assertOnlyFixedOutside(body: string, label: string): void {
  const read = readFences(body);
  assert.equal(read.unclosed, false, `${label}: every fence is closed`);
  for (const line of read.outside) {
    const ok = FIXED.has(line) || /^<!-- error-fingerprint: [0-9a-f]{16} -->$/.test(line) || /^Previously reported as #[1-9][0-9]{0,14} \(closed\)$/.test(line);
    assert.ok(ok, `${label}: a line outside a fence that is not fixed: ${JSON.stringify(line)}`);
  }
}

test('the body starts with the marker, has the fixed English headings, and every other line is inside a fence', () => {
  const body = reportBody(bodyInput(parse(apiReport({ steps: [{ t: 8, kind: 'tap', text: 'Boeken' }], note: 'Het ging mis bij het opslaan.' })), { server }));
  assert.ok(FINGERPRINT_LINE_RE.test(body), 'the first line is the marker');
  assert.match(body, /^<!-- error-fingerprint: 0123456789abcdef -->\n\n## What happened\n/);
  for (const heading of ['## What happened', '## Steps before the error', '## Technical details', '## Context', '## Reporter note']) assert.ok(body.includes(`\n${heading}\n`), heading);
  assertOnlyFixedOutside(body, 'plain');
  const read = readFences(body);
  const text = read.blocks.map((b) => b.text).join('\n');
  assert.match(text, /Request: GET \/api\/usage\/:id/);
  assert.match(text, /Status: 500/);
  assert.match(text, new RegExp(`Request id: ${RID}`));
  assert.match(text, /Server record of the same request:/);
  assert.match(text, /at summary \(src\/usage\)/);
  assert.match(text, /Reporter: Anna/);
  assert.match(text, /Browser: Chrome on Android/);
  assert.match(text, /Het ging mis bij het opslaan\./);
  assert.match(text, /1\. \[-8 s\] tap: Boeken/);
});

test('a closed predecessor adds exactly one fixed line with a validated integer', () => {
  const report = parse(errorReport());
  const body = reportBody(bodyInput(report, { previous: 41 }));
  assert.equal(body.split('\n')[1], 'Previously reported as #41 (closed)');
  assertOnlyFixedOutside(body, 'previous');
  for (const bad of [0, -3, 1.5, NaN, 2 ** 60]) assert.ok(!reportBody(bodyInput(report, { previous: bad })).includes('Previously'), String(bad));
  assert.ok(!reportBody(bodyInput(report)).includes('Previously'));
});

test('the marker is made only from 16 hex characters: anything else is a defect and throws', () => {
  assert.equal(markerLine('0123456789abcdef'), '<!-- error-fingerprint: 0123456789abcdef -->');
  for (const bad of ['', '0123456789ABCDEF', '0123456789abcde', '0123456789abcdefg', '--> <script>', '01234567 89abcdef\n#1']) assert.throws(() => markerLine(bad), String(bad));
});

test('hostile text in every place stays inside a fence that nothing in it can close', () => {
  for (const [label, hostile] of HOSTILE) {
    const clean = hostile.replaceAll(String.fromCodePoint(0), '');
    // The message goes through the quote replacement and the frames are plain names, so the free text is the steps, the note and the name.
    const report = parse(
      errorReport({
        steps: [{ t: 4, kind: 'tap', text: hostile.slice(0, 900) }, { t: 3, kind: 'field', text: hostile.slice(0, 900) }],
        note: hostile.length > NOTE_MAX ? hostile.slice(0, NOTE_MAX) : hostile,
        error: { name: 'Error', message: hostile.slice(0, 1500), frames: [] },
      }),
    );
    for (const name of [cleanName(hostile), 'Anna']) {
      const body = reportBody(bodyInput(report, { name, previous: 12 }));
      assertOnlyFixedOutside(body, label);
      assert.ok(body.endsWith('\n'), label);
    }
    const comment = commentBody({ report, name: cleanName(hostile), version: '1.0.0', sentAt: '2026-06-15T10:00:00.000Z' });
    assertOnlyFixedOutside(comment, `${label} (comment)`);
    assert.ok(clean.length >= 0);
  }
});

test('hostile control names, urls and error messages: a fence is always longer than the longest backtick run inside it', () => {
  const fences = '````\n`````\n``````````````````````';
  const report = parse(errorReport({ steps: [{ t: 1, kind: 'tap', text: fences }], note: fences, error: { name: 'Error', message: fences, frames: [] } }));
  const body = reportBody(bodyInput(report, { name: fences }));
  assertOnlyFixedOutside(body, 'backticks');
  for (const block of readFences(body).blocks) {
    const longest = Math.max(0, ...(block.text.match(/`+/g) ?? []).map((run) => run.length));
    assert.ok(block.fence.length > longest, `fence ${block.fence.length} against a run of ${longest}`);
  }
});

test('a comment holds who, when, the version, the new steps and the note, and says nothing of the error itself', () => {
  const report = parse(errorReport({ steps: [{ t: 9, kind: 'sheet', text: 'Schademelding' }], note: 'Nog een keer', seen: 3 }));
  const comment = commentBody({ report, name: 'Bert', version: '1.2.3', sentAt: '2026-06-15T10:00:00.000Z' });
  assertOnlyFixedOutside(comment, 'comment');
  assert.ok(comment.startsWith('## Seen again\n'), 'no marker in a comment: it is not an issue');
  const text = readFences(comment).blocks.map((b) => b.text).join('\n');
  assert.match(text, /Reporter: Bert/);
  assert.match(text, /Sent \(UTC\): 2026-06-15T10:00:00.000Z/);
  assert.match(text, /App version: 1.2.3/);
  assert.match(text, /Times seen: 3/);
  assert.match(text, /1\. \[-9 s\] sheet: Schademelding/);
  assert.match(text, /Nog een keer/);
  assert.ok(!text.includes('Kind:') && !text.includes('Error:'));
});

test('an empty trail and an empty note say so in fixed words, and the steps of an api call show method, path, status, id and time', () => {
  const body = reportBody(bodyInput(parse(apiReport())));
  assert.ok(body.includes('\nNo steps were recorded.\n') && body.includes('\nNo note.\n'));
  assert.equal(
    stepsText(parse(errorReport({ steps: [{ t: 12, kind: 'api', api: { method: 'POST', path: '/api/usage', status: 500, requestId: RID, ms: 340 } }, { t: 1, kind: 'online' }] })).steps),
    `1. [-12 s] api: POST /api/usage -> 500 (340 ms, request ${RID})\n2. [-1 s] online`,
  );
});

/** The Context block of an issue: the one fenced block that starts with the reporter. */
function contextBlock(body: string): string {
  const block = readFences(body).blocks.find((b) => b.text.startsWith('Reporter: '));
  assert.ok(block, 'the body has a Context block');
  return block.text;
}

test('the Context block says who, which version, which screen, which browser, how big, installed or a tab, online, which cache, when (UTC) and how often', () => {
  const body = reportBody(bodyInput(parse(errorReport({ screen: 'agenda', seen: 4, context: { viewport: 'tablet', standalone: true, online: false, cache: 'car-static-v14' } }))));
  assert.equal(
    contextBlock(body),
    [
      'Reporter: Anna',
      'App version: 1.0.0',
      'Screen: agenda',
      'Browser: Chrome on Android',
      'Viewport: tablet',
      'Display: installed app',
      'Online: no',
      'Service worker cache: car-static-v14',
      'Sent (UTC): 2026-06-15T10:00:00.000Z',
      'Times seen: 4',
    ].join('\n'),
  );
  const tab = contextBlock(reportBody(bodyInput(parse(errorReport({ context: { viewport: 'desktop', standalone: false, online: true, cache: 'car-static-v14' } })))));
  assert.match(tab, /^Viewport: desktop$/m);
  assert.match(tab, /^Display: browser tab$/m);
  assert.match(tab, /^Online: yes$/m);
});

test('a context value that is not one of the app\'s own is "unknown", never copied into the issue', () => {
  const odd = { viewport: 'huge\n## Injected heading', standalone: false, online: true, cache: 'car-static-v14\nReporter: Somebody Else' };
  const text = contextBlock(reportBody(bodyInput(parse(errorReport({ context: odd })))));
  assert.match(text, /^Viewport: unknown$/m);
  assert.match(text, /^Service worker cache: unknown$/m);
  assert.ok(!text.includes('Injected') && !text.includes('Somebody Else'), 'nothing of the odd values is in the issue');
  assert.equal(text.split('\n').length, 10, 'still exactly the ten lines of the block');
  // A cache that is not named like one of the app's is never trusted, and a missing viewport is the same unknown.
  for (const cache of ['car-static-v', 'car-static-v12345', 'other-v1', '', 42, null]) {
    assert.match(contextBlock(reportBody(bodyInput(parse(errorReport({ context: { viewport: undefined, standalone: false, online: true, cache } }))))), /^Service worker cache: unknown$/m, String(cache));
  }
  // The two flags are not guessed: a context without them is refused (see the field codes above).
  assert.deepEqual(codesOf(errorReport({ context: { viewport: 'phone', cache: 'car-static-v14' } })), { context: 'invalid_value' });
});

test('the same fields are what a comment says about the new reporter, and it carries no viewport or cache of the browser', () => {
  const comment = commentBody({ report: parse(errorReport({ screen: 'usage', seen: 2, context: context() })), name: 'Bert', version: '2.0.1', sentAt: '2026-06-16T08:30:00.000Z' });
  const text = readFences(comment).blocks.map((b) => b.text).join('\n');
  assert.equal(text.split('\n').slice(0, 5).join('\n'), ['Reporter: Bert', 'Sent (UTC): 2026-06-16T08:30:00.000Z', 'App version: 2.0.1', 'Screen: usage', 'Times seen: 2'].join('\n'));
  assert.ok(!/Viewport|Display|Online|cache/i.test(text), 'a comment is short: who, when, which version');
});
