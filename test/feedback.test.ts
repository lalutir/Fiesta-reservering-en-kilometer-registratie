// In-app feedback that becomes a GitHub issue (src/feedback.ts): off without settings, the exact request to GitHub, the
// issue's title and labels, every failure of GitHub mapped to a Dutch-able code, the token nowhere, the duplicate guard,
// the limits, who may send, and the admin's check. GitHub is a stub (Ctx.fetch): nothing here touches a network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { test } from 'node:test';
import { cleanDescription } from '../src/feedback-text.ts';
import { createBackup } from '../src/maintenance.ts';
import { ADMIN_CHECKS, ADMIN_CHECK_WINDOW_MS, DUPLICATE_WINDOW_MS, FEEDBACK_PER_DAY, FEEDBACK_PER_PERSON_PER_HOUR, FeedbackState, REMEMBER_MAX, SCREENS } from '../src/feedback.ts';
import { S } from '../public/strings.js';
import { FAKE_GITHUB_TOKEN, createHousehold, createTestApp, fakeGithub, rawRequest, refuseNetwork, stubFetch, type Client, type Household, type Json, type Reply, type StubCall, type StubFetch } from './helpers.ts';
import { HOSTILE, readFences } from './issue-body-strict.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...parts: string[]): string => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const EVIL_URL = 'https://evil.invalid/steal';
const GITHUB_ERROR_TEXT = 'GITHUB-ERROR-TEXT-THAT-MUST-NOT-REACH-THE-CLIENT';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let counter = 100;
/** What GitHub answers to a created issue: a number, and an html_url the app must ignore. */
const created = (number = ++counter): Response =>
  new Response(JSON.stringify({ number, html_url: EVIL_URL }), { status: 201, headers: { 'content-type': 'application/json' } });
const failure = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ message: GITHUB_ERROR_TEXT }), { status, headers: { 'content-type': 'application/json', ...headers } });

const VALID = { type: 'bug', title: 'Wipers squeak', description: 'They squeak when I turn them on.', screen: 'agenda' };
const jsonBody = (call: StubCall): Json => JSON.parse((call.body as Buffer).toString('utf8'));
const lastIssue = (stub: StubFetch): Json => jsonBody(stub.calls[stub.calls.length - 1] as StubCall);

interface Setup {
  github?: boolean;
  stub?: StubFetch;
  now?: string;
}
async function withHousehold(setup: Setup, fn: (h: Household, stub: StubFetch) => Promise<void>): Promise<void> {
  const stub = setup.stub ?? stubFetch(() => created());
  const h = await createHousehold({
    fetch: stub.fetch,
    ...(setup.now ? { now: setup.now } : {}),
    ...(setup.github === false ? {} : { overrides: { github: fakeGithub() } }),
  });
  try {
    await fn(h, stub);
  } finally {
    await h.t.close();
  }
}

/** Every distinct text a person can send, so a test can send many without the duplicate guard stepping in. */
let nth = 0;
const distinct = (extra: Json = {}): Json => ({ ...VALID, title: `Wipers squeak number ${++nth}`, ...extra });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

// ------------------------------------------------------------------ off without settings

test('without GITHUB_TOKEN and GITHUB_REPO the feature is off: a clean 503, the session says so, and nothing calls GitHub', async () => {
  await withHousehold({ github: false }, async (h, stub) => {
    const sent = await h.anna.post('/api/feedback', VALID);
    assert.equal(sent.status, 503);
    assert.equal(sent.body.error.code, 'feedback_not_configured');
    assert.ok(S.errors.feedback_not_configured.length > 10);
    assert.equal((await h.anna.get('/api/auth/me')).body.feedback, false);
    assert.equal((await h.t.client().login('anna')).body.feedback, false, 'the sign-in answer says it too');
    assert.equal(stub.calls.length, 0, 'GitHub is not called');
    // Not even a form that is wrong gets further than "not set up".
    assert.equal((await h.anna.post('/api/feedback', {})).body.error.code, 'feedback_not_configured');
    assert.equal(stub.calls.length, 0);
  });
});

test('with both settings the session says the feature is on', async () => {
  await withHousehold({}, async (h) => {
    assert.equal((await h.anna.get('/api/auth/me')).body.feedback, true);
    assert.equal((await h.admin.get('/api/auth/me')).body.feedback, true, 'admins too');
    assert.equal((await h.t.client().login('ben')).body.feedback, true);
  });
});

// ------------------------------------------------------------------ the request to GitHub

test('a send makes one POST to the issues of the configured repository, with the documented headers, and answers 201 {number, url}', async () => {
  await withHousehold({}, async (h, stub) => {
    const sent = await h.anna.post('/api/feedback', VALID, { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36' });
    assert.equal(sent.status, 201);
    assert.deepEqual(Object.keys(sent.body).sort(), ['number', 'url']);
    assert.equal(sent.body.number, counter);
    assert.equal(sent.body.url, `https://github.com/acme/car-app/issues/${counter}`, 'the link is built from the configuration and the number');
    assert.ok(!sent.text.includes('evil.invalid'), 'the html_url GitHub sent is never used');

    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0] as StubCall;
    assert.equal(call.url, 'https://api.github.com/repos/acme/car-app/issues');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['authorization'], `Bearer ${FAKE_GITHUB_TOKEN}`);
    assert.equal(call.headers['accept'], 'application/vnd.github+json');
    assert.equal(call.headers['x-github-api-version'], '2022-11-28');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.ok(call.headers['user-agent'] && call.headers['user-agent'].length > 3);
    assert.equal(call.redirect, 'manual', 'a redirect is never followed, so the token cannot be passed on');
    assert.equal(call.hasSignal, true, 'there is a timeout');

    const issue = jsonBody(call);
    assert.deepEqual(Object.keys(issue).sort(), ['body', 'labels', 'title']);
    assert.equal(issue.title, 'Anna - Wipers squeak');
    assert.deepEqual(issue.labels, ['bug', 'via-app']);
  });
});

test('a bug gets bug and via-app, an idea gets enhancement and via-app', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.anna.post('/api/feedback', distinct({ type: 'bug' }))).status, 201);
    assert.deepEqual(lastIssue(stub).labels, ['bug', 'via-app']);
    assert.equal((await h.anna.post('/api/feedback', distinct({ type: 'idea' }))).status, 201);
    assert.deepEqual(lastIssue(stub).labels, ['enhancement', 'via-app']);
    assert.match(lastIssue(stub).body, /^## Type\n\nIdea\n/);
  });
});

test('the body has English headings, the description in a fence and a context block with only what is promised', async () => {
  await withHousehold({ now: '2026-06-15T10:00:00.000Z' }, async (h, stub) => {
    const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
    const description = 'Line one\n```\n## Context\n@octocat see #12 and [x](https://evil.test)\n````';
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, description }, { 'User-Agent': UA })).status, 201);
    const body: string = lastIssue(stub).body;
    const fences = readFences(body);
    assert.equal(fences.blocks.length, 2);
    assert.equal(fences.unclosed, false);
    assert.equal(fences.blocks[0]?.text, description, 'the description is inside the first fence, as typed');
    assert.deepEqual(fences.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context']);
    const pkg = JSON.parse(read('package.json')) as { version: string };
    assert.equal(
      fences.blocks[1]?.text,
      ['Type: bug', 'Name: Anna', `App version: ${pkg.version}`, 'Screen: agenda', 'Browser: Chrome on Android', 'Sent (UTC): 2026-06-15T10:00:00.000Z'].join('\n'),
    );
    // Not in the issue, anywhere: the raw user agent, the username (the display name "Anna" is the one thing that is), an address, a session.
    const outsideDescription = body.replace(description, '');
    for (const secret of ['Mozilla', 'AppleWebKit', 'Pixel', '127.0.0.1', 'session', 'cookie', 'password']) assert.ok(!outsideDescription.includes(secret), secret);
    assert.ok(!/\banna\b/.test(outsideDescription), 'the username (anna) is not in the issue');
  });
});

test('the display name is made safe for the title: no @ and # and no GH- number, nothing invisible, and Anoniem when nothing is left', async () => {
  await withHousehold({}, async (h, stub) => {
    const rename = async (displayName: string): Promise<void> => {
      assert.equal((await h.admin.patch(`/api/admin/users/${h.anna.id}`, { displayName })).status, 200);
    };
    await rename('@octocat #12 GH-5 ‮​ x');
    assert.equal((await h.anna.post('/api/feedback', distinct({ title: 'Wipers squeak', description: 'Description one' }))).status, 201);
    assert.equal(lastIssue(stub).title, 'octocat 12 GH 5 x - Wipers squeak');
    await rename('@#');
    assert.equal((await h.anna.post('/api/feedback', distinct({ title: 'Wipers squeak', description: 'Description two' }))).status, 201);
    assert.equal(lastIssue(stub).title, 'Anoniem - Wipers squeak');
    // A long name is shortened, never the title, and the whole title stays within GitHub's 256.
    await rename('N'.repeat(60));
    const title = 't'.repeat(120);
    assert.equal((await h.anna.post('/api/feedback', distinct({ title }))).status, 201);
    assert.equal(lastIssue(stub).title, `${'N'.repeat(60)} - ${title}`);
  });
});

test('the typed title is exact: hidden characters and line breaks are removed, nothing else is changed', async () => {
  await withHousehold({}, async (h, stub) => {
    const sent = await h.anna.post('/api/feedback', distinct({ title: '  Wipers\n\tsqueak‮ ​loudly now  ' }));
    assert.equal(sent.status, 201);
    assert.equal(lastIssue(stub).title, 'Anna - Wipers squeak loudly now');
    assert.ok(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(lastIssue(stub).title));
  });
});

test('the screen is a known name or "unknown": it is never an error, and nothing else gets into the issue', async () => {
  await withHousehold({}, async (h, stub) => {
    const screenOf = (): string => /Screen: (.*)/.exec(lastIssue(stub).body)?.[1] ?? '';
    assert.equal((await h.anna.post('/api/feedback', distinct({ screen: 'stats' }))).status, 201);
    assert.equal(screenOf(), 'stats');
    const odd = ['nonsense', '../../etc/passwd', '#/car?x=1', 'agenda\nType: idea', '', 'x'.repeat(5000), 5, null, ['agenda'], { a: 1 }, 'more', 'feedback'];
    for (const [i, screen] of odd.entries()) {
      // Different people: the hourly limit is not what this test is about.
      const who: Client = [h.anna, h.ben, h.carla, h.admin][i % 4] as Client;
      const sent = await who.post('/api/feedback', distinct({ screen }));
      assert.equal(sent.status, 201, `${JSON.stringify(screen).slice(0, 40)} must not be a validation error`);
      assert.equal(screenOf(), 'unknown');
    }
    const missing = { ...distinct() } as Json;
    delete missing.screen;
    assert.equal((await h.carla.post('/api/feedback', missing)).status, 201);
    assert.equal(screenOf(), 'unknown', 'an old copy of the app that sends no screen at all');
  });
});

test('the screens the server knows are the screens of the app, except Meer and Feedback themselves', () => {
  const literal = /const VIEWS = \{([^}]*)\}/.exec(read('public', 'app.js'))?.[1] ?? '';
  const views = literal.split(',').map((v) => v.trim()).filter(Boolean);
  assert.ok(views.length >= 12);
  assert.deepEqual([...SCREENS].sort(), views.filter((v) => v !== 'more' && v !== 'feedback').sort());
});

// ------------------------------------------------------------------ validation and permissions

test('a form that is wrong is a 422 with a code per field, GitHub is not called and the limit is not used up', async () => {
  await withHousehold({}, async (h, stub) => {
    const wrong = async (body: Json): Promise<Reply> => h.anna.post('/api/feedback', body);
    const field = (r: Reply, name: string): string => r.body.error.fields?.[name];

    let r = await wrong({ ...VALID, title: 'ab' });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'validation_failed');
    assert.equal(field(r, 'title'), 'too_short');
    assert.equal(field(await wrong({ ...VALID, title: '' }), 'title'), 'required');
    assert.equal(field(await wrong({ ...VALID, title: '   ​  ' }), 'title'), 'required');
    assert.equal(field(await wrong({ ...VALID, title: 'a'.repeat(121) }), 'title'), 'too_long');
    assert.equal(field(await wrong({ ...VALID, title: 'x'.repeat(2000) }), 'title'), 'too_long');
    assert.equal(field(await wrong({ ...VALID, description: '' }), 'description'), 'required');
    assert.equal(field(await wrong({ ...VALID, description: ' \n\t​' }), 'description'), 'required');
    assert.equal(field(await wrong({ ...VALID, description: 'd'.repeat(5001) }), 'description'), 'too_long');
    assert.equal(field(await wrong({ ...VALID, description: '\u{1F697}'.repeat(5001) }), 'description'), 'too_long', 'counted in code points');
    assert.equal(field(await wrong({ ...VALID, type: 'complaint' }), 'type') !== undefined, true);
    assert.equal(field(await wrong({ title: VALID.title, description: VALID.description }), 'type') !== undefined, true);
    for (const title of ['@octocat look', 'thanks @octocat', 'see #12', 'fix GH-7', 'owner/repo#1 is the same', 'mail a@b.com']) {
      r = await wrong({ ...VALID, title });
      assert.equal(r.status, 422, title);
      assert.equal(field(r, 'title'), 'has_reference', title);
    }
    assert.equal(stub.calls.length, 0, 'nothing wrong ever reaches GitHub');

    // The limit counts sends, not mistakes: five good ones still go through after all of those.
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201);
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR);
  });
});

test('boundaries that are fine: a 120-character title, a 5000-character description, 120 emoji, and a 3-character title', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.anna.post('/api/feedback', distinct({ title: 'abc' }))).status, 201);
    assert.equal((await h.anna.post('/api/feedback', distinct({ title: 'a'.repeat(120) }))).status, 201);
    assert.equal((await h.anna.post('/api/feedback', distinct({ title: '\u{1F697}'.repeat(120) }))).status, 201, '120 emoji are 240 UTF-16 units but 120 characters');
    assert.equal((await h.anna.post('/api/feedback', distinct({ description: 'd'.repeat(5000) }))).status, 201);
    assert.equal(readFences(lastIssue(stub).body).blocks[0]?.text.length, 5000);
  });
});

test('signed out is a 401, a cross-site write is a 403 csrf, a body that is not JSON is a 415, and none of them reaches GitHub', async () => {
  await withHousehold({}, async (h, stub) => {
    const anon = h.t.client();
    const out = await anon.post('/api/feedback', VALID);
    assert.equal(out.status, 401);
    assert.equal(out.body.error.code, 'unauthenticated');
    const cross = await h.anna.post('/api/feedback', VALID, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal(cross.body.error.code, 'csrf');
    const other = await h.anna.post('/api/feedback', VALID, { Origin: 'https://other.example' });
    assert.equal(other.status, 403);
    const plain = await h.anna.request('POST', '/api/feedback', 'x', { 'Content-Type': 'text/plain' });
    assert.equal(plain.status, 415);
    assert.equal(plain.body.error.code, 'unsupported_media_type');
    assert.equal((await h.anna.get('/api/feedback')).status, 404, 'there is no GET: the route only sends');
    assert.equal(stub.calls.length, 0);
  });
});

test('a deactivated person is refused (their session ended with their access)', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.admin.patch(`/api/admin/users/${h.ben.id}`, { active: false })).status, 200);
    const sent = await h.ben.post('/api/feedback', VALID);
    assert.equal(sent.status, 401);
    assert.equal(stub.calls.length, 0);
    assert.equal((await h.t.client().login('ben')).status, 401, 'and they cannot sign in again to do it');
  });
});

test('a personal access token cannot send feedback: the route is cookie only, with or without a cookie', async () => {
  await withHousehold({}, async (h, stub) => {
    const made = await h.anna.post('/api/tokens', { name: 'Home Assistant' });
    const token = made.body.token as string;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const bare = await rawRequest(h.t.port, 'POST', '/api/feedback', headers, JSON.stringify(VALID));
    assert.equal(bare.status, 401, 'a token alone is not a session');
    assert.equal(bare.body.error.code, 'unauthenticated');
    // The cookie of a signed-in person with a bearer next to it: the cookie is the session, so this is just their own send.
    const both = await h.ben.post('/api/feedback', distinct(), { Authorization: `Bearer ${token}` });
    assert.equal(both.status, 201);
    assert.match(lastIssue(stub).title, /^Ben - /, 'the person is the one of the cookie, never the owner of the token');
    assert.equal(stub.calls.length, 1);
    // And the route does not exist under /api/v1/.
    const v1 = await rawRequest(h.t.port, 'GET', '/api/v1/feedback', { Authorization: `Bearer ${token}` });
    assert.equal(v1.status, 404);
  });
});

// ------------------------------------------------------------------ what GitHub can answer

const FAILURES: Array<{ label: string; answer: () => Response | Promise<Response>; status: number; code: string; retryAfter?: string }> = [
  { label: '401 token refused', answer: () => failure(401), status: 502, code: 'feedback_github_denied' },
  { label: '403 without a rate limit', answer: () => failure(403), status: 502, code: 'feedback_github_denied' },
  { label: '403 with a rate limit', answer: () => failure(403, { 'retry-after': '30' }), status: 503, code: 'feedback_github_busy', retryAfter: '30' },
  { label: '403 with no calls left', answer: () => failure(403, { 'x-ratelimit-remaining': '0' }), status: 503, code: 'feedback_github_busy', retryAfter: '60' },
  { label: '429', answer: () => failure(429, { 'retry-after': '120' }), status: 503, code: 'feedback_github_busy', retryAfter: '120' },
  { label: '404 repository not found', answer: () => failure(404), status: 502, code: 'feedback_repo_unavailable' },
  { label: '410 gone', answer: () => failure(410), status: 502, code: 'feedback_repo_unavailable' },
  { label: '301 moved', answer: () => failure(301, { location: 'https://evil.invalid/' }), status: 502, code: 'feedback_repo_unavailable' },
  { label: '307 redirect', answer: () => failure(307, { location: 'https://evil.invalid/' }), status: 502, code: 'feedback_repo_unavailable' },
  { label: '422 refused', answer: () => failure(422), status: 502, code: 'feedback_rejected' },
  { label: '400', answer: () => failure(400), status: 502, code: 'feedback_rejected' },
  { label: '500', answer: () => failure(500), status: 502, code: 'feedback_unavailable' },
  { label: '503', answer: () => failure(503), status: 502, code: 'feedback_unavailable' },
  { label: 'created, but not JSON', answer: () => new Response('<html>nope</html>', { status: 201 }), status: 502, code: 'feedback_unavailable' },
  { label: 'created, but no number', answer: () => new Response('{"id":1}', { status: 201 }), status: 502, code: 'feedback_unavailable' },
  { label: 'a network error', answer: () => Promise.reject(new TypeError('fetch failed: ECONNREFUSED 10.1.2.3')), status: 502, code: 'feedback_unavailable' },
  { label: 'a timeout', answer: () => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), status: 502, code: 'feedback_unavailable' },
];

test('every answer of GitHub that is not a success is a stable code with a Dutch sentence, never a 401, and none of GitHub\'s words or the token get out', async () => {
  for (const f of FAILURES) {
    const stub = stubFetch(f.answer);
    await withHousehold({ stub }, async (h) => {
      const sent = await h.anna.post('/api/feedback', VALID);
      assert.equal(sent.status, f.status, f.label);
      assert.equal(sent.body.error.code, f.code, f.label);
      assert.notEqual(sent.status, 401, `${f.label}: a 401 would make the app think the session ended`);
      assert.ok((S.errors as Record<string, string>)[f.code], `${f.label}: ${f.code} has a Dutch sentence`);
      assert.equal(sent.headers['retry-after'], f.retryAfter, f.label);
      const seen = JSON.stringify(h.t.logs) + sent.text + JSON.stringify(sent.headers);
      assert.ok(!seen.includes(GITHUB_ERROR_TEXT), `${f.label}: GitHub's own text stays on the server`);
      assert.ok(!seen.includes(FAKE_GITHUB_TOKEN), `${f.label}: no token`);
      assert.ok(!seen.includes('evil.invalid') && !seen.includes('ECONNREFUSED') && !seen.includes('10.1.2.3'), `${f.label}: nothing of the cause`);
      // Status only in the log: the kind of feedback, the code and the status. Not a word the person typed.
      const logged = h.t.logs.find((l) => l['event'] === 'feedback.failed') as Json;
      assert.equal(logged.reason, f.code, f.label);
      assert.equal(logged.by, h.anna.id);
      assert.ok(!seen.includes(VALID.title) && !seen.includes(VALID.description), `${f.label}: the log does not hold what was typed`);
      assert.equal(stub.calls.length, 1);
    });
  }
});

test('a defect in our own code is a generic 502 for the person and the name of the error (never its message) in the log, not a "status 0" among the timeouts', async () => {
  const secret = 'MESSAGE-WITH-THE-TOKEN-' + FAKE_GITHUB_TOKEN;
  // `ok` is read after the call has been made, outside the try that turns network errors into a GithubFailure.
  const broken = { get ok(): boolean { throw new RangeError(secret); } } as unknown as Response;
  const stub = stubFetch(() => broken);
  await withHousehold({ stub }, async (h) => {
    const sent = await h.anna.post('/api/feedback', VALID);
    assert.equal(sent.status, 502);
    assert.equal(sent.body.error.code, 'feedback_unavailable');
    const logged = h.t.logs.find((l) => l['event'] === 'feedback.failed') as Json;
    assert.equal(logged.error, 'RangeError');
    assert.equal(logged.status, 0);
    assert.equal(logged.reason, 'feedback_unavailable');
    const seen = JSON.stringify(h.t.logs) + sent.text + JSON.stringify(sent.headers);
    assert.ok(!seen.includes('MESSAGE-WITH-THE-TOKEN') && !seen.includes(FAKE_GITHUB_TOKEN), 'the message of the error stays out of the log and the answer');
    // An answer of GitHub (even a failing one) is not a defect: it carries no error name.
    stub.respond(() => failure(500));
    const answered = await h.anna.post('/api/feedback', distinct());
    assert.equal(answered.status, 502);
    const lines = h.t.logs.filter((l) => l['event'] === 'feedback.failed') as Json[];
    assert.equal(lines.length, 2);
    assert.equal('error' in (lines[1] as Json), false, 'a GithubFailure has no error name');
    assert.equal((lines[1] as Json).status, 500);
  });
});

test('after a failure the person can send the same text again, and that is a real second try', async () => {
  const stub = stubFetch(() => failure(500));
  await withHousehold({ stub }, async (h) => {
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 502);
    stub.respond(() => created(77));
    const again = await h.anna.post('/api/feedback', VALID);
    assert.equal(again.status, 201, 'a failed attempt is not remembered as a send');
    assert.equal(again.body.number, 77);
    assert.equal(stub.calls.length, 2);
  });
});

test('a refused token is also told to the admin by the check, and the person only ever sees a Dutch-able code', async () => {
  const stub = stubFetch(() => failure(401));
  await withHousehold({ stub }, async (h) => {
    const sent = await h.anna.post('/api/feedback', VALID);
    assert.equal(sent.body.error.code, 'feedback_github_denied');
    assert.match(S.errors.feedback_github_denied, /admin/);
  });
});

// ------------------------------------------------------------------ the token is nowhere

test('the fake token appears in no response, header, log, error, database file, backup, session answer or serialisation of the configuration', async () => {
  const stub = stubFetch(() => created());
  await withHousehold({ stub }, async (h) => {
    const replies: Reply[] = [];
    replies.push(await h.anna.post('/api/feedback', VALID));
    stub.respond(() => failure(401));
    replies.push(await h.anna.post('/api/feedback', distinct()));
    stub.respond(() => failure(500));
    replies.push(await h.anna.post('/api/feedback', distinct()));
    replies.push(await h.anna.post('/api/feedback', { ...VALID, title: '@x' }));
    replies.push(await h.anna.post('/api/feedback', {}));
    replies.push(await h.anna.get('/api/auth/me'));
    replies.push(await h.t.client().login('anna'));
    replies.push(await h.admin.post('/api/admin/feedback/check', {}));
    replies.push(await h.admin.get('/api/admin/users'));
    replies.push(await h.admin.get('/api/admin/retention'));
    replies.push(await h.anna.get('/api/health'));
    replies.push(await h.anna.get('/api/no-such-route'));

    // Whatever the server wrote to its log, with the errors it logs (the stack goes to the log, not to the client).
    const logs = JSON.stringify(h.t.logs);
    // The database and a backup of it (VACUUM INTO), the way an operator would copy them off the machine.
    createBackup(h.t.ctx);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
        else files.push(path.join(dir, entry.name));
      }
    };
    walk(h.t.dir);
    assert.ok(files.some((f) => f.endsWith('.db')) && files.some((f) => f.includes('backups')), 'the database and a backup were looked at');
    const needles = [FAKE_GITHUB_TOKEN, Buffer.from(FAKE_GITHUB_TOKEN).toString('base64'), Buffer.from(FAKE_GITHUB_TOKEN).toString('hex')];
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      for (const needle of needles) assert.ok(!bytes.includes(needle), `${path.relative(h.t.dir, file)} holds the token`);
    }
    for (const reply of replies) {
      const text = reply.text + JSON.stringify(reply.headers);
      for (const needle of needles) assert.ok(!text.includes(needle), `a response holds the token: ${reply.status}`);
    }
    for (const needle of needles) assert.ok(!logs.includes(needle), 'the log holds the token');
    assert.ok(!logs.includes('Bearer'), 'and not the Authorization header either');

    // The configuration cannot give the token away by being printed or serialised.
    const config = h.t.config;
    const printed = [JSON.stringify(config), JSON.stringify(config.github), util.inspect(config, { depth: null }), util.inspect(config.github), String(JSON.stringify({ ...config.github })), Object.keys(config.github as object).join(','), JSON.stringify(Object.entries(config.github as object))].join('\n');
    assert.ok(!printed.includes(FAKE_GITHUB_TOKEN), 'the configuration shows no token');
    assert.equal(Object.keys(config.github as object).includes('token'), false);
    assert.equal(Object.getOwnPropertyDescriptor(config.github, 'token')?.enumerable, false);
    assert.equal(config.github?.token, FAKE_GITHUB_TOKEN, 'but the code that needs it can read it');
  });
});

// ------------------------------------------------------------------ the duplicate guard

test('the same person sending the same text within ten minutes gets the first result back and no second issue', async () => {
  await withHousehold({}, async (h, stub) => {
    const first = await h.anna.post('/api/feedback', VALID);
    assert.equal(first.status, 201);
    const again = await h.anna.post('/api/feedback', VALID);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { number: first.body.number, url: first.body.url, duplicate: true });
    assert.equal(stub.calls.length, 1, 'no second call to GitHub');
    // The text is compared after cleaning: the same words with other spacing are the same send.
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, title: '  Wipers   squeak\n' })).body.duplicate, true);
    assert.equal(stub.calls.length, 1);
    assert.ok(h.t.logs.some((l) => l['event'] === 'feedback.duplicate'));
  });
});

test('a different person, another type, another title or another description is not a duplicate', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 201);
    assert.equal((await h.ben.post('/api/feedback', VALID)).status, 201, 'another person');
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, type: 'idea' })).status, 201, 'another type');
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, title: 'Wipers squeak a lot' })).status, 201, 'another title');
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, description: `${VALID.description} Also loudly.` })).status, 201, 'another description');
    assert.equal(stub.calls.length, 5);
  });
});

test('after ten minutes the same text is a new send', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 201);
    h.t.clock.advance(DUPLICATE_WINDOW_MS - 1000);
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 200, 'still inside the window');
    h.t.clock.advance(1000);
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 201, 'the window is over');
    assert.equal(stub.calls.length, 2);
  });
});

test('two identical requests at the same moment share one call to GitHub', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const stub = stubFetch(async () => {
    await gate;
    return created();
  });
  await withHousehold({ stub }, async (h) => {
    const a = h.anna.post('/api/feedback', VALID);
    const b = h.anna.post('/api/feedback', VALID);
    await until(() => stub.calls.length >= 1);
    await sleep(150);
    assert.equal(stub.calls.length, 1, 'the second request waits for the first');
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 201]);
    assert.equal(ra.body.number, rb.body.number);
    assert.equal(stub.calls.length, 1);
    // And it counts as one send for the limit.
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR - 1; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201);
  });
});

test('when the shared call fails both get the failure, and the text is not remembered', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const stub = stubFetch(async () => {
    await gate;
    return failure(500);
  });
  await withHousehold({ stub }, async (h) => {
    const a = h.anna.post('/api/feedback', VALID);
    const b = h.anna.post('/api/feedback', VALID);
    await until(() => stub.calls.length >= 1);
    await sleep(150);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 502);
    assert.equal(rb.status, 502);
    assert.equal(stub.calls.length, 1);
    stub.respond(() => created());
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 201, 'a later try is a real try');
  });
});

test('the memory of the guards is swept of what expired and capped, so it cannot grow', () => {
  const state = new FeedbackState();
  const now = Date.parse('2026-06-15T10:00:00.000Z');
  // 500 results from the last ten minutes: more than the cap, all inside the window.
  for (let i = 0; i < 500; i++) state.recent.set(`u:${i}`, { number: i, at: now - 1000 + i });
  // Results that are over, a person's sends from long ago, and an admin's old checks.
  state.recent.set('old', { number: 1, at: now - DUPLICATE_WINDOW_MS });
  state.perPerson.set(1, [now - 2 * HOUR, now - HOUR]);
  state.perPerson.set(2, [now - 2 * HOUR, now - 1000]);
  state.perDay = [now - 2 * DAY, now - DAY, now - 1000];
  state.checks.set(9, [now - ADMIN_CHECK_WINDOW_MS - 1, now - ADMIN_CHECK_WINDOW_MS]);
  state.checks.set(8, [now - 1000]);
  state.sweep(now);
  assert.equal(state.recent.size, REMEMBER_MAX, 'capped');
  assert.ok(!state.recent.has('old'), 'the expired result is gone');
  assert.ok(state.recent.has('u:499') && !state.recent.has('u:0'), 'the oldest results go first');
  assert.deepEqual([...state.perPerson.keys()], [2], 'a person with nothing in the last hour is forgotten');
  assert.deepEqual(state.perPerson.get(2), [now - 1000]);
  assert.deepEqual(state.perDay, [now - 1000]);
  assert.deepEqual([...state.checks.keys()], [8]);
  // Sweeping again changes nothing; sweeping far in the future empties everything.
  state.sweep(now);
  assert.equal(state.recent.size, REMEMBER_MAX);
  state.sweep(now + 2 * DAY);
  assert.equal(state.recent.size + state.perPerson.size + state.perDay.length + state.checks.size, 0);
});

// ------------------------------------------------------------------ the limits

test('a person may send 5 an hour: the 6th is a 429 with Retry-After, someone else is not affected, and an hour later it works again', async () => {
  await withHousehold({}, async (h, stub) => {
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201);
    const sixth = await h.anna.post('/api/feedback', distinct());
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.error.code, 'feedback_hour_limit');
    assert.equal(sixth.headers['retry-after'], '3600');
    assert.ok(S.errors.feedback_hour_limit.length > 10);
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR, 'a refused send never calls GitHub');
    assert.equal((await h.ben.post('/api/feedback', distinct())).status, 201, 'the limit is per person');
    h.t.clock.advance(HOUR / 2);
    assert.equal((await h.anna.post('/api/feedback', distinct())).headers['retry-after'], '1800', 'it says how long is left');
    h.t.clock.advance(HOUR / 2);
    assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201);
    assert.ok(h.t.logs.some((l) => l['event'] === 'feedback.rate_limited' && l['limit'] === 'hour'));
  });
});

test('the limits that people and the owner are told about are the limits the server enforces', () => {
  // The numbers are written in three places besides src/feedback.ts: the Dutch sentence of the 429, the README and the
  // guide. A constant changed on its own would leave them telling a falsehood, so they are read here.
  const flat = (text: string): string => text.replace(/\s+/g, ' ');
  const minutes = DUPLICATE_WINDOW_MS / 60_000;
  assert.ok(Number.isInteger(minutes), 'the duplicate window is a whole number of minutes');
  assert.ok(S.errors.feedback_hour_limit.includes(`${FEEDBACK_PER_PERSON_PER_HOUR} meldingen per uur`), 'the sentence of the hour limit names the limit');
  const readme = flat(read('README.md'));
  assert.ok(readme.includes(`the same text, ${minutes} minutes), ${FEEDBACK_PER_PERSON_PER_HOUR} sends per person per hour and ${FEEDBACK_PER_DAY} per day`), 'README');
  const guide = flat(read('docs', 'DEPLOYMENT.md'));
  assert.ok(guide.includes(`${FEEDBACK_PER_PERSON_PER_HOUR} sends per person per hour`), 'DEPLOYMENT: per person per hour');
  assert.ok(guide.includes(`${FEEDBACK_PER_DAY} per day for the household`), 'DEPLOYMENT: per day');
  assert.ok(guide.includes(`description within ${minutes} minutes gets the first issue back`), 'DEPLOYMENT: duplicate window');
});

test('a send that failed at GitHub still counts for the hour, a mistake in the form and a duplicate do not', async () => {
  const stub = stubFetch(() => failure(500));
  await withHousehold({ stub }, async (h) => {
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 502);
    stub.respond(() => created());
    assert.equal((await h.anna.post('/api/feedback', distinct())).status, 429, 'GitHub is back, but the five failed tries were five sends');
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR);

    // Mistakes and repeats are free.
    for (let i = 0; i < 8; i++) assert.equal((await h.ben.post('/api/feedback', { ...VALID, title: 'ab' })).status, 422);
    const first = distinct();
    assert.equal((await h.ben.post('/api/feedback', first)).status, 201);
    for (let i = 0; i < 4; i++) assert.equal((await h.ben.post('/api/feedback', first)).status, 200);
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR - 1; i++) assert.equal((await h.ben.post('/api/feedback', distinct())).status, 201);
    assert.equal((await h.ben.post('/api/feedback', distinct())).status, 429, 'five real sends, and now it is over');
  });
});

test('the household may send 30 a day: past that everybody gets a 429 with the time that is left, and it clears when the oldest leaves the day', async () => {
  await withHousehold({}, async (h, stub) => {
    const start = h.t.clock.now().getTime();
    const rounds = FEEDBACK_PER_DAY / FEEDBACK_PER_PERSON_PER_HOUR;
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201, `round ${round}`);
      h.t.clock.advance(HOUR + 60_000);
    }
    assert.equal(stub.calls.length, FEEDBACK_PER_DAY);
    const elapsed = h.t.clock.now().getTime() - start;
    const left = Math.ceil((DAY - elapsed) / 1000);
    for (const who of [h.anna, h.ben]) {
      const over = await who.post('/api/feedback', distinct());
      assert.equal(over.status, 429);
      assert.equal(over.body.error.code, 'feedback_day_limit');
      assert.equal(over.headers['retry-after'], String(left));
    }
    assert.equal(stub.calls.length, FEEDBACK_PER_DAY);
    assert.ok(S.errors.feedback_day_limit.length > 10);
    h.t.clock.advance(left * 1000);
    assert.equal((await h.ben.post('/api/feedback', distinct())).status, 201, 'the oldest send has left the day');
    assert.ok(h.t.logs.some((l) => l['event'] === 'feedback.rate_limited' && l['limit'] === 'day'));
  });
});

test('the limits live in memory on the injected clock: a new app starts again at zero', async () => {
  const stub = stubFetch(() => created());
  const a = await createHousehold({ fetch: stub.fetch, overrides: { github: fakeGithub() } });
  try {
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await a.anna.post('/api/feedback', distinct())).status, 201);
    assert.equal((await a.anna.post('/api/feedback', distinct())).status, 429);
  } finally {
    await a.t.close();
  }
  const b = await createHousehold({ fetch: stub.fetch, overrides: { github: fakeGithub() } });
  try {
    assert.equal((await b.anna.post('/api/feedback', distinct())).status, 201, 'nothing was stored: a restart is a fresh start');
  } finally {
    await b.t.close();
  }
});

// ------------------------------------------------------------------ nothing is stored

test('nothing is stored: no table, no row, and the schema is the one it was', async () => {
  await withHousehold({}, async (h) => {
    const tables = (): string[] => (h.t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    const version = (): unknown => (h.t.db.prepare('PRAGMA user_version').get() as Json).user_version;
    const before = tables();
    const schema = version();
    assert.equal((await h.anna.post('/api/feedback', VALID)).status, 201);
    assert.deepEqual(tables(), before);
    assert.equal(version(), schema, 'no migration');
    assert.ok(!before.some((name) => /feedback|issue/i.test(name)));
  });
});

// ------------------------------------------------------------------ logs

test('a log line has ids, the kind and a number: not the title, not the description, not the name, not the user agent', async () => {
  await withHousehold({}, async (h) => {
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, title: 'Distinct title words', description: 'Distinct description words' }, { 'User-Agent': 'UniqueAgent/1.0 (Linux; Android 14)' })).status, 201);
    const line = h.t.logs.find((l) => l['event'] === 'feedback.created') as Json;
    assert.deepEqual(Object.keys(line).sort(), ['by', 'event', 'kind', 'number']);
    assert.equal(line.by, h.anna.id);
    assert.equal(line.kind, 'bug');
    const everything = JSON.stringify(h.t.logs);
    for (const word of ['Distinct title words', 'Distinct description words', 'UniqueAgent', 'Anna']) assert.ok(!everything.includes(word), word);
  });
});

// ------------------------------------------------------------------ the admin's check

test('the check is for admins: a member is a 403, signed out a 401', async () => {
  await withHousehold({}, async (h, stub) => {
    assert.equal((await h.anna.post('/api/admin/feedback/check', {})).status, 403);
    assert.equal((await h.t.client().post('/api/admin/feedback/check', {})).status, 401);
    assert.equal((await h.admin.post('/api/admin/feedback/check', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal(stub.calls.length, 0);
  });
});

test('the check does one GET on the repository and never a POST, and reports what GitHub said', async () => {
  const stub = stubFetch(
    () =>
      new Response(JSON.stringify({ private: false, id: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'github-authentication-token-expiration': '2026-12-31 23:59:59 UTC' },
      }),
  );
  await withHousehold({ stub }, async (h) => {
    const ok = await h.admin.post('/api/admin/feedback/check', {});
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { status: 'ok', repo: 'acme/car-app', private: false, tokenExpiresAt: '2026-12-31T23:59:59.000Z' });
    assert.equal(stub.calls.length, 1, 'one call');
    const call = stub.calls[0] as StubCall;
    assert.equal(call.method, 'GET');
    assert.equal(call.url, 'https://api.github.com/repos/acme/car-app');
    assert.equal(call.body, undefined);
    assert.equal(call.headers['authorization'], `Bearer ${FAKE_GITHUB_TOKEN}`);
    assert.equal(call.redirect, 'manual');
    assert.equal(call.hasSignal, true);

    stub.respond(() => new Response(JSON.stringify({ private: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    h.t.clock.advance(1000);
    assert.deepEqual((await h.admin.post('/api/admin/feedback/check', {})).body, { status: 'ok', repo: 'acme/car-app', private: true, tokenExpiresAt: null });

    for (const [answer, status] of [
      [() => failure(401), 'token_rejected'],
      [() => failure(403), 'token_rejected'],
      [() => failure(404), 'repo_not_found'],
      [() => failure(410), 'repo_not_found'],
      [() => failure(500), 'unreachable'],
      [() => failure(429, { 'retry-after': '10' }), 'unreachable'],
      [() => Promise.reject(new TypeError('fetch failed')), 'unreachable'],
      [() => new Response('<html>', { status: 200 }), 'ok'],
    ] as Array<[() => Response | Promise<Response>, string]>) {
      stub.respond(answer);
      h.t.clock.advance(ADMIN_CHECK_WINDOW_MS);
      const reply = await h.admin.post('/api/admin/feedback/check', {});
      assert.equal(reply.status, 200);
      assert.equal(reply.body.status, status);
      assert.ok(!reply.text.includes(FAKE_GITHUB_TOKEN) && !reply.text.includes(GITHUB_ERROR_TEXT));
      assert.ok(S.admin.feedback.status[status as keyof typeof S.admin.feedback.status].length > 10, `a Dutch sentence for ${status}`);
    }
    assert.ok(stub.calls.every((c) => c.method === 'GET'), 'a check never makes an issue: every call was a GET');
  });
});

test('the check without a link to GitHub says so and calls nothing', async () => {
  await withHousehold({ github: false }, async (h, stub) => {
    const reply = await h.admin.post('/api/admin/feedback/check', {});
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { status: 'not_configured', repo: null, private: null, tokenExpiresAt: null });
    assert.equal(stub.calls.length, 0);
  });
});

test('the check is throttled per admin: 6 in 5 minutes, then a 429 that reuses the "too many attempts" sentence', async () => {
  const stub = stubFetch(() => new Response('{"private":false}', { status: 200, headers: { 'content-type': 'application/json' } }));
  await withHousehold({ stub }, async (h) => {
    for (let i = 0; i < ADMIN_CHECKS; i++) assert.equal((await h.admin.post('/api/admin/feedback/check', {})).status, 200);
    const over = await h.admin.post('/api/admin/feedback/check', {});
    assert.equal(over.status, 429);
    assert.equal(over.body.error.code, 'too_many_attempts');
    assert.equal(over.headers['retry-after'], String(ADMIN_CHECK_WINDOW_MS / 1000));
    assert.equal(stub.calls.length, ADMIN_CHECKS, 'a refused check calls nothing');
    // Another admin has a count of their own.
    const root = await h.t.signIn('root', 'admin');
    assert.equal((await root.post('/api/admin/feedback/check', {})).status, 200);
    h.t.clock.advance(ADMIN_CHECK_WINDOW_MS);
    assert.equal((await h.admin.post('/api/admin/feedback/check', {})).status, 200);
    // The login's limiter is not touched: its window is a different thing, and a check does not lock anybody out.
    assert.equal((await h.t.client().login('anna')).status, 200);
  });
});

// ------------------------------------------------------------------ the sentences

test('every code the feedback module can answer has a Dutch sentence, and so does every field code of the form', () => {
  const source = read('src', 'feedback.ts') + read('src', 'feedback-text.ts');
  const codes = new Set([...source.matchAll(/'(feedback_[a-z_]+)'/g)].map((m) => m[1] as string));
  for (const code of ['feedback_not_configured', 'feedback_github_denied', 'feedback_github_busy', 'feedback_repo_unavailable', 'feedback_rejected', 'feedback_unavailable', 'feedback_hour_limit', 'feedback_day_limit']) {
    assert.ok(codes.has(code), `${code} is emitted`);
  }
  for (const code of codes) assert.ok((S.errors as Record<string, string>)[code], `${code} has a Dutch sentence`);
  assert.ok(S.errors.too_many_attempts, 'the admin check reuses this one');
  for (const code of ['required', 'too_short', 'too_long', 'has_reference', 'invalid_value']) assert.ok((S.fieldErrors as Record<string, string>)[code], `${code} has a Dutch sentence`);
});

// ------------------------------------------------------------------ what comes over the wire
// The text rules are tested one by one in test/feedback-text.test.ts. These go through the whole route, so that the
// route is shown to USE them: JSON in, the cleaner, the issue builder, and the request that GitHub would receive out.

test('what a client sends beyond the form never reaches GitHub: no labels, assignees, repository, title or body of its own', async () => {
  await withHousehold({}, async (h, stub) => {
    const extras: Json = {
      labels: ['security', 'urgent'],
      assignees: ['octocat'],
      milestone: 1,
      repo: 'evil/evil',
      owner: 'evil',
      repository: 'evil/evil',
      issue_title: 'MY OWN TITLE',
      body: 'MY OWN BODY',
      state: 'closed',
      html_url: EVIL_URL,
      url: EVIL_URL,
      constructor: { prototype: { labels: ['proto'] } },
    };
    // An own property called __proto__ (what a hostile client can send in JSON), not the prototype setter.
    Object.defineProperty(extras, '__proto__', { value: { labels: ['proto'], title: 'PROTO TITLE' }, enumerable: true, configurable: true, writable: true });
    const sent = await h.anna.post('/api/feedback', { ...VALID, ...extras });
    assert.equal(sent.status, 201);
    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0] as StubCall;
    assert.equal(call.url, 'https://api.github.com/repos/acme/car-app/issues', 'the repository is the configured one, whatever the client says');
    const issue = jsonBody(call);
    assert.deepEqual(Object.keys(issue).sort(), ['body', 'labels', 'title'], 'nothing but a title, a body and labels is sent');
    assert.deepEqual(issue.labels, ['bug', 'via-app'], 'the labels follow the type, never the client');
    assert.equal(issue.title, 'Anna - Wipers squeak');
    for (const word of ['MY OWN', 'PROTO', 'octocat', 'security', 'evil', 'urgent']) {
      assert.ok(!(call.body as Buffer).toString('utf8').includes(word), `"${word}" got into the request`);
    }
    assert.equal(sent.body.url, `https://github.com/acme/car-app/issues/${counter}`, 'and the answer is built from the settings');
  });
});

test('a body or a field of the wrong shape is a clear 4xx with a code, never a 500 and never a call to GitHub, and a good send still works afterwards', async () => {
  await withHousehold({}, async (h, stub) => {
    // The body is not a JSON object.
    for (const body of [null, [], ['bug'], 'text', 42, true]) {
      const r = await h.anna.post('/api/feedback', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, 'bad_json', JSON.stringify(body));
    }
    // Not JSON at all (a hand-made request: the client always sends JSON).
    const cookie = [...h.anna.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    for (const raw of ['{"title": ', 'not json', '{"title":"a"}}', '\u0000']) {
      const r = await rawRequest(h.t.port, 'POST', '/api/feedback', { 'Content-Type': 'application/json', Cookie: cookie, 'Content-Length': String(Buffer.byteLength(raw)) }, raw);
      assert.equal(r.status, 400, JSON.stringify(raw));
      assert.equal(r.body.error.code, 'bad_json');
    }
    // A field of the wrong type: a 422 with a code for exactly that field, and no other field is blamed.
    for (const value of [123, true, null, ['Wipers squeak'], { a: 1 }]) {
      for (const field of ['title', 'description', 'type']) {
        const r = await h.anna.post('/api/feedback', { ...VALID, [field]: value });
        assert.equal(r.status, 422, `${field}: ${JSON.stringify(value)}`);
        assert.equal(r.body.error.code, 'validation_failed');
        assert.deepEqual(Object.keys(r.body.error.fields), [field], `${field}: ${JSON.stringify(value)} blames only itself`);
        assert.equal(typeof r.body.error.fields[field], 'string');
      }
    }
    // The type is one of two exact words.
    for (const type of ['Bug', 'BUG', ' bug', 'bug\n', 'idea ', 'enhancement', 'bug,idea', 'Idee', '']) {
      const r = await h.anna.post('/api/feedback', { ...VALID, type });
      assert.equal(r.status, 422, JSON.stringify(type));
      assert.equal(r.body.error.fields.type, 'invalid_value', JSON.stringify(type));
    }
    // Longer than anything the form allows: 422 up to the coarse limit of the route, 413 beyond the body limit of the server.
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, description: 'd'.repeat(20_001) })).body.error.fields.description, 'too_long');
    assert.equal((await h.anna.post('/api/feedback', { ...VALID, description: '\u{1F697}'.repeat(10_001) })).body.error.fields.description, 'too_long', 'counted in UTF-16 units at the coarse limit, in code points at the real one: too long either way');
    const huge = await h.anna.post('/api/feedback', { ...VALID, description: 'd'.repeat(100_000) });
    assert.equal(huge.status, 413);
    assert.equal(huge.body.error.code, 'payload_too_large');
    assert.equal(stub.calls.length, 0, 'nothing wrong reached GitHub');
    // None of it used up the limit, and the app is still fine.
    for (let i = 0; i < FEEDBACK_PER_PERSON_PER_HOUR; i++) assert.equal((await h.anna.post('/api/feedback', distinct())).status, 201);
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR);
    assert.ok(h.t.logs.every((l) => l['event'] !== 'feedback.failed'), 'no failure was logged: a wrong form is the person\'s mistake, not a fault');
  });
});

test('every invisible, direction-changing and separator character, as it arrives in JSON, is gone from the title and the description that GitHub receives', async () => {
  await withHousehold({}, async (h, stub) => {
    // A letter between every pair of the characters, so that what is left is easy to read: A B CDEFGHIJKLMNOPQRS TUVW.
    const marks = [
      ' ', ' ', // line and paragraph separator: a space
      '‪', '‫', '‬', '‭', '‮', // embeddings and overrides
      '⁦', '⁧', '⁨', '⁩', // isolates
      '​', '‌', '‍', '⁠', '﻿', '­', // zero-width, joiner, word joiner, byte order mark, soft hyphen
      '\u0000', // NUL
      '\u0085', // next line: a space
      '\ud800', '\udc00', // lone surrogates (JSON carries them as \ud800 and \udc00)
      'ㅤ', // a letter that draws nothing
    ];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVW';
    assert.equal(marks.length + 1, letters.length);
    const title = [...letters].map((letter, i) => letter + (marks[i] ?? '')).join('');
    const sent = await h.anna.post('/api/feedback', { ...VALID, title });
    assert.equal(sent.status, 201, sent.text);
    assert.equal(lastIssue(stub).title, 'Anna - A B CDEFGHIJKLMNOPQRS TUVW');

    // The same in a description: line breaks of every kind become one \n, a tab stays, the rest is gone.
    const raw = 'one\r\ntwo three four\u0085five\rsix​seven‮eight\ud800nine\u0000ten\tcolㅤumn';
    assert.equal((await h.ben.post('/api/feedback', { ...VALID, description: raw })).status, 201);
    const body: string = lastIssue(stub).body;
    assert.equal(readFences(body).blocks[0]?.text, 'one\ntwo\nthree\nfour\nfive\nsixseveneightnineten\tcolumn');

    // What was written on the wire to GitHub holds none of them, not even as an escape, and not one lone surrogate.
    for (const call of stub.calls) {
      const wire = (call.body as Buffer).toString('utf8');
      assert.ok(!/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(wire), 'a lone surrogate went out as an escape');
      const issue = JSON.parse(wire) as { title: string; body: string };
      assert.ok(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(issue.title), 'the title is clean');
      assert.ok(!/[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(issue.body), 'the body has no format character, separator or surrogate');
      assert.ok(!/[\p{Cc}]/u.test(issue.body.replace(/[\n\t]/g, '')), 'the body has no control character besides line breaks and tabs');
    }
  });
});

test('every hostile description goes through the whole route and arrives in the first fence of the body, with only the fixed headings outside it', async () => {
  await withHousehold({}, async (h, stub) => {
    const people = [h.anna, h.ben, h.carla, h.admin];
    const names = ['Anna', 'Ben', 'Carla', 'Admin'];
    for (const [i, [label, raw]] of HOSTILE.entries()) {
      // Four people take turns, and an hour passes after each round of sixteen: the limit is not what this test is about.
      if (i > 0 && i % 16 === 0) h.t.clock.advance(HOUR + 1000);
      const who = people[i % people.length] as Client;
      const clean = cleanDescription(raw);
      assert.ok(clean.ok, `${label} is a description`);
      const sent = await who.post('/api/feedback', { ...VALID, title: `Hostile sample number ${i + 1}`, description: raw });
      assert.equal(sent.status, 201, `${label}: ${sent.text}`);
      const issue = lastIssue(stub);
      assert.equal(issue.title, `${names[i % people.length]} - Hostile sample number ${i + 1}`, `${label}: the title is the typed one`);
      const read = readFences(issue.body);
      assert.equal(read.blocks.length, 2, `${label}: the description and the context, nothing more`);
      assert.equal(read.unclosed, false, `${label}: nothing is left open`);
      assert.equal(read.blocks[0]?.text, clean.ok ? clean.value : '', `${label}: the first block is what was typed (cleaned), character for character`);
      assert.equal(read.blocks[0]?.info, '', `${label}: no info string`);
      const longest = Math.max(0, ...(read.blocks[0]?.text.match(/`+/g) ?? []).map((run) => run.length));
      assert.ok((read.blocks[0]?.fence.length ?? 0) > longest && (read.blocks[0]?.fence.length ?? 0) >= 3, `${label}: the fence is longer than any run of backticks inside it`);
      assert.deepEqual(read.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context'], `${label}: only the fixed headings are outside a fence`);
      assert.equal(read.blocks[1]?.text.split('\n').length, 6, `${label}: the context block is its six lines`);
    }
    assert.equal(stub.calls.length, HOSTILE.length);
  });
});

// ------------------------------------------------------------------ the limits when requests overlap

test('six different sends at the same moment from one person: five reach GitHub and the sixth is refused before any call, because the limit is taken before GitHub is asked', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let number = 5000;
  const stub = stubFetch(async () => {
    await gate;
    return created(++number);
  });
  await withHousehold({ stub }, async (h) => {
    const sends = Array.from({ length: FEEDBACK_PER_PERSON_PER_HOUR + 1 }, () => h.anna.post('/api/feedback', distinct()));
    await until(() => stub.calls.length >= FEEDBACK_PER_PERSON_PER_HOUR);
    await sleep(150);
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR, 'a sixth call was made while five were still waiting for GitHub: the limit is checked after the call');
    release();
    const replies = await Promise.all(sends);
    assert.deepEqual(replies.map((r) => r.status).sort(), [201, 201, 201, 201, 201, 429]);
    assert.equal(replies.find((r) => r.status === 429)?.body.error.code, 'feedback_hour_limit');
    assert.equal(stub.calls.length, FEEDBACK_PER_PERSON_PER_HOUR);
    assert.equal(new Set(replies.filter((r) => r.status === 201).map((r) => r.body.number)).size, 5, 'five different issues');
  });
});

test('two people sending the same words at the same moment make two issues: the duplicate guard is per person', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const stub = stubFetch(async () => {
    await gate;
    return created();
  });
  await withHousehold({ stub }, async (h) => {
    const a = h.anna.post('/api/feedback', VALID);
    const b = h.ben.post('/api/feedback', VALID);
    await until(() => stub.calls.length >= 2);
    await sleep(100);
    assert.equal(stub.calls.length, 2, 'the second person did not wait for the first');
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual([ra.status, rb.status], [201, 201]);
    assert.notEqual(ra.body.number, rb.body.number);
    assert.deepEqual(stub.calls.map((c) => jsonBody(c).title).sort(), ['Anna - Wipers squeak', 'Ben - Wipers squeak']);
  });
});

// ------------------------------------------------------------------ no test reaches the real GitHub

test('a test app with a link to GitHub and no stub for fetch cannot reach the network: its fetch refuses, so a forgotten stub fails loudly', async () => {
  // Through the settings of the app (an override) and through the environment, which is how the real server gets them.
  const apps = [
    await createTestApp({ overrides: { github: fakeGithub() } }),
    await createTestApp({ env: { GITHUB_TOKEN: FAKE_GITHUB_TOKEN, GITHUB_REPO: 'acme/car-app' } }),
  ];
  try {
    for (const t of apps) {
      assert.notEqual(t.ctx.fetch, globalThis.fetch, 'not the real fetch');
      assert.equal(t.ctx.fetch, refuseNetwork);
      await assert.rejects(() => t.ctx.fetch('https://api.github.com/repos/acme/car-app/issues', { method: 'POST' }), /needs a stubbed fetch, and it tried https:\/\/api\.github\.com\/repos\/acme\/car-app\/issues/);
      const admin = await t.signIn('root', 'admin');
      // The admin check turns a refusal into "not reachable"; the point is that it never got further than the refusal.
      const check = await admin.post('/api/admin/feedback/check', {});
      assert.equal(check.body.status, 'unreachable');
    }
  } finally {
    for (const t of apps) await t.close();
  }
  // Without a link to GitHub nothing is guarded: those apps keep the fetch they always had.
  const plain = await createTestApp();
  try {
    assert.equal(plain.ctx.fetch, globalThis.fetch);
  } finally {
    await plain.close();
  }
  // A test that gives its own stub keeps it.
  const stub = stubFetch(() => created());
  const stubbed = await createTestApp({ fetch: stub.fetch, overrides: { github: fakeGithub() } });
  try {
    assert.equal(stubbed.ctx.fetch, stub.fetch);
  } finally {
    await stubbed.close();
  }
});
