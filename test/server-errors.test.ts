// The in-memory ring of the last server errors (src/error-ring.ts) and the way the app fills it: from the one place that turns
// an unexpected error into a 500, with the route PATTERN and the person of that request (the router remembers both per
// request, not per error). What it holds, who may read it, and that it never holds a body or a value.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RING_CAPACITY, RING_MAX_AGE_MS, createErrorRing } from '../src/error-ring.ts';
import { HttpError } from '../src/http.ts';
import { Router } from '../src/http.ts';
import { createTestApp, makeClock, rawRequest, type TestApp } from './helpers.ts';

const input = (over: Record<string, unknown> = {}) => ({ rid: 'aaaaaaaaaaaa', userId: 1 as number | null, method: 'POST', route: '/api/usage/:id' as string | null, status: 500, error: new Error('boom'), ...over });

// ------------------------------------------------------------------------------------------------ the ring itself

test('a record holds the request id, the person, the method, the route pattern, the status, the error and the time, and nothing else', () => {
  const clock = makeClock('2026-06-15T10:00:00.000Z');
  const ring = createErrorRing(clock);
  const err = Object.assign(new TypeError("Cannot read properties of undefined (reading 'secretName')"), { code: 'ERR_SOMETHING' });
  ring.record(input({ error: err }));
  const record = ring.find('aaaaaaaaaaaa', 1);
  assert.deepEqual(Object.keys(record ?? {}).sort(), ['at', 'code', 'frames', 'message', 'method', 'name', 'rid', 'route', 'status', 'userId']);
  assert.equal(record?.name, 'TypeError');
  assert.equal(record?.code, 'ERR_SOMETHING');
  assert.equal(record?.message, "Cannot read properties of undefined (reading '…')", 'a quoted value never stays');
  assert.equal(record?.route, '/api/usage/:id');
  assert.equal(record?.at, Date.parse('2026-06-15T10:00:00.000Z'));
});

test('the message is scrubbed and cut at 200 characters; a name or code that is not a plain identifier is not kept', () => {
  const ring = createErrorRing(makeClock());
  const token = `pat_${'A'.repeat(43)}`;
  const err = Object.assign(new Error(`failed for anna@example.org with ${token} ${'word '.repeat(100)}`), { name: 'Anna says hello <b>', code: 'not a code' });
  ring.record(input({ error: err }));
  const record = ring.find('aaaaaaaaaaaa', 1);
  assert.ok((record?.message.length ?? 0) <= 200);
  assert.ok(!/anna@|pat_/.test(record?.message ?? ''), record?.message);
  assert.equal(record?.name, 'Error');
  assert.equal(record?.code, '');
});

test('only frames of the app are kept, at most 8, relative to the app root and without line numbers', () => {
  const ring = createErrorRing(makeClock());
  const err = new Error('x');
  err.stack = ['Error: x', ...Array.from({ length: 12 }, (_, i) => `    at fn${i} (/srv/app/dist/src/usage.js:${i + 1}:5)`), '    at run (/srv/app/node_modules/x/index.js:1:1)', '    at node:internal/main:1:1'].join('\n');
  ring.record(input({ error: err }));
  const frames = ring.find('aaaaaaaaaaaa', 1)?.frames ?? [];
  assert.equal(frames.length, 8);
  assert.deepEqual(frames[0], { file: 'src/usage', fn: 'fn0' });
  assert.ok(frames.every((f) => /^src\/[a-z]+$/.test(f.file)));
  assert.ok(!JSON.stringify(frames).includes('node_modules') && !JSON.stringify(frames).includes('/srv'));
});

test('a record is handed out only to the person it belongs to', () => {
  const ring = createErrorRing(makeClock());
  ring.record(input({ userId: 1 }));
  ring.record(input({ rid: 'bbbbbbbbbbbb', userId: null }));
  assert.ok(ring.find('aaaaaaaaaaaa', 1));
  assert.equal(ring.find('aaaaaaaaaaaa', 2), undefined, 'another person who knows the id gets nothing');
  assert.equal(ring.find('bbbbbbbbbbbb', 1), undefined, 'a request that had nobody signed in belongs to nobody');
  assert.equal(ring.find('cccccccccccc', 1), undefined);
});

test('200 records at most: the oldest go first', () => {
  const ring = createErrorRing(makeClock());
  for (let i = 0; i < RING_CAPACITY + 25; i++) ring.record(input({ rid: i.toString(16).padStart(12, '0') }));
  assert.equal(ring.size(), RING_CAPACITY);
  assert.equal(ring.find('0'.repeat(12), 1), undefined, 'the first is gone');
  assert.ok(ring.find((RING_CAPACITY + 24).toString(16).padStart(12, '0'), 1), 'the last is there');
});

test('a record lives one hour on the injected clock', () => {
  const clock = makeClock('2026-06-15T10:00:00.000Z');
  const ring = createErrorRing(clock);
  ring.record(input());
  clock.advance(RING_MAX_AGE_MS - 1);
  assert.ok(ring.find('aaaaaaaaaaaa', 1), 'just under an hour');
  clock.advance(1);
  assert.equal(ring.find('aaaaaaaaaaaa', 1), undefined, 'an hour');
  assert.equal(ring.size(), 0, 'and it is dropped, not only hidden');
});

test('anything can be recorded without throwing: not an Error, no stack, no message', () => {
  const ring = createErrorRing(makeClock());
  for (const error of [null, undefined, 'a string', 42, {}, { stack: 5, message: {}, name: 7 }, Object.create(null)]) {
    assert.doesNotThrow(() => ring.record(input({ error })));
  }
});

// ------------------------------------------------------------------------------- the router remembers the origin

test('Router.template turns a method and a path into the route pattern, and knows nothing of a path that is not a route', () => {
  const router = new Router(() => null, false);
  router.add('GET', '/api/usage/:id', 'public', () => ({ status: 200 }));
  router.add('POST', '/api/usage', 'public', () => ({ status: 200 }));
  assert.equal(router.template('GET', '/api/usage/12'), '/api/usage/:id');
  assert.equal(router.template('GET', '//api//usage/abc/'), '/api/usage/:id', 'the router ignores empty segments');
  assert.equal(router.template('POST', '/api/usage'), '/api/usage');
  assert.equal(router.template('DELETE', '/api/usage/12'), undefined);
  assert.equal(router.template('GET', '/api/nothing'), undefined);
});

// -------------------------------------------------------------------------------- the app records unexpected errors

async function withApp(run: (t: TestApp) => Promise<void>): Promise<void> {
  const t = await createTestApp();
  try {
    await run(t);
  } finally {
    await t.close();
  }
}

test('an unexpected error is recorded with the pattern of its route and the person who made the request, under the id the caller saw', async () => {
  await withApp(async (t) => {
    const anna = await t.signIn('anna');
    t.app.router.add('GET', '/api/boom/:id', 'user', () => {
      throw new TypeError('kaboom with a value: 12');
    });
    const res = await anna.get('/api/boom/987654');
    assert.equal(res.status, 500);
    const rid = res.headers['x-request-id'] as string;
    const record = t.app.errorRing.find(rid, anna.id);
    assert.equal(record?.route, '/api/boom/:id', 'the pattern, never the real path with its id');
    assert.equal(record?.method, 'GET');
    assert.equal(record?.status, 500);
    assert.equal(record?.name, 'TypeError');
    assert.ok(!JSON.stringify(record).includes('987654'));
    const bert = await t.signIn('bert');
    assert.equal(t.app.errorRing.find(rid, bert.id), undefined, 'not for another person');
  });
});

test('an error of a request nobody was signed in for belongs to nobody', async () => {
  await withApp(async (t) => {
    t.app.router.add('GET', '/api/boom', 'public', () => {
      throw new Error('kaboom');
    });
    const rid = (await rawRequest(t.port, 'GET', '/api/boom')).headers['x-request-id'] as string;
    assert.equal(t.app.errorRing.size(), 1);
    assert.equal(t.app.errorRing.find(rid, 1), undefined);
  });
});

test('a record that cannot be made never costs the person their answer: still a plain 500 with the request id, and the failure is logged by name', async () => {
  await withApp(async (t) => {
    const anna = await t.signIn('anna');
    t.app.router.add('GET', '/api/boom', 'user', () => {
      // An error whose own properties cannot be read: only the ring looks at `code`, so only the ring trips over it.
      const err = new Error('kaboom');
      Object.defineProperty(err, 'code', {
        get() {
          throw new Error('SECRET-INSIDE-THE-GETTER');
        },
      });
      throw err;
    });
    const res = await anna.get('/api/boom');
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, 'internal');
    assert.match(String(res.headers['x-request-id']), /^[0-9a-f]{12}$/);
    assert.equal(t.app.errorRing.size(), 0, 'nothing half-recorded');
    const failed = t.logs.find((l) => l['event'] === 'error_ring.failed');
    assert.equal(failed?.['rid'], res.headers['x-request-id']);
    assert.equal(failed?.['error'], 'Error', 'the name of the error only');
    assert.ok(!JSON.stringify(failed).includes('SECRET-INSIDE-THE-GETTER'), 'never its message');
    // And the next request is served as usual.
    assert.equal((await anna.get('/api/auth/me')).status, 200);
  });
});

test('what the app answers on purpose is not recorded: an HttpError, a refusal, a 404, a bad body', async () => {
  await withApp(async (t) => {
    const anna = await t.signIn('anna');
    t.app.router.add('GET', '/api/teapot', 'user', () => {
      throw new HttpError(418, 'teapot', 'short and stout');
    });
    await anna.get('/api/teapot');
    await anna.get('/api/nothing-here');
    await anna.post('/api/reservations', { start: 'not a date' });
    await rawRequest(t.port, 'GET', '/api/reservations');
    assert.equal(t.app.errorRing.size(), 0);
  });
});

test('the request body never reaches the ring', async () => {
  await withApp(async (t) => {
    const anna = await t.signIn('anna');
    t.app.router.add('POST', '/api/boom', 'user', async (req) => {
      await req.json();
      throw new Error('kaboom');
    });
    const res = await anna.post('/api/boom', { note: 'my private note about Bert', password: 'hunter2hunter2' });
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(t.app.errorRing.find(res.headers['x-request-id'] as string, anna.id)).match(/private note|Bert|hunter2/));
  });
});

test('only requests are recorded: a background job that fails is logged by its step and leaves the ring empty', async () => {
  await withApp(async (t) => {
    // Break the daily top-up of standing reservations. tick() logs it by step and goes on with the purge and the backup.
    t.db.exec('ALTER TABLE reservation_series RENAME TO reservation_series_gone');
    try {
      assert.doesNotThrow(() => t.app.maintenance.tick());
    } finally {
      t.db.exec('ALTER TABLE reservation_series_gone RENAME TO reservation_series');
    }
    assert.ok(t.logs.some((l) => l['event'] === 'maintenance.error' && l['step'] === 'series'), 'the job really failed, and said so');
    assert.equal(t.app.errorRing.size(), 0, 'a job is nobody\'s request: there is no person or request id to keep it for');
    // A request that fails afterwards is recorded as usual (the ring is not broken by the job).
    const anna = await t.signIn('anna');
    t.app.router.add('GET', '/api/boom', 'user', () => {
      throw new Error('kaboom');
    });
    const res = await anna.get('/api/boom');
    assert.equal(t.app.errorRing.find(res.headers['x-request-id'] as string, anna.id)?.status, 500);
    assert.equal(t.app.errorRing.size(), 1);
  });
});

// The tests above take their numbers from the exported constants; this one says them in plain numbers (200 records, one hour).
test('the ring keeps 200 records for an hour, in plain numbers', () => {
  const clock = makeClock('2026-06-15T10:00:00.000Z');
  const ring = createErrorRing(clock);
  for (let i = 0; i < 201; i++) ring.record(input({ rid: i.toString(16).padStart(12, '0') }));
  assert.equal(ring.size(), 200, 'the 201st pushes the first out');
  clock.advance(60 * 60_000 - 1);
  assert.equal(ring.size(), 200, 'a millisecond short of an hour everything is still there');
  assert.ok(ring.find((200).toString(16).padStart(12, '0'), 1));
  clock.advance(1);
  assert.equal(ring.find((200).toString(16).padStart(12, '0'), 1), undefined, 'an hour later it is gone');
  assert.equal(ring.size(), 0);
});
