// The GitHub seam (src/github.ts) through a stubbed fetch: nothing here ever touches the network. The shape of the
// request, what is read from the answer, every kind of failure, and the rule that the token only goes to the one
// address the app may talk to.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import util from 'node:util';
import { loadConfig, makeGithubConfig, isAllowedGithubBase } from '../src/config.ts';
import { GITHUB_API_VERSION, GITHUB_TIMEOUT_MS, GithubFailure, checkRepo, createIssue, parseTokenExpiry } from '../src/github.ts';
import { FAKE_GITHUB_TOKEN as FAKE_TOKEN, fakeGithub, stubFetch } from './helpers.ts';

const cfg = fakeGithub();
const issue = { title: 'Anna - De knop', body: 'body', labels: ['bug', 'via-app'] };

const json = (data: unknown, status = 201, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A response whose body records whether it was cancelled, so "the unused body is given back" can be asserted. */
function trackedBody(status: number, headers: Record<string, string> = {}): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"message":"GitHub says something with the token inside"}'));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(stream, { status, headers }), cancelled: () => cancelled };
}

async function failureOf(run: () => Promise<unknown>): Promise<GithubFailure> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof GithubFailure, `a GithubFailure, got ${String(err)}`);
    return err;
  }
  assert.fail('expected a GithubFailure');
}

// ------------------------------------------------------------------ the request

test('createIssue: one POST to the issues of the configured repository, with the documented headers and body', async () => {
  const stub = stubFetch(() => json({ number: 42, html_url: 'https://evil.invalid/x' }));
  const result = await createIssue(stub.fetch, cfg, issue);
  assert.deepEqual(result, { number: 42 }, 'only the number is used; html_url is not returned');
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.url, 'https://api.github.com/repos/acme/car-app/issues');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['authorization'], `Bearer ${FAKE_TOKEN}`);
  assert.equal(call.headers['accept'], 'application/vnd.github+json');
  assert.equal(call.headers['x-github-api-version'], GITHUB_API_VERSION);
  assert.equal(call.headers['content-type'], 'application/json');
  assert.match(call.headers['user-agent'] ?? '', /^[\w-]+$/, 'GitHub requires a User-Agent');
  assert.deepEqual(JSON.parse((call.body as Buffer).toString('utf8')), issue);
  assert.equal(call.redirect, 'manual', 'a redirect is never followed, so the token cannot be passed on');
  assert.equal(call.hasSignal, true, 'there is a timeout');
});

test('the API version is pinned in one constant', () => {
  assert.equal(GITHUB_API_VERSION, '2022-11-28');
});

test('the owner and the name are encoded in the path', async () => {
  const stub = stubFetch(() => json({ number: 1 }));
  await createIssue(stub.fetch, makeGithubConfig({ owner: 'a-b', repo: 'x.y_z', token: FAKE_TOKEN }), issue);
  assert.equal(stub.calls[0]?.url, 'https://api.github.com/repos/a-b/x.y_z/issues');
});

// ------------------------------------------------------------------ what comes back

test('the number must be a positive whole number; anything else is an answer that cannot be used', async () => {
  for (const data of [{}, { number: 'x' }, { number: 0 }, { number: -3 }, { number: 1.5 }, { number: 2 ** 60 }, null, [], 'text']) {
    const stub = stubFetch(() => json(data));
    const failure = await failureOf(() => createIssue(stub.fetch, cfg, issue));
    assert.equal(failure.kind, 'unavailable', JSON.stringify(data));
    assert.equal(failure.status, 201);
  }
  const notJson = stubFetch(() => new Response('<html>ok</html>', { status: 201 }));
  assert.equal((await failureOf(() => createIssue(notJson.fetch, cfg, issue))).kind, 'unavailable');
});

test('a 200 with a number counts as created too', async () => {
  const stub = stubFetch(() => json({ number: 7 }, 200));
  assert.deepEqual(await createIssue(stub.fetch, cfg, issue), { number: 7 });
});

// ------------------------------------------------------------------ failures

test('every status that is not a success has a kind, and the answer is given back unread', async () => {
  const cases: Array<[number, Record<string, string>, string]> = [
    [401, {}, 'denied'],
    [403, {}, 'denied'],
    [403, { 'x-ratelimit-remaining': '1' }, 'denied'],
    [403, { 'retry-after': '30' }, 'busy'],
    [403, { 'x-ratelimit-remaining': '0' }, 'busy'],
    [429, {}, 'busy'],
    [429, { 'retry-after': '120' }, 'busy'],
    [404, {}, 'repo'],
    [410, {}, 'repo'],
    [301, { location: 'https://evil.example/' }, 'repo'],
    [302, { location: 'https://evil.example/' }, 'repo'],
    [307, {}, 'repo'],
    [308, {}, 'repo'],
    [422, {}, 'rejected'],
    [400, {}, 'rejected'],
    [405, {}, 'rejected'],
    [451, {}, 'rejected'],
    [500, {}, 'unavailable'],
    [502, {}, 'unavailable'],
    [503, {}, 'unavailable'],
    [504, {}, 'unavailable'],
  ];
  for (const [status, headers, kind] of cases) {
    const { response, cancelled } = trackedBody(status, headers);
    const stub = stubFetch(() => response);
    const failure = await failureOf(() => createIssue(stub.fetch, cfg, issue));
    assert.equal(failure.kind, kind, `${status} ${JSON.stringify(headers)}`);
    assert.equal(failure.status, status);
    assert.ok(cancelled(), `${status}: the body that is not used is cancelled`);
    // Only a kind and a status can end up in a log line: no text of GitHub's, no token.
    assert.equal(failure.message, `github ${kind} (${status})`);
    assert.ok(!util.inspect(failure).includes(FAKE_TOKEN));
    assert.ok(!JSON.stringify(failure).includes('GitHub says'));
  }
});

test('Retry-After is passed on only when it is a sensible whole number of seconds', async () => {
  const wait = async (header: string | undefined): Promise<number | undefined> => {
    const stub = stubFetch(() => new Response(null, { status: 429, headers: header === undefined ? {} : { 'retry-after': header } }));
    return (await failureOf(() => createIssue(stub.fetch, cfg, issue))).retryAfter;
  };
  assert.equal(await wait('60'), 60);
  assert.equal(await wait('3600'), 3600);
  assert.equal(await wait(undefined), undefined);
  for (const bad of ['0', '3601', '-5', '1.5', 'Wed, 21 Oct 2026 07:28:00 GMT', 'soon', '99999999']) assert.equal(await wait(bad), undefined, bad);
});

test('a timeout, a refused connection and any thrown error are "unavailable" with no status, and say nothing about the cause', async () => {
  for (const error of [new DOMException('The operation was aborted due to timeout', 'TimeoutError'), new TypeError('fetch failed'), new Error(`connect ECONNREFUSED ${FAKE_TOKEN}`)]) {
    const stub = stubFetch(() => {
      throw error;
    });
    const failure = await failureOf(() => createIssue(stub.fetch, cfg, issue));
    assert.equal(failure.kind, 'unavailable');
    assert.equal(failure.status, 0);
    assert.ok(!failure.message.includes('ECONNREFUSED') && !failure.message.includes(FAKE_TOKEN));
  }
});

// ------------------------------------------------------------------ where the token may go

test('only https://api.github.com and a loopback http address are bases the token may be sent to', () => {
  for (const ok of ['https://api.github.com', 'https://api.github.com/', 'http://127.0.0.1:4010', 'http://localhost:3000/', 'http://[::1]:8080', 'http://127.0.0.1']) {
    assert.equal(isAllowedGithubBase(ok), true, ok);
  }
  for (const bad of [
    'http://api.github.com',
    'https://github.com',
    'https://api.github.com.evil.example',
    'https://evil.example',
    'https://api.github.com:8443',
    'https://user:pass@api.github.com',
    'https://api.github.com/other',
    'https://api.github.com/?x=1',
    'http://192.168.1.5:3000',
    'http://example.com',
    'http://127.0.0.1.evil.example',
    'ftp://127.0.0.1',
    'file:///etc/passwd',
    'api.github.com',
    '',
  ]) {
    assert.equal(isAllowedGithubBase(bad), false, bad);
  }
});

test('createIssue and checkRepo refuse to send the token to a base that is not allowed, without calling fetch', async () => {
  for (const apiBase of ['https://evil.example', 'http://api.github.com', 'https://api.github.com.evil.example']) {
    const stub = stubFetch(() => json({ number: 1 }));
    const bad = makeGithubConfig({ owner: 'acme', repo: 'car-app', token: FAKE_TOKEN, apiBase });
    assert.equal((await failureOf(() => createIssue(stub.fetch, bad, issue))).kind, 'unavailable', apiBase);
    assert.equal((await checkRepo(stub.fetch, bad)).status, 'unreachable', apiBase);
    assert.equal(stub.calls.length, 0, `${apiBase}: nothing was sent`);
  }
});

test('a loopback stand-in is reachable: the same calls go to its address', async () => {
  const stub = stubFetch(() => json({ number: 5 }));
  const local = makeGithubConfig({ owner: 'acme', repo: 'car-app', token: FAKE_TOKEN, apiBase: 'http://127.0.0.1:4010/' });
  await createIssue(stub.fetch, local, issue);
  assert.equal(stub.calls[0]?.url, 'http://127.0.0.1:4010/repos/acme/car-app/issues');
});

test('the token cannot be found by looking at the configuration', () => {
  const secret = loadConfig({ GITHUB_TOKEN: FAKE_TOKEN, GITHUB_REPO: 'acme/car-app' }).github;
  assert.ok(secret);
  assert.equal(secret.token, FAKE_TOKEN, 'github.ts can still read it');
  for (const target of [secret, loadConfig({ GITHUB_TOKEN: FAKE_TOKEN, GITHUB_REPO: 'acme/car-app' })]) {
    assert.ok(!JSON.stringify(target).includes(FAKE_TOKEN), 'JSON.stringify');
    assert.ok(!util.inspect(target, { showHidden: false, depth: 5 }).includes(FAKE_TOKEN), 'util.inspect');
    assert.ok(!Object.keys(target).includes('token'), 'Object.keys');
    assert.ok(!JSON.stringify({ ...target }).includes(FAKE_TOKEN), 'a spread');
    assert.ok(!String(Object.entries(target)).includes(FAKE_TOKEN), 'Object.entries');
  }
});

// ------------------------------------------------------------------ the admin check

test('checkRepo: one GET on the repository, never a POST', async () => {
  const stub = stubFetch(() => json({ private: false, name: 'car-app' }, 200));
  const result = await checkRepo(stub.fetch, cfg);
  assert.equal(result.status, 'ok');
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.method, 'GET');
  assert.equal(call.url, 'https://api.github.com/repos/acme/car-app');
  assert.equal(call.body, undefined);
  assert.equal(call.headers['authorization'], `Bearer ${FAKE_TOKEN}`);
  assert.equal(call.headers['x-github-api-version'], GITHUB_API_VERSION);
  assert.equal(call.redirect, 'manual');
  assert.equal(call.hasSignal, true);
});

test('checkRepo: public or private, and the expiry of the token when GitHub says it', async () => {
  const expiring = stubFetch(() => json({ private: true }, 200, { 'github-authentication-token-expiration': '2026-12-31 23:59:59 UTC' }));
  assert.deepEqual(await checkRepo(expiring.fetch, cfg), { status: 'ok', private: true, tokenExpiresAt: '2026-12-31T23:59:59.000Z' });
  const plain = stubFetch(() => json({ private: false }, 200));
  assert.deepEqual(await checkRepo(plain.fetch, cfg), { status: 'ok', private: false, tokenExpiresAt: null });
  const unclear = stubFetch(() => json({ private: 'yes' }, 200));
  assert.deepEqual(await checkRepo(unclear.fetch, cfg), { status: 'ok', private: null, tokenExpiresAt: null });
  const notJson = stubFetch(() => new Response('hello', { status: 200 }));
  assert.deepEqual(await checkRepo(notJson.fetch, cfg), { status: 'ok', private: null, tokenExpiresAt: null });
  const badDate = stubFetch(() => json({ private: false }, 200, { 'github-authentication-token-expiration': 'next tuesday' }));
  assert.equal((await checkRepo(badDate.fetch, cfg)).tokenExpiresAt, null);
});

test('checkRepo: a refused token, a repository that is not found (GitHub also says 404 for a private one the token cannot see) and an answer that is no answer', async () => {
  const status = async (code: number, headers: Record<string, string> = {}) => (await checkRepo(stubFetch(() => new Response(null, { status: code, headers })).fetch, cfg)).status;
  assert.equal(await status(401), 'token_rejected');
  assert.equal(await status(403), 'token_rejected');
  assert.equal(await status(403, { 'x-ratelimit-remaining': '0' }), 'unreachable', 'a rate limit says nothing about the token');
  assert.equal(await status(429), 'unreachable');
  assert.equal(await status(404), 'repo_not_found');
  assert.equal(await status(410), 'repo_not_found');
  assert.equal(await status(301), 'repo_not_found');
  assert.equal(await status(500), 'unreachable');
  assert.equal(await status(503), 'unreachable');
  assert.equal(await status(422), 'unreachable');
  const thrown = stubFetch(() => {
    throw new TypeError('fetch failed');
  });
  assert.deepEqual(await checkRepo(thrown.fetch, cfg), { status: 'unreachable', private: null, tokenExpiresAt: null });
});

test('checkRepo: the expiry is kept on a 404 (the token is valid) and left out when the token is refused', async () => {
  const header = { 'github-authentication-token-expiration': '2027-01-02 03:04:05 UTC' };
  assert.equal((await checkRepo(stubFetch(() => new Response(null, { status: 404, headers: header })).fetch, cfg)).tokenExpiresAt, '2027-01-02T03:04:05.000Z');
  assert.equal((await checkRepo(stubFetch(() => new Response(null, { status: 500, headers: header })).fetch, cfg)).tokenExpiresAt, null);
});

test('the expiry header is read strictly: GitHub\'s own format and ISO, never anything else', () => {
  assert.equal(parseTokenExpiry('2026-12-31 23:59:59 UTC'), '2026-12-31T23:59:59.000Z');
  assert.equal(parseTokenExpiry('2026-12-31 23:59:59 +0000'), '2026-12-31T23:59:59.000Z');
  assert.equal(parseTokenExpiry('2026-12-31T23:59:59Z'), '2026-12-31T23:59:59.000Z');
  assert.equal(parseTokenExpiry('2026-12-31T23:59:59.250Z'), '2026-12-31T23:59:59.000Z');
  assert.equal(parseTokenExpiry(' 2026-12-31 23:59:59 UTC '), '2026-12-31T23:59:59.000Z');
  for (const bad of [null, '', 'never', '2026-12-31', '2026-13-01 00:00:00 UTC', '2026-02-31 00:00:00 UTC', '2026-12-31 24:00:00 UTC', '2026-12-31 23:59:59 PST', '2026-12-31 23:59:59 +0200', '1999-01-01 00:00:00 UTC', '2026-12-31 23:59:59 UTC; DROP', '20261231']) {
    assert.equal(parseTokenExpiry(bad), null, String(bad));
  }
});

test('checkRepo: the body of an answer that is not used is given back, as createIssue does', async () => {
  for (const status of [401, 403, 404, 410, 301, 429, 500]) {
    const { response, cancelled } = trackedBody(status);
    const result = await checkRepo(stubFetch(() => response).fetch, cfg);
    assert.notEqual(result.status, 'ok', String(status));
    assert.ok(cancelled(), `${status}: the body that is not used is cancelled`);
  }
});

// ------------------------------------------------------------------ the timeout

test('both calls give up after 10 seconds, and a call that is still waiting when that happens is "unavailable"', async () => {
  const asked: number[] = [];
  const clock = new AbortController();
  const timeout = mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return clock.signal;
  });
  try {
    // A GitHub that never answers: this fetch settles only when its signal is aborted, which is what a real one does.
    const hanging = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const create = failureOf(() => createIssue(hanging, cfg, issue));
    const check = checkRepo(hanging, cfg);
    clock.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    const failure = await create;
    assert.equal(failure.kind, 'unavailable');
    assert.equal(failure.status, 0, 'no answer, so no status');
    assert.deepEqual(await check, { status: 'unreachable', private: null, tokenExpiresAt: null });
    assert.deepEqual(asked, [GITHUB_TIMEOUT_MS, GITHUB_TIMEOUT_MS], 'the signal that was given to fetch is the timeout, for the issue and for the check');
    assert.equal(GITHUB_TIMEOUT_MS, 10_000, 'ten seconds: long enough for GitHub, short enough for a person who waits');
  } finally {
    timeout.mock.restore();
  }
});
