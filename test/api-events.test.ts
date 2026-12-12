// What the request layer (public/api.js) tells the trail of steps and the error reporter about every finished request: method,
// path without its query, status, the server's own request id, the time, and whether the answer was a connection failure or a
// 2xx answer that is not a JSON object. The reporter's whole false-positive net rests on two rules checked here: only a
// 12-hex X-Request-Id counts as the server's, and a body that could not be READ is a network failure, never a wrong answer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, api, get, onApiEvent, post, type ApiEvent } from '../public/api.js';
import { NOW, Reply, refuse, withClient } from './fake-dom.ts';

const RID = '0123456789ab';

/** Collect the events of one body. */
async function watched(fn: (events: ApiEvent[]) => Promise<void>): Promise<void> {
  const events: ApiEvent[] = [];
  const stop = onApiEvent((e) => void events.push(e));
  try {
    await fn(events);
  } finally {
    stop();
  }
}

/** Answer the next fetch with this response (one that api.js reads: status, ok, headers, json, statusText). */
function answer(make: () => unknown): void {
  (globalThis as Record<string, unknown>)['fetch'] = async () => make();
}
const respond = (status: number, headers: Record<string, string>, json: () => Promise<unknown>) => ({ status, ok: status >= 200 && status < 300, statusText: 'x', headers: new Headers(headers), json });

test('a finished request is announced with its method, path without the query, status, request id and time', () =>
  withClient({ now: NOW, routes: { 'GET /api/things/7': () => new Reply({ ok: true }, 200, { 'X-Request-Id': RID }) } }, async () => {
    await watched(async (events) => {
      const body = await get('/api/things/7?from=2026-01-01&secret=abc');
      assert.deepEqual(body, { ok: true });
      assert.equal(events.length, 1);
      assert.deepEqual({ ...events[0], ms: 0 }, { method: 'GET', path: '/api/things/7', status: 200, rid: RID, ms: 0, failure: null, shape: false });
    });
  }));

test('only a 12-character hex X-Request-Id is the server\'s: anything else reads as no id', () =>
  withClient({ now: NOW, routes: {} }, async ({ api: stub }) => {
    stub.restore();
    await watched(async (events) => {
      for (const id of [undefined, '', 'ABCDEF123456', '0123456789a', '0123456789abc', 'g123456789ab', '<script>alert(1)</script>']) {
        answer(() => respond(200, id === undefined ? {} : { 'x-request-id': id }, async () => ({ ok: true })));
        await get('/api/x');
      }
      answer(() => respond(200, { 'x-request-id': RID }, async () => ({ ok: true })));
      await get('/api/x');
      assert.deepEqual(events.map((e) => e.rid), [null, null, null, null, null, null, null, RID]);
    });
  }));

test('a 2xx answer with the server id whose body was read and is not a JSON object is a wrong shape; without the id it is not', () =>
  withClient({ now: NOW, routes: {} }, async ({ api: stub }) => {
    stub.restore();
    await watched(async (events) => {
      const cases: Array<[string, Record<string, string>, () => Promise<unknown>, boolean]> = [
        ['an object', { 'x-request-id': RID }, async () => ({ ok: true }), false],
        ['an array', { 'x-request-id': RID }, async () => [1, 2], false],
        ['a string', { 'x-request-id': RID }, async () => 'oops', true],
        ['a number', { 'x-request-id': RID }, async () => 5, true],
        ['null', { 'x-request-id': RID }, async () => null, true],
        ['html that is not JSON', { 'x-request-id': RID }, async () => Promise.reject(new SyntaxError('Unexpected token <')), true],
        ['a string from a proxy (no id)', {}, async () => 'oops', false],
      ];
      for (const [, headers, json] of cases) {
        answer(() => respond(200, headers, json));
        await api('GET', '/api/x').catch(() => null);
      }
      assert.deepEqual(events.map((e) => e.shape), cases.map((c) => c[3]), cases.map((c) => c[0]).join(', '));
    });
  }));

test('a body that could not be read (the connection dropped) is a network failure and never a wrong shape', () =>
  withClient({ now: NOW, routes: {} }, async ({ api: stub }) => {
    stub.restore();
    await watched(async (events) => {
      answer(() => respond(200, { 'x-request-id': RID }, async () => Promise.reject(new TypeError('terminated'))));
      await get('/api/x');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.failure, 'network');
      assert.equal(events[0]?.shape, false);
    });
  }));

test('a 204 is announced and is never a wrong shape; no connection and a cancelled request say so', () =>
  withClient({ now: NOW, routes: { 'DELETE /api/things/1': () => new Reply(null, 204, { 'X-Request-Id': RID }) } }, async ({ api: stub }) => {
    await watched(async (events) => {
      assert.equal(await api('DELETE', '/api/things/1'), null);
      assert.deepEqual({ status: events[0]?.status, shape: events[0]?.shape, rid: events[0]?.rid }, { status: 204, shape: false, rid: RID });
      stub.restore();
      (globalThis as Record<string, unknown>)['fetch'] = async () => {
        throw new TypeError('Failed to fetch');
      };
      await assert.rejects(get('/api/x'), (e: unknown) => e instanceof ApiError && e.code === 'network');
      const controller = new AbortController();
      controller.abort();
      (globalThis as Record<string, unknown>)['fetch'] = async () => {
        throw new DOMException('aborted', 'AbortError');
      };
      await assert.rejects(api('GET', '/api/x', undefined, { signal: controller.signal }), (e: unknown) => e instanceof ApiError && e.code === 'aborted');
      assert.deepEqual(events.slice(1).map((e) => [e.failure, e.status, e.rid]), [['network', 0, null], ['aborted', 0, null]]);
    });
  }));

test('an error answer carries the request id on the ApiError, and the event comes before the throw', () =>
  withClient({ now: NOW, routes: { 'POST /api/usage': () => new Reply({ error: { code: 'internal', message: 'x' } }, 500, { 'X-Request-Id': RID }), 'GET /api/nope': () => refuse(404, 'not_found') } }, async () => {
    await watched(async (events) => {
      await assert.rejects(post('/api/usage', { a: 1 }), (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.requestId, RID);
        assert.equal(e.status, 500);
        assert.equal(events.length, 1, 'announced before the caller sees the error');
        return true;
      });
      await assert.rejects(get('/api/nope'), (e: unknown) => e instanceof ApiError && e.requestId === null);
      assert.deepEqual(events.map((e) => [e.status, e.rid, e.shape]), [[500, RID, false], [404, null, false]]);
    });
  }));

test('the report request itself is never announced, and an observer that throws or stops cannot change what the caller gets', () =>
  withClient({ now: NOW, routes: { 'POST /api/feedback/error': () => new Reply({ ok: true }, 201, { 'X-Request-Id': RID }), 'GET /api/y': () => new Reply({ y: 1 }) } }, async () => {
    await watched(async (events) => {
      const stop = onApiEvent(() => {
        throw new Error('observer bug');
      });
      assert.deepEqual(await post('/api/feedback/error', { kind: 'api' }), { ok: true });
      assert.deepEqual(events, [], 'nothing about the report request');
      assert.deepEqual(await get('/api/y'), { y: 1 }, 'a throwing observer changes nothing');
      assert.equal(events.length, 1);
      stop();
      await get('/api/y');
      assert.equal(events.length, 2, 'the other observer goes on');
    });
  }));

