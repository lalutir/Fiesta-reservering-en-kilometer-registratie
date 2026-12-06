// The stand-in for GitHub (scripts/github-stand-in.mjs) that the smoke test and the browser suite use. If it were wrong,
// both would test the app against something GitHub does not do. It answers what the app asks, remembers what it was
// asked without ever keeping the token, and listens on this machine only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STAND_IN_EXPIRY, startStandIn } from '../scripts/github-stand-in.mjs';
import { parseTokenExpiry } from '../src/github.ts';

const TOKEN = 'ghtest-stand-in-token-0123456789abcdef';

async function withStandIn(fn: (url: string, stand: { calls: () => unknown[]; port: number }) => Promise<void>): Promise<void> {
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
