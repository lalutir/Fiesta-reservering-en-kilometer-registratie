// The last server errors, in memory, so that a bug report made in the browser can say what the server did when the
// request failed (src/error-report.ts looks a record up by the X-Request-Id the browser saw). Nothing is written to disk,
// to the database or to a backup; a restart empties it.
//
// What a record holds, and what it never does:
//  - It holds: the request id, who it was (a user id), the method, the ROUTE PATTERN ("/api/usage/:id", never the real
//    path), the status, the name and code of the error (plain identifiers only), the message after it went through
//    scrubMessage (secrets out, quoted values out) and cut at 200 characters, up to 8 frames of the app's own files
//    without line numbers, and the time.
//  - It never holds: a request or response body, a header, a cookie, a query string, a value a person typed, or a stack
//    from node_modules or node itself.
// Only an unexpected error (not an HttpError, which is the app answering on purpose) is recorded, from the one place that
// turns one into a 500 (app.ts). Background jobs are not requests and are not recorded.
//
// 200 records, one hour. A record is handed out only to the same signed-in person it belongs to: another person who
// knows or guesses a request id gets nothing.
import { parseFrames, scrubMessage } from '../shared/redact.js';
import type { Clock } from './config.ts';

export const RING_CAPACITY = 200;
export const RING_MAX_AGE_MS = 60 * 60_000;
export const RING_MESSAGE_MAX = 200;
export const RING_FRAMES_MAX = 8;

export interface ServerFrame {
  file: string;
  fn: string;
}

export interface ServerError {
  rid: string;
  userId: number | null;
  method: string;
  /** The route pattern, or null for an error before routing. */
  route: string | null;
  status: number;
  name: string;
  code: string;
  message: string;
  frames: ServerFrame[];
  /** Epoch milliseconds on the injected clock. */
  at: number;
}

export interface ErrorRing {
  record(input: { rid: string; userId: number | null; method: string; route: string | null; status: number; error: unknown }): void;
  /** The record of this request, only for the person it belongs to and only while it is fresh. */
  find(rid: string, userId: number): ServerError | undefined;
  size(): number;
}

/** A plain identifier: the name of an error class. Anything else (a name somebody set to a sentence) is just "Error". */
function plainName(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value) ? value : 'Error';
}

/** A plain error code ("ERR_SQLITE_ERROR"), or nothing. */
function plainCode(value: unknown): string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(value) ? value : '';
}

export function createErrorRing(clock: Clock): ErrorRing {
  let records: ServerError[] = [];

  function prune(now: number): void {
    records = records.filter((r) => r.at > now - RING_MAX_AGE_MS);
    if (records.length > RING_CAPACITY) records = records.slice(records.length - RING_CAPACITY);
  }

  return {
    record({ rid, userId, method, route, status, error }) {
      const now = clock.now().getTime();
      const err = error as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown } | null;
      const frames = parseFrames(err?.stack)
        .filter((f) => f.kind === 'app')
        .slice(0, RING_FRAMES_MAX)
        .map((f) => ({ file: f.file, fn: f.fn }));
      records.push({
        rid,
        userId,
        method,
        route,
        status,
        name: plainName(err?.name),
        code: plainCode(err?.code),
        message: scrubMessage(err?.message ?? '', RING_MESSAGE_MAX),
        frames,
        at: now,
      });
      prune(now);
    },
    find(rid, userId) {
      prune(clock.now().getTime());
      return records.find((r) => r.rid === rid && r.userId === userId);
    },
    size: () => records.length,
  };
}
