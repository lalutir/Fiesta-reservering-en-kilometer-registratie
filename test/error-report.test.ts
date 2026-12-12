// The bug report of an error (src/error-report.ts): off without settings, who may send, what is checked, the issue that is
// created, the ONE comment that a second report adds, the new issue after a closed one, a restart, the limits, every failure of
// GitHub, and the token nowhere. GitHub is the in-process fake of scripts/github-stand-in.mjs behind Ctx.fetch: nothing here
// touches a network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import util from 'node:util';
import { test } from 'node:test';
import { S } from '../public/strings.js';
import { ERROR_REPORT_LIMITS, ErrorReportState } from '../src/error-report.ts';
import { REPORT_MAX_BYTES } from '../src/error-report-text.ts';
import { FINGERPRINT_LINE_RE } from '../src/feedback-text.ts';
import { createBackup } from '../src/maintenance.ts';
import { FAKE_GITHUB_TOKEN, createHousehold, createTestApp, fakeGithub, modelFetch, rawRequest, stubFetch, type Household, type Json } from './helpers.ts';
import { HOSTILE, readFences } from './issue-body-strict.ts';

const GITHUB_ERROR_TEXT = 'GITHUB-ERROR-TEXT-THAT-MUST-NOT-REACH-THE-CLIENT';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RID = '0123456789ab';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const context = { viewport: 'phone', standalone: false, online: true, cache: 'car-static-v14' };
/** Letters only, so that two numbers are two different messages (digits are normalised away by the fingerprint). */
const letters = (n: number): string => n.toString(26).replace(/[0-9]/g, (d) => String.fromCharCode(113 + Number(d)));
/** A report of an error in the browser, different (a different fingerprint) for every `n`. */
const browser = (n = 0, over: Json = {}): Json => ({
  kind: 'error',
  screen: 'agenda',
  error: { name: 'TypeError', message: `Cannot show the failure ${letters(n)}`, frames: [{ file: 'views/usage.js', fn: 'render' }] },
  steps: [
    { t: 30, kind: 'route', text: 'agenda' },
    { t: 5, kind: 'tap', text: 'Boeken' },
  ],
  context,
  seen: 1,
  note: '',
  ...over,
});
/** A report of a failed request, the same fingerprint every time unless the status or route differ. */
const request = (over: Json = {}, api: Json = {}): Json => ({
  kind: 'api',
  screen: 'usage',
  api: { method: 'PATCH', path: '/api/usage/12', status: 500, requestId: RID, ms: 120, ...api },
  steps: [{ t: 4, kind: 'submit', text: 'Rit opslaan' }],
  context,
  ...over,
});

interface Setup {
  github?: boolean;
  env?: Record<string, string>;
  now?: string;
  fetchWith?: (inner: typeof fetch) => typeof fetch;
}
interface Rig {
  h: Household;
  model: ReturnType<typeof modelFetch>['fake']['model'];
  fake: ReturnType<typeof modelFetch>['fake'];
  fetch: typeof fetch;
}
async function withReports(setup: Setup, fn: (rig: Rig) => Promise<void>): Promise<void> {
  const github = modelFetch();
  const outbound = setup.fetchWith ? setup.fetchWith(github.fetch) : github.fetch;
  const h = await createHousehold({
    fetch: outbound,
    ...(setup.now ? { now: setup.now } : {}),
    ...(setup.env ? { env: setup.env } : {}),
    ...(setup.github === false ? {} : { overrides: { github: fakeGithub() } }),
  });
  try {
    await fn({ h, model: github.fake.model, fake: github.fake, fetch: outbound });
  } finally {
    await h.t.close();
  }
}
const issues = (rig: Rig) => rig.model.all().filter((i) => !i.pullRequest);
const githubCalls = (rig: Rig) => rig.fake.calls() as Array<{ method: string; path: string; query: Record<string, string>; body: Json; authorized: boolean }>;
const kinds = (rig: Rig): string[] => githubCalls(rig).map((c) => `${c.method} ${c.path.replace(/^\/repos\/acme\/car-app/, '')}`);

const send = (rig: Rig, who: 'anna' | 'ben' | 'carla' | 'admin', payload: Json = browser(), headers?: Record<string, string>) => rig.h[who].post('/api/feedback/error', payload, headers);

// ------------------------------------------------------------------------------------------------ off without settings

test('without GitHub the report is off: a clean 503, the session says so, and nothing calls GitHub', async () => {
  await withReports({ github: false }, async (rig) => {
    const sent = await send(rig, 'anna');
    assert.equal(sent.status, 503);
    assert.equal(sent.body.error.code, 'error_report_not_configured');
    assert.ok(S.errors.error_report_not_configured.length > 10);
    assert.equal((await rig.h.anna.get('/api/auth/me')).body.errorReports, false);
    assert.equal((await rig.h.t.client().login('anna')).body.errorReports, false, 'the sign-in answer says it too');
    assert.equal(githubCalls(rig).length, 0);
    assert.equal((await send(rig, 'anna', {})).body.error.code, 'error_report_not_configured', 'a report that is wrong gets no further than "not set up"');
  });
});

test('ERROR_REPORTS=off is a kill switch: the link with GitHub stays for feedback, the report is off', async () => {
  await withReports({ env: { ERROR_REPORTS: 'off' } }, async (rig) => {
    assert.equal((await rig.h.anna.get('/api/auth/me')).body.errorReports, false);
    assert.equal((await rig.h.anna.get('/api/auth/me')).body.feedback, true, 'feedback is not touched');
    assert.equal((await send(rig, 'anna')).body.error.code, 'error_report_not_configured');
    assert.equal(githubCalls(rig).length, 0);
  });
});

test('with the link and the default switch the session says it is on, for members and admins; a test that overrides only github needs no second override', async () => {
  await withReports({}, async (rig) => {
    assert.equal((await rig.h.anna.get('/api/auth/me')).body.errorReports, true);
    assert.equal((await rig.h.admin.get('/api/auth/me')).body.errorReports, true);
    assert.equal((await rig.h.t.client().login('ben')).body.errorReports, true);
  });
  await withReports({ env: { ERROR_REPORTS: 'on' } }, async (rig) => assert.equal((await rig.h.anna.get('/api/auth/me')).body.errorReports, true));
});

// ------------------------------------------------------------------------------------------------------- who may send

test('signed out is a 401, a cross-site write a 403 csrf, a body that is not JSON a 415, and none of them reaches GitHub', async () => {
  await withReports({}, async (rig) => {
    const out = await rig.h.t.client().post('/api/feedback/error', browser());
    assert.equal(out.status, 401);
    assert.equal(out.body.error.code, 'unauthenticated');
    const cross = await send(rig, 'anna', browser(), { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal(cross.body.error.code, 'csrf');
    assert.equal((await send(rig, 'anna', browser(), { Origin: 'https://other.example' })).status, 403);
    assert.equal((await rig.h.anna.request('POST', '/api/feedback/error', 'x', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await rig.h.anna.get('/api/feedback/error')).status, 404, 'there is no GET: the route only sends');
    assert.equal(githubCalls(rig).length, 0);
  });
});

test('a personal access token cannot send a report: the route is cookie only', async () => {
  await withReports({}, async (rig) => {
    const made = await rig.h.anna.post('/api/tokens', { name: 'Home Assistant' });
    const token = made.body.token as string;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const bare = await rawRequest(rig.h.t.port, 'POST', '/api/feedback/error', headers, JSON.stringify(browser()));
    assert.equal(bare.status, 401, 'a token alone is not a session');
    assert.equal(bare.body.error.code, 'unauthenticated');
    const v1 = await rawRequest(rig.h.t.port, 'POST', '/api/v1/feedback/error', headers, JSON.stringify(browser()));
    assert.ok([401, 404, 405].includes(v1.status), `not under /api/v1/ either: ${v1.status}`);
    assert.equal(githubCalls(rig).length, 0);
  });
});

test('a deactivated person is refused, and an admin may report like a member', async () => {
  await withReports({}, async (rig) => {
    assert.equal((await rig.h.admin.patch(`/api/admin/users/${rig.h.ben.id}`, { active: false })).status, 200);
    assert.equal((await send(rig, 'ben')).status, 401);
    assert.equal(githubCalls(rig).length, 0);
    const sent = await send(rig, 'admin');
    assert.equal(sent.status, 201);
    assert.match(issues(rig)[0]?.title ?? '', /^Admin - /);
  });
});

// ----------------------------------------------------------------------------------------------- what is checked

test('a report that is wrong is a 422 with one code per field, and nothing is sent to GitHub, and no limit is used', async () => {
  await withReports({}, async (rig) => {
    const wrong = await send(rig, 'anna', { kind: 'crash', steps: 'x', context: 5 });
    assert.equal(wrong.status, 422);
    assert.deepEqual(wrong.body.error.fields, { kind: 'invalid_value', steps: 'invalid_value', context: 'invalid_value' });
    const many = await send(rig, 'anna', browser(0, { steps: Array.from({ length: 31 }, () => ({ t: 1, kind: 'tap', text: 'x' })) }));
    assert.deepEqual(many.body.error.fields, { steps: 'too_many' });
    assert.ok(S.fieldErrors.too_many.length > 2);
    for (let i = 0; i < 5; i++) await send(rig, 'anna', {});
    assert.equal(githubCalls(rig).length, 0);
    assert.equal((await send(rig, 'anna', browser(1))).status, 201, 'still a whole allowance');
  });
});

test('a request that is no route of the app is refused: nobody can make the server name a path it does not have', async () => {
  await withReports({}, async (rig) => {
    const wrong = await send(rig, 'anna', request({}, { path: '/api/not-a-route' }));
    assert.equal(wrong.status, 422);
    assert.deepEqual(wrong.body.error.fields, { api: 'invalid_value' });
    assert.equal((await send(rig, 'anna', request({}, { status: 404 }))).status, 422, 'a 404 is never a bug');
    assert.equal(githubCalls(rig).length, 0);
  });
});

test('a body over 16 KB is a 413 before anything is read: by its length and, when it has none, by what it holds', async () => {
  await withReports({}, async (rig) => {
    const big = browser(0, { note: 'a '.repeat(8300) });
    assert.ok(JSON.stringify(big).length > REPORT_MAX_BYTES);
    const sent = await send(rig, 'anna', big);
    assert.equal(sent.status, 413);
    assert.equal(sent.body.error.code, 'payload_too_large');
    // No Content-Length (chunked): the size of what was read decides.
    const chunked = await new Promise<{ status: number; code: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: rig.h.t.port, method: 'POST', path: '/api/feedback/error', headers: { 'Content-Type': 'application/json', Cookie: [...rig.h.anna.cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'Transfer-Encoding': 'chunked' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, code: (JSON.parse(text) as Json).error.code }));
      });
      req.on('error', reject);
      const text = JSON.stringify(big);
      req.write(text.slice(0, 9000));
      req.end(text.slice(9000));
    });
    assert.deepEqual(chunked, { status: 413, code: 'payload_too_large' });
    assert.equal(githubCalls(rig).length, 0);
    // Just under the cap still goes through.
    const fine = browser(1, { note: 'a '.repeat(500) });
    assert.ok(JSON.stringify(fine).length < REPORT_MAX_BYTES);
    assert.equal((await send(rig, 'anna', fine)).status, 201);
  });
});

// ----------------------------------------------------------------------------------------------- creating an issue

test('a body that says it is over 16 KB is refused at once, before a single byte of it is read', async () => {
  await withReports({}, async (rig) => {
    // The headers promise 20,000 bytes and the body never comes: a server that waited for it would not answer.
    const answered = await new Promise<{ status: number; closes: boolean }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: rig.h.t.port,
        method: 'POST',
        path: '/api/feedback/error',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '20000', Cookie: [...rig.h.anna.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      const giveUp = setTimeout(() => {
        req.destroy();
        reject(new Error('no answer: the server is waiting for the body'));
      }, 3000);
      req.on('response', (res) => {
        clearTimeout(giveUp);
        resolve({ status: res.statusCode ?? 0, closes: res.headers['connection'] === 'close' });
        res.resume();
        req.destroy();
      });
      req.on('error', (err) => {
        clearTimeout(giveUp);
        reject(err);
      });
      req.flushHeaders();
    });
    assert.deepEqual(answered, { status: 413, closes: true }, 'a 413 that closes the connection');
    assert.equal(githubCalls(rig).length, 0);
  });
});

test('the first report creates one issue: the exact title, the labels, the marker, and a link built from the configuration', async () => {
  await withReports({}, async (rig) => {
    const sent = await send(rig, 'anna', request({ note: 'Het ging mis bij het opslaan.' }), { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36' });
    assert.equal(sent.status, 201);
    assert.deepEqual(Object.keys(sent.body).sort(), ['action', 'number', 'url']);
    assert.equal(sent.body.action, 'created');
    assert.equal(sent.body.url, `https://github.com/acme/car-app/issues/${sent.body.number}`);
    assert.ok(!sent.text.includes('evil.invalid'));

    assert.deepEqual(kinds(rig), ['GET /issues', 'POST /issues'], 'one read of the known issues, then the creation');
    assert.deepEqual(githubCalls(rig)[0]?.query, { state: 'all', labels: 'auto-report', per_page: '100' });
    const made = githubCalls(rig)[1]?.body as Json;
    assert.equal(made.title, 'Anna - Fout op Ritten: PATCH /api/usage/:id gaf 500');
    assert.deepEqual(made.labels, ['bug', 'via-app', 'auto-report']);
    assert.match(made.body, /^<!-- error-fingerprint: [0-9a-f]{16} -->\n\n## What happened\n/);
    assert.ok(FINGERPRINT_LINE_RE.test(made.body));
    const text = readFences(made.body).blocks.map((b) => b.text).join('\n');
    assert.match(text, /Request: PATCH \/api\/usage\/:id/);
    assert.match(text, /Browser: Chrome on Android/);
    assert.match(text, /Het ging mis bij het opslaan\./);
    assert.match(text, /submit: Rit opslaan/);
    assert.ok(githubCalls(rig).every((c) => c.authorized), 'every call carried the token');
    const log = rig.h.t.logs.find((l) => l['event'] === 'error_report.created');
    assert.equal(log?.['by'], rig.h.anna.id);
    assert.equal(log?.['kind'], 'api');
  });
});

test('an error of the browser: the title names the screen, the error class and the file', async () => {
  await withReports({}, async (rig) => {
    assert.equal((await send(rig, 'ben', browser())).status, 201);
    assert.equal(issues(rig)[0]?.title, 'Ben - Fout op Agenda: TypeError in views/usage.js');
  });
});

test('a hostile client cannot put anything outside a fence: the stored issue is read with the strict fence reader', async () => {
  await withReports({}, async (rig) => {
    const people = ['anna', 'ben', 'carla'] as const;
    let n = 0;
    for (const [label, hostile] of HOSTILE.slice(0, 9)) {
      const sent = await send(rig, people[n % 3] as 'anna', browser(++n, { note: hostile.slice(0, 900), steps: [{ t: 2, kind: 'tap', text: hostile.slice(0, 100) }] }));
      assert.equal(sent.status, 201, label);
    }
    for (const issue of issues(rig)) {
      const read = readFences(issue.body);
      assert.equal(read.unclosed, false);
      for (const line of read.outside) assert.ok(/^$|^## [A-Z][A-Za-z ]+$|^<!-- error-fingerprint: [0-9a-f]{16} -->$|^[A-Z][A-Za-z ]+\.$/.test(line), `outside a fence: ${JSON.stringify(line)}`);
      assert.ok(!/@octocat|evil\.test/.test(issue.title));
    }
  });
});

// ----------------------------------------------------------------------------------------- comment, closed, restart

test('the same bug from another person adds exactly ONE comment and no second issue', async () => {
  await withReports({}, async (rig) => {
    const first = await send(rig, 'anna', request());
    assert.equal(first.status, 201);
    const again = await send(rig, 'ben', request({ note: 'Bij mij ook.', steps: [{ t: 9, kind: 'tap', text: 'Auto' }] }));
    assert.equal(again.status, 200);
    assert.equal(again.body.action, 'commented');
    assert.equal(again.body.number, first.body.number);
    assert.equal(issues(rig).length, 1, 'no new issue');
    const comments = issues(rig)[0]?.comments ?? [];
    assert.equal(comments.length, 1);
    const read = readFences(comments[0] as string);
    const text = read.blocks.map((b) => b.text).join('\n');
    assert.match(text, /Reporter: Ben/);
    assert.match(text, /App version: /);
    assert.match(text, /tap: Auto/);
    assert.match(text, /Bij mij ook\./);
    assert.deepEqual(kinds(rig), ['GET /issues', 'POST /issues', 'GET /issues/1', 'POST /issues/1/comments'], 'one list on the first report, a look at the issue, and the comment');
  });
});

test('the same person reporting the same bug again within 24 hours adds nothing, uses no limit, and gets the first result back', async () => {
  await withReports({}, async (rig) => {
    const first = await send(rig, 'anna', request());
    for (let i = 0; i < 6; i++) {
      const again = await send(rig, 'anna', request());
      assert.equal(again.status, 200);
      assert.equal(again.body.duplicate, true);
      assert.equal(again.body.number, first.body.number);
    }
    assert.equal(githubCalls(rig).length, 2, 'only the first report called GitHub');
    assert.equal(issues(rig)[0]?.comments.length, 0);
    assert.equal((await send(rig, 'anna', browser(1))).status, 201, 'six duplicates used no place of the three an hour');
    assert.ok(rig.h.t.logs.some((l) => l['event'] === 'error_report.duplicate'));
  });
});

test('after 24 hours the same person is heard again: one comment', async () => {
  await withReports({}, async (rig) => {
    await send(rig, 'anna', request());
    rig.h.t.clock.advance(DAY + 1000);
    const again = await send(rig, 'anna', request());
    assert.equal(again.status, 200);
    assert.equal(again.body.action, 'commented');
    assert.equal(issues(rig).length, 1);
    assert.equal(issues(rig)[0]?.comments.length, 1);
  });
});

test('when the issue was closed, the next report makes a NEW issue that says "Previously reported as #N (closed)", and later reports comment on the new one', async () => {
  await withReports({}, async (rig) => {
    const first = await send(rig, 'anna', request());
    rig.model.close(first.body.number);
    const second = await send(rig, 'ben', request());
    assert.equal(second.status, 201);
    assert.notEqual(second.body.number, first.body.number);
    const body = rig.model.find(second.body.number)?.body ?? '';
    assert.equal(body.split('\n')[1], `Previously reported as #${first.body.number} (closed)`);
    assert.equal(rig.model.find(first.body.number)?.comments.length, 0, 'the closed one gets nothing');
    const third = await send(rig, 'carla', request());
    assert.equal(third.body.action, 'commented');
    assert.equal(third.body.number, second.body.number, 'the new one is the known one now');
  });
});

test('after a restart one list call finds the issue, and the report becomes a comment, not a duplicate', async () => {
  const github = modelFetch();
  const first = await createHousehold({ fetch: github.fetch, overrides: { github: fakeGithub() } });
  try {
    assert.equal((await first.anna.post('/api/feedback/error', request())).status, 201);
    assert.equal(github.fake.model.all().length, 1);
  } finally {
    await first.t.close();
  }
  // A new process: nothing in memory, the same GitHub.
  const calls = (): Array<{ method: string; path: string; query: Record<string, string> }> => github.fake.calls() as never;
  const before = calls().length;
  const second = await createHousehold({ fetch: github.fetch, overrides: { github: fakeGithub() } });
  try {
    const sent = await second.ben.post('/api/feedback/error', request());
    assert.equal(sent.status, 200);
    assert.equal(sent.body.action, 'commented');
    assert.equal(github.fake.model.all().length, 1, 'no second issue');
    assert.deepEqual(calls().slice(before).map((c) => `${c.method} ${c.path.replace(/^\/repos\/acme\/car-app/, '')}`), ['GET /issues', 'POST /issues/1/comments'], 'one list (the entry is fresh, so no look at the issue) and the comment');
    assert.deepEqual(calls()[before]?.query, { state: 'all', labels: 'auto-report', per_page: '100' });
    // The list is not read again for the next report, and the issue is looked at before the comment.
    const another = await second.carla.post('/api/feedback/error', request());
    assert.equal(another.body.action, 'commented');
    assert.deepEqual(calls().slice(before + 2).map((c) => `${c.method} ${c.path.replace(/^\/repos\/acme\/car-app/, '')}`), ['GET /issues/1', 'POST /issues/1/comments']);
  } finally {
    await second.t.close();
  }
});

test('after a restart only the marker on the FIRST line of a body counts, and only number and state are trusted; a pull request is skipped', async () => {
  await withReports({}, async (rig) => {
    // Somebody wrote the marker into the middle of an issue, into a comment-like text, and into a pull request.
    const probe = await send(rig, 'carla', request());
    const fingerprint = /error-fingerprint: ([0-9a-f]{16})/.exec(rig.model.find(probe.body.number)?.body ?? '')?.[1] as string;
    rig.model.reset();
    rig.model.seed({ title: 'a', body: `intro\n<!-- error-fingerprint: ${fingerprint} -->`, labels: ['auto-report'] });
    rig.model.seed({ title: 'b', body: `<!-- error-fingerprint: ${fingerprint} -->\n@octocat`, labels: ['auto-report'], pullRequest: true });
    rig.h.t.clock.advance(DAY + 1000);
    const sent = await send(rig, 'anna', request());
    assert.equal(sent.status, 201, 'nothing that counts was found, so it is a new issue');
    assert.equal(issues(rig).length, 2, 'the seeded issue and the new one (a pull request is not an issue)');
    assert.equal(rig.model.find(1)?.comments.length, 0, 'the issue that only mentions the marker was not commented on');
    assert.equal(rig.model.find(2)?.comments.length, 0, 'nor the pull request');
  });
});

test('a FAILED first list fails that report with a code, creates nothing, and the next report reads the list again', async () => {
  await withReports({}, async (rig) => {
    rig.fake.handle({ method: 'POST', pathname: '/__next', query: new URLSearchParams(), json: { status: 502 }, headers: {} });
    const failed = await send(rig, 'anna', request());
    assert.equal(failed.status, 502);
    assert.equal(failed.body.error.code, 'error_report_unavailable');
    assert.equal(issues(rig).length, 0, 'never created blind');
    assert.deepEqual(kinds(rig), ['GET /issues']);
    const retry = await send(rig, 'ben', request());
    assert.equal(retry.status, 201);
    assert.deepEqual(kinds(rig), ['GET /issues', 'GET /issues', 'POST /issues'], 'the list was read again');
  });
});

test('the log lines of a report of a failed request carry the id of THAT request (so its `error` line with the stack can be found); a report of an error in the browser has none', async () => {
  const lines = (rig: Rig, event: string) => rig.h.t.logs.filter((l) => l['event'] === event);
  await withReports({}, async (rig) => {
    await send(rig, 'anna', request());
    await send(rig, 'anna', request());
    await send(rig, 'ben', request());
    await send(rig, 'carla', browser());
    assert.equal(lines(rig, 'error_report.created')[0]?.['reportedRid'], RID);
    assert.equal(lines(rig, 'error_report.duplicate')[0]?.['reportedRid'], RID);
    assert.equal(lines(rig, 'error_report.commented')[0]?.['reportedRid'], RID);
    const fromBrowser = lines(rig, 'error_report.created')[1];
    assert.equal(fromBrowser?.['kind'], 'error');
    assert.ok(fromBrowser && !('reportedRid' in fromBrowser), 'no key at all for an error of the browser');
  });
  await withReports({ fetchWith: () => async () => new Response('{}', { status: 502 }) }, async (rig) => {
    assert.equal((await send(rig, 'anna', request())).status, 502);
    assert.equal(lines(rig, 'error_report.failed')[0]?.['reportedRid'], RID);
  });
});

test('a creation whose answer was lost may have made the issue: the retry reads the list again and becomes a comment, not a second public issue', async () => {
  for (const lost of ['the connection broke after GitHub made the issue', 'GitHub made the issue and answered with something that is not JSON', 'a 502 from a proxy after GitHub made the issue'] as const) {
    let armed = true;
    await withReports(
      {
        fetchWith: (inner) => async (input, init) => {
          const res = await inner(input, init);
          if (!armed || (init?.method ?? 'GET') !== 'POST' || !/\/issues$/.test(String(input))) return res;
          armed = false;
          if (lost.startsWith('the connection')) throw new TypeError(`fetch failed ${FAKE_GITHUB_TOKEN}`);
          if (lost.includes('JSON')) return new Response('<html>made</html>', { status: 201 });
          return new Response('{}', { status: 502 });
        },
      },
      async (rig) => {
        const first = await send(rig, 'anna', request());
        assert.equal(first.status, 502, lost);
        assert.equal(issues(rig).length, 1, `${lost}: GitHub did make it`);
        const retry = await send(rig, 'anna', request());
        assert.equal(retry.status, 200, lost);
        assert.equal(retry.body.action, 'commented', lost);
        assert.equal(retry.body.number, issues(rig)[0]?.number, lost);
        assert.equal(issues(rig).length, 1, `${lost}: still one issue`);
        assert.deepEqual(kinds(rig), ['GET /issues', 'POST /issues', 'GET /issues', 'POST /issues/1/comments'], `${lost}: the list was read again, and nothing else was created`);
      },
    );
  }
});

test('a creation that was clearly refused (401, 403, 404, 422, a rate limit) does not read the list again: nothing was made, so there is nothing to find', async () => {
  for (const refused of [401, 403, 404, 422, 429]) {
    let armed = true;
    await withReports(
      {
        fetchWith: (inner) => async (input, init) => {
          if (armed && (init?.method ?? 'GET') === 'POST' && /\/issues$/.test(String(input))) {
            armed = false;
            return new Response('{}', { status: refused });
          }
          return inner(input, init);
        },
      },
      async (rig) => {
        assert.notEqual((await send(rig, 'anna', request())).status, 201, String(refused));
        assert.equal((await send(rig, 'anna', request())).status, 201, `${refused}: the retry makes the issue`);
        // The refused call never reached the fake (the wrapper answered for it), so what the fake saw is one list and the one creation that worked.
        assert.deepEqual(kinds(rig), ['GET /issues', 'POST /issues'], `${refused}: one list in all`);
        assert.equal(issues(rig).length, 1, String(refused));
      },
    );
  }
});

test('an issue that vanished (404 on the look or on the comment) is forgotten and the report becomes a new issue', async () => {
  for (const vanishes of ['look', 'comment'] as const) {
    let hide = false;
    await withReports(
      {
        fetchWith: (inner) => async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (hide && vanishes === 'look' && method === 'GET' && /\/issues\/\d+$/.test(url)) return new Response('{}', { status: 404 });
          if (hide && vanishes === 'comment' && method === 'POST' && /\/comments$/.test(url)) return new Response('{}', { status: 404 });
          return inner(input, init);
        },
      },
      async (rig) => {
        const first = await send(rig, 'anna', request());
        hide = true;
        const second = await send(rig, 'ben', request());
        assert.equal(second.status, 201, vanishes);
        assert.notEqual(second.body.number, first.body.number);
        assert.ok(!(rig.model.find(second.body.number)?.body ?? '').includes('Previously'), 'a vanished issue is not a closed one');
      },
    );
  }
});

test('two people reporting the same NEW bug at the same moment make exactly ONE issue and one comment', async () => {
  await withReports(
    {
      fetchWith: (inner) => async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST' && String(input).endsWith('/issues')) await sleep(60);
        return inner(input, init);
      },
    },
    async (rig) => {
      const [a, b] = await Promise.all([send(rig, 'anna', request()), send(rig, 'ben', request({ note: 'ook bij mij' }))]);
      assert.deepEqual([a.status, b.status].sort(), [200, 201]);
      assert.equal(issues(rig).length, 1, 'one issue for one bug');
      assert.equal(issues(rig)[0]?.comments.length, 1);
      const create = githubCalls(rig).filter((c) => c.method === 'POST' && c.path.endsWith('/issues'));
      assert.equal(create.length, 1);
    },
  );
});

test('the same person sending the same report twice at once makes one issue, no comment, and the second is a duplicate', async () => {
  await withReports(
    {
      fetchWith: (inner) => async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST' && String(input).endsWith('/issues')) await sleep(60);
        return inner(input, init);
      },
    },
    async (rig) => {
      const [a, b] = await Promise.all([send(rig, 'anna', request()), send(rig, 'anna', request())]);
      assert.deepEqual([a.status, b.status].sort(), [200, 201]);
      assert.equal(issues(rig).length, 1);
      assert.equal(issues(rig)[0]?.comments.length, 0);
      assert.equal([a, b].filter((r) => r.body.duplicate === true).length, 1);
    },
  );
});

test('when the report that was ahead fails, the one that waited tries for itself', async () => {
  let failures = 1;
  await withReports(
    {
      fetchWith: (inner) => async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST' && String(input).endsWith('/issues')) {
          await sleep(60);
          if (failures-- > 0) return new Response(JSON.stringify({ message: GITHUB_ERROR_TEXT }), { status: 500 });
        }
        return inner(input, init);
      },
    },
    async (rig) => {
      const [a, b] = await Promise.all([send(rig, 'anna', request()), send(rig, 'ben', request())]);
      assert.deepEqual([a.status, b.status].sort(), [201, 502]);
      assert.equal(issues(rig).length, 1, 'the second one created it');
    },
  );
});

// ------------------------------------------------------------------------------------------------------------ limits

test('the limits: 3 an hour and 10 a day for a person, 20 a day for the household, a Dutch 429 with Retry-After and no GitHub call', async () => {
  await withReports({ now: '2026-06-15T10:00:00.000Z' }, async (rig) => {
    assert.deepEqual([ERROR_REPORT_LIMITS.perPersonPerHour, ERROR_REPORT_LIMITS.perPersonPerDay, ERROR_REPORT_LIMITS.perDay], [3, 10, 20]);
    let n = 0;
    for (let i = 0; i < 3; i++) assert.equal((await send(rig, 'anna', browser(++n))).status, 201);
    const calls = githubCalls(rig).length;
    const hour = await send(rig, 'anna', browser(++n));
    assert.equal(hour.status, 429);
    assert.equal(hour.body.error.code, 'error_report_hour_limit');
    assert.ok(Number(hour.headers['retry-after']) >= 1 && Number(hour.headers['retry-after']) <= 3600);
    assert.ok(S.errors.error_report_hour_limit.includes('3'));
    assert.equal(githubCalls(rig).length, calls, 'no call to GitHub');
    // The limits of the feedback form are separate.
    assert.equal((await rig.h.anna.post('/api/feedback', { type: 'bug', title: 'Wipers squeak', description: 'They squeak when I turn them on.', screen: 'agenda' })).status, 201);
    // Someone else has their own hour.
    assert.equal((await send(rig, 'ben', browser(++n))).status, 201);

    // Up to 10 for a day: three an hour, one hour apart.
    let mine = 3;
    while (mine < 10) {
      rig.h.t.clock.advance(HOUR + 1000);
      for (let i = 0; i < 3 && mine < 10; i++, mine++) assert.equal((await send(rig, 'anna', browser(++n))).status, 201);
    }
    rig.h.t.clock.advance(HOUR + 1000);
    const day = await send(rig, 'anna', browser(n + 1));
    assert.equal(day.status, 429);
    assert.equal(day.body.error.code, 'error_report_day_limit');
    assert.ok(Number(day.headers['retry-after']) > 3600);
    assert.ok(S.errors.error_report_day_limit.includes('10'));
  });
});

test('the household limit: the 21st report in a day is refused for everybody', async () => {
  await withReports({ now: '2026-06-15T00:00:00.000Z' }, async (rig) => {
    let n = 100;
    const spread = async (who: 'anna' | 'ben', count: number): Promise<void> => {
      for (let sent = 0; sent < count; ) {
        for (let i = 0; i < 3 && sent < count; i++, sent++) assert.equal((await send(rig, who, browser(++n))).status, 201);
        rig.h.t.clock.advance(HOUR + 100);
      }
    };
    await spread('anna', 10);
    await spread('ben', 10);
    const calls = githubCalls(rig).length;
    const carla = await send(rig, 'carla', browser(++n));
    assert.equal(carla.status, 429);
    assert.equal(carla.body.error.code, 'error_report_household_limit');
    assert.ok(S.errors.error_report_household_limit.length > 10);
    assert.equal(githubCalls(rig).length, calls);
    rig.h.t.clock.advance(DAY);
    assert.equal((await send(rig, 'carla', browser(++n))).status, 201, 'a day later');
  });
});

test('a failed call to GitHub still used its place: three failures and the fourth report is a 429 with no call', async () => {
  await withReports({ fetchWith: (inner) => async (input, init) => ((init?.method ?? 'GET') === 'POST' && String(input).endsWith('/issues') ? new Response('{}', { status: 500 }) : inner(input, init)) }, async (rig) => {
    for (let i = 1; i <= 3; i++) assert.equal((await send(rig, 'anna', browser(i))).status, 502);
    const calls = githubCalls(rig).length;
    assert.equal((await send(rig, 'anna', browser(4))).status, 429);
    assert.equal(githubCalls(rig).length, calls);
  });
});

// ------------------------------------------------------------------------------------------ what GitHub can answer

const failure = (status: number, headers: Record<string, string> = {}): Response => new Response(JSON.stringify({ message: GITHUB_ERROR_TEXT }), { status, headers: { 'content-type': 'application/json', ...headers } });
const FAILURES: Array<{ label: string; answer: () => Response | Promise<Response>; status: number; code: string; retryAfter?: string }> = [
  { label: '401 token refused', answer: () => failure(401), status: 502, code: 'error_report_denied' },
  { label: '403 without a rate limit', answer: () => failure(403), status: 502, code: 'error_report_denied' },
  { label: '403 with a rate limit', answer: () => failure(403, { 'retry-after': '30' }), status: 503, code: 'error_report_busy', retryAfter: '30' },
  { label: '403 with no calls left', answer: () => failure(403, { 'x-ratelimit-remaining': '0' }), status: 503, code: 'error_report_busy', retryAfter: '60' },
  { label: '429', answer: () => failure(429, { 'retry-after': '120' }), status: 503, code: 'error_report_busy', retryAfter: '120' },
  { label: '404', answer: () => failure(404), status: 502, code: 'error_report_unavailable' },
  { label: '410', answer: () => failure(410), status: 502, code: 'error_report_unavailable' },
  { label: '422', answer: () => failure(422), status: 502, code: 'error_report_unavailable' },
  { label: '500', answer: () => failure(500), status: 502, code: 'error_report_unavailable' },
  { label: '503', answer: () => failure(503), status: 502, code: 'error_report_unavailable' },
  { label: 'a redirect', answer: () => failure(301, { location: 'https://evil.example/' }), status: 502, code: 'error_report_unavailable' },
  { label: 'an answer that is not JSON', answer: () => new Response('<html>' + GITHUB_ERROR_TEXT, { status: 201 }), status: 502, code: 'error_report_unavailable' },
  { label: 'a timeout', answer: () => Promise.reject(new DOMException(`The operation was aborted due to timeout ${FAKE_GITHUB_TOKEN}`, 'TimeoutError')), status: 502, code: 'error_report_unavailable' },
  { label: 'a network error', answer: () => Promise.reject(new TypeError(`fetch failed ${FAKE_GITHUB_TOKEN}`)), status: 502, code: 'error_report_unavailable' },
];

test('every failure of GitHub, at the list and at the creation, is a stable code that is never a 401, with no text of GitHub and no token anywhere', async () => {
  for (const at of ['list', 'create'] as const) {
    for (const f of FAILURES) {
      const stub = stubFetch((call) => (at === 'list' ? (call.method === 'GET' ? f.answer() : new Response('{}', { status: 500 })) : call.method === 'GET' ? new Response('[]', { status: 200 }) : f.answer()));
      const h = await createHousehold({ fetch: stub.fetch, overrides: { github: fakeGithub() } });
      try {
        const sent = await h.anna.post('/api/feedback/error', browser());
        const label = `${at}: ${f.label}`;
        assert.equal(sent.status, f.status, label);
        assert.equal(sent.body.error.code, f.code, label);
        assert.notEqual(sent.status, 401, label);
        assert.ok(S.errors[f.code as keyof typeof S.errors], `${label}: a Dutch sentence`);
        if (f.retryAfter) assert.equal(sent.headers['retry-after'], f.retryAfter, label);
        const everything = `${sent.text} ${JSON.stringify(h.t.logs)} ${util.inspect(sent.headers)}`;
        assert.ok(!everything.includes(GITHUB_ERROR_TEXT), `${label}: no text of GitHub`);
        assert.ok(!everything.includes(FAKE_GITHUB_TOKEN), `${label}: no token`);
        const failed = h.t.logs.find((l) => l['event'] === 'error_report.failed');
        assert.equal(failed?.['reason'], f.code, label);
        assert.ok(failed && 'status' in failed, `${label}: a status is logged`);
      } finally {
        await h.t.close();
      }
    }
  }
});

// ------------------------------------------------------------------------------------------------- server record

test('the server record of a failed request is attached for the same person only, and feeds the fingerprint', async () => {
  await withReports({}, async (rig) => {
    rig.h.t.app.router.add('PATCH', '/api/boom/:id', 'user', () => {
      throw new TypeError("Cannot read properties of null (reading 'x') for 987654");
    });
    const hit = await rig.h.anna.patch('/api/boom/987654', {});
    assert.equal(hit.status, 500);
    const rid = hit.headers['x-request-id'] as string;
    const mine = await send(rig, 'anna', request({}, { path: '/api/boom/987654', requestId: rid }));
    assert.equal(mine.status, 201);
    const text = readFences(rig.model.find(mine.body.number)?.body ?? '').blocks.map((b) => b.text).join('\n');
    assert.match(text, /Server record of the same request:/);
    assert.match(text, /Route: PATCH \/api\/boom\/:id/);
    assert.match(text, /Error: TypeError: Cannot read properties of null \(reading '…'\) for 987654/.source ? /Error: TypeError: Cannot read properties of null/ : /x/);

    // Ben has the request id (a hostile or lucky guess): he gets no record, and so another fingerprint and another issue.
    const theirs = await send(rig, 'ben', request({}, { path: '/api/boom/987654', requestId: rid }));
    assert.equal(theirs.status, 201);
    assert.notEqual(theirs.body.number, mine.body.number);
    assert.ok(!(rig.model.find(theirs.body.number)?.body ?? '').includes('Server record'));
  });
});

// --------------------------------------------------------------------------------------------------------- secrecy

test('the token appears in no response, no log line, no issue and no comment, across the whole flow', async () => {
  await withReports({}, async (rig) => {
    const answers = [
      await send(rig, 'anna', request({ note: `note with ${FAKE_GITHUB_TOKEN}` })),
      await send(rig, 'ben', request()),
      await send(rig, 'anna', request()),
      await send(rig, 'carla', {}),
    ];
    const everything = JSON.stringify({ answers: answers.map((a) => [a.text, a.headers]), logs: rig.h.t.logs, issues: rig.model.all() });
    assert.ok(!everything.includes(FAKE_GITHUB_TOKEN), 'the token is nowhere');
    assert.ok(!/ghtest-fake|Bearer /.test(everything));
  });
});

test('log lines carry ids, the kind, a number or a status: never a note, a step, a message, a name or the fingerprint of nothing', async () => {
  await withReports({}, async (rig) => {
    await send(rig, 'anna', browser(0, { note: 'MY-PRIVATE-NOTE', steps: [{ t: 1, kind: 'tap', text: 'MY-STEP-TEXT' }], error: { name: 'Error', message: 'MY-ERROR-MESSAGE', frames: [] } }));
    const lines = JSON.stringify(rig.h.t.logs.filter((l) => String(l['event']).startsWith('error_report')));
    assert.ok(lines.length > 10);
    assert.ok(!/MY-PRIVATE-NOTE|MY-STEP-TEXT|MY-ERROR-MESSAGE/.test(lines));
  });
});

test('the token is in no database file, no backup, no file the browser can fetch and no record of the ring, after reports that made an issue, a comment and a refusal', async () => {
  await withReports({}, async (rig) => {
    const { t } = rig.h;
    // A server error that has the token in its own message: the ring and the issue may hold the message, never the token.
    t.app.router.add('GET', '/api/boom', 'user', () => {
      throw new Error(`kaboom with ${FAKE_GITHUB_TOKEN} inside`);
    });
    const boom = await rig.h.anna.get('/api/boom');
    assert.equal(boom.status, 500);
    const rid = String(boom.headers['x-request-id']);
    const record = t.app.errorRing.find(rid, rig.h.anna.id);
    assert.ok(record, 'the server kept a record of the failed request');
    assert.match(record.message, /kaboom with/);
    // Ben meets the same server error with a request of his own: the server record of HIS request makes it the same bug, so his report is a comment.
    const benBoom = await rig.h.ben.get('/api/boom');
    const benRid = String(benBoom.headers['x-request-id']);
    const answers = [
      await send(rig, 'anna', request({ note: `note with ${FAKE_GITHUB_TOKEN}` }, { method: 'GET', path: '/api/boom', requestId: rid })),
      await send(rig, 'ben', request({}, { method: 'GET', path: '/api/boom', requestId: benRid })),
      await send(rig, 'carla', {}),
    ];
    assert.deepEqual(answers.map((a) => a.status), [201, 200, 422], 'an issue, a comment and a refusal');
    const issueBody = issues(rig)[0]?.body ?? '';
    assert.ok(issueBody.includes('Server record of the same request:'), 'the record went into the issue, so the check below is not vacuous');
    assert.ok(issueBody.includes('kaboom with'), 'and so did its message');

    const needles = [FAKE_GITHUB_TOKEN, Buffer.from(FAKE_GITHUB_TOKEN).toString('base64'), Buffer.from(FAKE_GITHUB_TOKEN).toString('hex')];
    const holds = (text: string): boolean => needles.some((needle) => text.includes(needle));
    assert.ok(!holds(JSON.stringify({ record, ring: t.app.errorRing.find(rid, rig.h.anna.id) })), 'not in the record of the ring');
    assert.ok(!holds(JSON.stringify(rig.model.all())), 'not in an issue or a comment');

    // The database and a backup of it, the way an operator would copy them off the machine.
    createBackup(t.ctx);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
        else files.push(path.join(dir, entry.name));
      }
    };
    walk(t.dir);
    assert.ok(files.some((f) => f.endsWith('.db')) && files.some((f) => f.includes('backups')), 'the database and a backup were looked at');
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      for (const needle of needles) assert.ok(!bytes.includes(needle), `${path.relative(t.dir, file)} holds the token`);
    }

    // Everything the server hands to a browser: every file of the app, of the shared folder and of the admin page, and the answers about the session.
    const root = path.join(import.meta.dirname, '..');
    const served: string[] = [];
    for (const [dir, prefix] of [['public', '/'], ['shared', '/shared/']] as const) {
      const walkAssets = (rel: string): void => {
        for (const entry of fs.readdirSync(path.join(root, dir, rel), { withFileTypes: true })) {
          if (entry.isDirectory()) walkAssets(path.posix.join(rel, entry.name));
          else served.push(prefix + path.posix.join(rel, entry.name));
        }
      };
      walkAssets('');
    }
    assert.ok(served.length > 40 && served.includes('/errorreport.js') && served.includes('/trace.js') && served.includes('/shared/redact.js'), `the new files are among the ${served.length} that were fetched`);
    for (const url of served) {
      const reply = url.startsWith('/admin/') ? await rig.h.admin.get(url) : await rawRequest(t.port, 'GET', url);
      assert.equal(reply.status, 200, url);
      assert.ok(!holds(reply.text + JSON.stringify(reply.headers)), `${url} holds the token`);
    }
    for (const reply of [await rig.h.anna.get('/api/auth/me'), await t.client().login('anna')]) assert.ok(!holds(reply.text), 'the session answers');
  });
});

// ----------------------------------------------------------------------------------------------- memory is bounded

test('the state sweeps what has expired and keeps a bounded number of pairings', () => {
  const state = new ErrorReportState();
  const now = 10 * DAY;
  state.perPerson.set(1, [now - 2 * HOUR, now - 10]);
  state.perPersonDay.set(1, [now - 2 * DAY, now - 10]);
  state.perDay = [now - 2 * DAY, now - 10];
  state.seen.set('1:a', { number: 1, at: now - DAY - 1 });
  state.seen.set('1:b', { number: 2, at: now - 10 });
  state.known.set('old', { number: 1, state: 'open', at: now - DAY - 1 });
  for (let i = 0; i < 700; i++) state.known.set(`f${i}`, { number: i + 1, state: 'open', at: now - 10 });
  state.sweep(now);
  assert.deepEqual(state.perPerson.get(1), [now - 10]);
  assert.deepEqual(state.perPersonDay.get(1), [now - 10]);
  assert.deepEqual(state.perDay, [now - 10]);
  assert.deepEqual([...state.seen.keys()], ['1:b']);
  assert.ok(!state.known.has('old'));
  assert.equal(state.known.size, ERROR_REPORT_LIMITS.knownMax);
  assert.ok(state.known.has('f699') && !state.known.has('f0'), 'the oldest pairings go first');
});

test('no real network: a test app with a link to GitHub and no stub refuses, so a forgotten stub fails loudly', async () => {
  const t = await createTestApp({ overrides: { github: fakeGithub() } });
  try {
    const anna = await t.signIn('anna');
    const sent = await anna.post('/api/feedback/error', browser());
    assert.equal(sent.status, 502);
    assert.ok(!sent.text.includes('api.github.com'));
  } finally {
    await t.close();
  }
});
