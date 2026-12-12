// The stand-in for GitHub (scripts/github-stand-in.mjs) that the smoke test and the browser suite use. If it were wrong,
// both would test the app against something GitHub does not do. It answers what the app asks, remembers what it was
// asked without ever keeping the token, and listens on this machine only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STAND_IN_EXPIRY, startStandIn } from '../scripts/github-stand-in.mjs';
import { parseTokenExpiry } from '../src/github.ts';

const TOKEN = 'ghtest-stand-in-token-0123456789abcdef';

async function withStandIn(fn: (url: string, stand: { calls: () => unknown[]; issues: () => unknown[]; port: number }) => Promise<void>): Promise<void> {
  const stand = await startStandIn({ token: TOKEN });
  try {
    await fn(stand.url, stand);
  } finally {
    await stand.close();
  }
}
const authorised = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'test' };

test('the stand-in makes numbered issues with a link the app must ignore, and a read of the repository with a token expiry the app can parse', async () => {
  await withStandIn(async (url) => {
    const first = await fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: JSON.stringify({ title: 'T', body: 'B', labels: ['bug'] }) });
    assert.equal(first.status, 201);
    const issue = (await first.json()) as { number: number; html_url: string };
    assert.equal(issue.number, 1);
    assert.match(issue.html_url, /^https:\/\/evil\.invalid\//, 'a link the app would be wrong to follow');
    assert.equal(((await (await fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: '{}' })).json()) as { number: number }).number, 2);

    const repo = await fetch(`${url}/repos/acme/car-app`, { headers: authorised });
    assert.equal(repo.status, 200);
    assert.equal(((await repo.json()) as { private: boolean }).private, false);
    assert.equal(repo.headers.get('github-authentication-token-expiration'), STAND_IN_EXPIRY);
    assert.equal(parseTokenExpiry(STAND_IN_EXPIRY), '2030-01-01T00:00:00.000Z', 'in the format the app reads');
  });
});

test('it records what was asked, whether the token was right, and never the token itself', async () => {
  await withStandIn(async (url, stand) => {
    await fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: JSON.stringify({ title: 'T', body: 'B', labels: ['bug', 'via-app'] }) });
    const wrong = await fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: { ...authorised, Authorization: 'Bearer something-else' }, body: '{}' });
    assert.equal(wrong.status, 401, 'a wrong token is refused like GitHub does');
    assert.equal((await fetch(`${url}/repos/acme/car-app`)).status, 401, 'and so is none');
    const calls = (await (await fetch(`${url}/__calls`)).json()) as Array<{ method: string; path: string; authorized: boolean; body: unknown; apiVersion: string; accept: string }>;
    assert.deepEqual(calls.map((c) => [c.method, c.path, c.authorized]), [['POST', '/repos/acme/car-app/issues', true], ['POST', '/repos/acme/car-app/issues', false], ['GET', '/repos/acme/car-app', false]]);
    assert.deepEqual(calls[0]?.body, { title: 'T', body: 'B', labels: ['bug', 'via-app'] });
    assert.equal(calls[0]?.apiVersion, '2022-11-28');
    assert.equal(calls[0]?.accept, 'application/vnd.github+json');
    assert.ok(!JSON.stringify(calls).includes(TOKEN) && !JSON.stringify(calls).includes('something-else'), 'no Authorization value is kept');
    assert.equal(stand.calls().length, 3);
  });
});

test('reset starts again at issue 1, and /__next makes exactly the next issue fail', async () => {
  await withStandIn(async (url) => {
    const post = () => fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: '{}' });
    await post();
    await post();
    await fetch(`${url}/__reset`, { method: 'POST' });
    assert.deepEqual(await (await fetch(`${url}/__calls`)).json(), []);
    await fetch(`${url}/__next`, { method: 'POST', body: JSON.stringify({ status: 503 }) });
    assert.equal((await post()).status, 503, 'the one failure');
    const again = await post();
    assert.equal(again.status, 201);
    assert.equal(((await again.json()) as { number: number }).number, 1, 'numbering started again, and a failure takes no number');
    assert.equal((await fetch(`${url}/somewhere/else`)).status, 404);
    assert.equal((await fetch(`${url}/repos/acme/car-app`, { method: 'DELETE', headers: authorised })).status, 405);
  });
});

test('it listens on the loopback address only', async () => {
  const stand = await startStandIn({});
  try {
    assert.match(stand.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    await stand.close();
  }
});

test('it keeps the issues: list (newest first, by state and label, at most per_page), read one, comment, close, and a pull request is a listed item that a reader must skip', async () => {
  await withStandIn(async (url, stand) => {
    const post = (title: string, labels: string[]) => fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: JSON.stringify({ title, body: `body of ${title}`, labels }) });
    await post('first', ['bug', 'auto-report']);
    await post('second', ['bug']);
    await post('third', ['bug', 'auto-report']);
    await fetch(`${url}/__close`, { method: 'POST', body: JSON.stringify({ number: 3 }) });
    await fetch(`${url}/__seed`, { method: 'POST', body: JSON.stringify({ title: 'a pull request', labels: ['auto-report'], pullRequest: true }) });
    const list = async (query: string) => ((await (await fetch(`${url}/repos/acme/car-app/issues${query}`, { headers: authorised })).json()) as Array<{ number: number; state: string; pull_request?: unknown; labels: Array<{ name: string }> }>);
    assert.deepEqual((await list('')).map((i) => i.number), [4, 2, 1], 'open issues by default, newest first (the pull request is open too)');
    assert.deepEqual((await list('?state=all&labels=auto-report')).map((i) => i.number), [4, 3, 1]);
    assert.deepEqual((await list('?state=closed')).map((i) => i.number), [3]);
    assert.deepEqual((await list('?state=all&labels=bug,auto-report')).map((i) => i.number), [3, 1], 'every label asked for');
    assert.equal((await list('?state=all&per_page=2')).length, 2);
    assert.ok((await list('?state=all')).find((i) => i.number === 4)?.pull_request, 'a pull request carries the key GitHub gives it');

    const one = await fetch(`${url}/repos/acme/car-app/issues/1`, { headers: authorised });
    assert.deepEqual(((await one.json()) as { state: string; title: string }).state, 'open');
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues/99`, { headers: authorised })).status, 404);

    const comment = await fetch(`${url}/repos/acme/car-app/issues/1/comments`, { method: 'POST', headers: authorised, body: JSON.stringify({ body: 'Seen again' }) });
    assert.equal(comment.status, 201);
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues/99/comments`, { method: 'POST', headers: authorised, body: '{}' })).status, 404);
    const all = (await (await fetch(`${url}/__issues`)).json()) as Array<{ number: number; comments: string[] }>;
    assert.deepEqual(all.find((i) => i.number === 1)?.comments, ['Seen again']);
    assert.equal(stand.issues().length, 4);

    const calls = (await (await fetch(`${url}/__calls`)).json()) as Array<{ method: string; query: Record<string, string> }>;
    assert.deepEqual(calls.find((c) => c.query['labels'] === 'auto-report')?.query, { state: 'all', labels: 'auto-report' }, 'the query of a call is recorded');
    await fetch(`${url}/__reset`, { method: 'POST' });
    assert.deepEqual(await (await fetch(`${url}/__issues`)).json(), [], 'reset forgets the issues too');
  });
});

test('a wrong token is refused for the new calls as well, and /__next fails the next read or comment too', async () => {
  await withStandIn(async (url) => {
    const wrong = { ...authorised, Authorization: 'Bearer nope' };
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues?state=all`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues/1`, { headers: wrong })).status, 401);
    await fetch(`${url}/repos/acme/car-app/issues`, { method: 'POST', headers: authorised, body: '{}' });
    await fetch(`${url}/__next`, { method: 'POST', body: JSON.stringify({ status: 502 }) });
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues/1`, { headers: authorised })).status, 502);
    assert.equal((await fetch(`${url}/repos/acme/car-app/issues/1`, { headers: authorised })).status, 200, 'one shot');
  });
});
