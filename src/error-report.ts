// A bug report of an error: POST /api/feedback/error. The browser (public/errorreport.js) sends the trail of steps and the
// facts of an error it thinks is a bug; this route checks everything again (src/error-report-text.ts), works out a
// fingerprint, and then
//  - the first time that fingerprint is seen, creates ONE issue "{name} - {generated title}" with the labels bug, via-app
//    and auto-report and a marker line;
//  - when an OPEN issue with that fingerprint exists, adds ONE comment to it and creates nothing;
//  - when the match is CLOSED, creates a new issue that says "Previously reported as #N (closed)".
// It reuses the feedback plumbing: src/github.ts (the only code that calls GitHub, through Ctx.fetch), the text rules of
// src/feedback-text.ts, the limit helpers of src/feedback.ts. The feature is off without GITHUB_TOKEN and GITHUB_REPO and with
// ERROR_REPORTS=off (errorReportsOn in src/config.ts); the route then answers 503 and calls nothing.
//
// What is stored: nothing. The fingerprints GitHub already knows, who reported what, and the limits live in this process's
// memory and start again at a restart. After a restart the first report lists the open and closed issues labelled
// auto-report (one call, the newest 100) and trusts only the marker on the first line of a body and the number and state of
// each issue; an older issue that is no longer in those 100 can be reported again (documented). The list is also read again
// by the report that follows a creation whose answer was lost (no answer, a 5xx): GitHub may have made the issue, and the
// marker then turns the retry into a comment instead of a second public issue.
//
// Guards, all before GitHub is called and all in memory on the injected clock:
//  - the same person reporting the same fingerprint within 24 hours gets the first result back and nothing is sent;
//  - two reports of one fingerprint at the same moment (also from two people) share one GitHub call: the second waits, then
//    finds the issue and adds its comment, so there is never a second issue for one bug;
//  - limits, separate from the feedback limits: 3 an hour and 10 a day for a person, 20 a day for the household. A call that
//    failed still used its place, like feedback; a duplicate used none.
//
// What the answer says: the issue number and a link built from GITHUB_REPO. A failure is a stable code with a Dutch sentence
// (public/strings.js), never a 401, with no word of GitHub's and never the token. Log lines carry ids, the kind, the
// fingerprint, a status and, for a failed request, its request id (reportedRid: the `error` line of that request has the stack).
import { errorReportsOn } from './config.ts';
import type { ErrorRing, ServerError } from './error-ring.ts';
import { commentBody, fingerprintFor, parseReport, reportBody, reportTitle, titleFacts, REPORT_MAX_BYTES, type ParsedReport } from './error-report-text.ts';
import { appVersion, pruneStamps, waitSeconds } from './feedback.ts';
import { AUTO_REPORT_LABEL, VIA_APP_LABEL, cleanName, describeClient } from './feedback-text.ts';
import { GithubFailure, commentOnIssue, createIssue, getIssue, listIssues } from './github.ts';
import { HttpError, me, ok, type Ctx, type Principal, type Router } from './http.ts';

/** Every number of the feature in one place. */
export const ERROR_REPORT_LIMITS = {
  perPersonPerHour: 3,
  perPersonPerDay: 10,
  perDay: 20,
  /** The same person and the same fingerprint again within this time: nothing is sent. */
  duplicateMs: 24 * 3_600_000,
  /** How long a fingerprint to issue pairing is remembered, and how often the list of issues is read again. */
  knownMs: 24 * 3_600_000,
  /** How many pairings are kept at most (a household makes a handful: this only bounds memory). */
  knownMax: 500,
} as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

interface Known {
  number: number;
  state: 'open' | 'closed';
  at: number;
}

export type ReportAction = 'created' | 'commented';
interface Outcome {
  number: number;
  action: ReportAction;
}

/** Everything the route remembers, in memory. A class of its own so that a test can fill it and look at what is left. */
export class ErrorReportState {
  readonly perPerson = new Map<number, number[]>();
  readonly perPersonDay = new Map<number, number[]>();
  perDay: number[] = [];
  /** "person:fingerprint" to the issue it was sent to, for the duplicate window. */
  readonly seen = new Map<string, { number: number; at: number }>();
  /** The issue of a fingerprint, as GitHub last said. */
  readonly known = new Map<string, Known>();
  /** Reports under way, by FINGERPRINT: a second one, from anybody, waits for the first instead of making an issue of its own. */
  readonly inFlight = new Map<string, Promise<Outcome>>();
  /** When the list of issues was last read successfully; null before the first time. */
  listedAt: number | null = null;
  /** A list call under way, shared by whoever needs it. */
  listing: Promise<void> | null = null;

  sweep(now: number): void {
    pruneStamps(this.perPerson, now, HOUR_MS);
    pruneStamps(this.perPersonDay, now, DAY_MS);
    this.perDay = this.perDay.filter((t) => t > now - DAY_MS);
    expire(this.seen, now, ERROR_REPORT_LIMITS.duplicateMs);
    expire(this.known, now, ERROR_REPORT_LIMITS.knownMs);
  }
}

/** Forget what is older than `ttlMs`, then the oldest beyond the hard cap (a Map keeps insertion order). */
function expire(map: Map<string, { at: number }>, now: number, ttlMs: number): void {
  for (const [key, entry] of map) if (entry.at <= now - ttlMs) map.delete(key);
  for (const key of map.keys()) {
    if (map.size <= ERROR_REPORT_LIMITS.knownMax) break;
    map.delete(key);
  }
}

/** What a failure of the GitHub call is called to the client. The codes are literals here so test/strings.test.ts sees them. */
function toHttpError(err: unknown): HttpError {
  if (err instanceof GithubFailure && err.kind === 'denied') return new HttpError(502, 'error_report_denied', 'GitHub did not accept the token');
  if (err instanceof GithubFailure && err.kind === 'busy') {
    return new HttpError(503, 'error_report_busy', 'GitHub asks to slow down', { headers: { 'Retry-After': String(err.retryAfter ?? 60) } });
  }
  // Everything else (a missing repository, a refused issue, no usable answer, a defect of this code) reads the same to the person.
  return new HttpError(502, 'error_report_unavailable', 'GitHub did not give a usable answer');
}

export function registerErrorReportRoutes(router: Router, ctx: Ctx, ring: ErrorRing): void {
  const { config } = ctx;
  const state = new ErrorReportState();

  /** Put one report on the books for this person and for the household, or answer 429. Called before GitHub is. */
  function reserve(actor: Principal, now: number): void {
    const hour = state.perPerson.get(actor.id) ?? [];
    const day = state.perPersonDay.get(actor.id) ?? [];
    const refuse = (limit: string, code: string, oldest: number, windowMs: number): never => {
      ctx.log({ event: 'error_report.rate_limited', by: actor.id, limit });
      throw new HttpError(429, code, 'Too many error reports', { headers: { 'Retry-After': String(waitSeconds(oldest, windowMs, now)) } });
    };
    if (hour.length >= ERROR_REPORT_LIMITS.perPersonPerHour) refuse('hour', 'error_report_hour_limit', hour[0] as number, HOUR_MS);
    if (day.length >= ERROR_REPORT_LIMITS.perPersonPerDay) refuse('day', 'error_report_day_limit', day[0] as number, DAY_MS);
    if (state.perDay.length >= ERROR_REPORT_LIMITS.perDay) refuse('household', 'error_report_household_limit', state.perDay[0] as number, DAY_MS);
    state.perPerson.set(actor.id, [...hour, now]);
    state.perPersonDay.set(actor.id, [...day, now]);
    state.perDay = [...state.perDay, now];
  }

  const issueUrl = (number: number): string => `https://github.com/${config.github?.owner}/${config.github?.repo}/issues/${number}`;

  /**
   * Read the issues GitHub knows once per start (and again after a day), so that a restart does not make a second issue for
   * a bug that has one. A failed read throws: the report then fails with the mapped code and nothing is created blind, and the
   * next report tries the list again. Returns whether the list was read by this call (its entries are then fresh).
   */
  async function ensureListed(now: number): Promise<boolean> {
    const github = config.github;
    if (!github) throw new GithubFailure('unavailable', 0);
    if (state.listedAt !== null && now - state.listedAt < ERROR_REPORT_LIMITS.knownMs) return false;
    if (state.listing === null) {
      state.listing = (async () => {
        try {
          const issues = await listIssues(ctx.fetch, github);
          const seen = new Set<string>();
          // Newest first: the first issue of a fingerprint is the one that counts.
          for (const issue of issues) {
            if (seen.has(issue.marker)) continue;
            seen.add(issue.marker);
            state.known.set(issue.marker, { number: issue.number, state: issue.state, at: now });
          }
          state.listedAt = now;
        } finally {
          state.listing = null;
        }
      })();
    }
    await state.listing;
    return true;
  }

  /** Make the issue or the comment. Everything that can throw a GithubFailure is in here; the caller maps it. */
  async function send(actor: Principal, report: ParsedReport, fingerprint: string, server: ServerError | undefined, version: string, client: string, now: number): Promise<Outcome> {
    const github = config.github as NonNullable<typeof config.github>;
    const name = cleanName(actor.displayName);
    const sentAt = new Date(now).toISOString();
    const listedNow = await ensureListed(now);
    let entry = state.known.get(fingerprint);
    if (entry !== undefined && !listedNow) {
      try {
        entry = { ...entry, state: (await getIssue(ctx.fetch, github, entry.number)).state, at: now };
        state.known.set(fingerprint, entry);
      } catch (err) {
        // The issue is gone (404 or 410): forget it and report as new. Anything else is a failure of this report.
        if (!(err instanceof GithubFailure) || err.kind !== 'repo') throw err;
        state.known.delete(fingerprint);
        entry = undefined;
      }
    }
    if (entry !== undefined && entry.state === 'open') {
      try {
        await commentOnIssue(ctx.fetch, github, entry.number, commentBody({ report, name, version, sentAt }));
        return { number: entry.number, action: 'commented' };
      } catch (err) {
        // The issue vanished between the look and the comment: report as new. Anything else is a failure of this report.
        if (!(err instanceof GithubFailure) || err.kind !== 'repo') throw err;
        state.known.delete(fingerprint);
        entry = undefined;
      }
    }
    const previous = entry !== undefined && entry.state === 'closed' ? entry.number : null;
    let created: { number: number };
    try {
      created = await createIssue(ctx.fetch, github, {
        title: reportTitle(actor.displayName, titleFacts(report)),
        body: reportBody({ report, fingerprint, name, version, client, sentAt, server, previous }),
        labels: ['bug', VIA_APP_LABEL, AUTO_REPORT_LABEL],
      });
    } catch (err) {
      // No answer, a 5xx or an answer that is not the issue: GitHub may have made it all the same. Creating is the one call that
      // is not safe to repeat, so the next report reads the list again (the marker finds the issue, and the retry becomes a
      // comment) instead of making a second public issue. A clear refusal (4xx) made nothing and needs no second look.
      if (err instanceof GithubFailure && err.kind === 'unavailable') state.listedAt = null;
      throw err;
    }
    const { number } = created;
    state.known.set(fingerprint, { number, state: 'open', at: now });
    return { number, action: 'created' };
  }

  router.add('POST', '/api/feedback/error', 'user', async (req) => {
    const actor = me(req);
    if (!errorReportsOn(config)) throw new HttpError(503, 'error_report_not_configured', 'Error reports are not set up on this server');
    if (Number(req.headers['content-length'] ?? 0) > REPORT_MAX_BYTES) throw new HttpError(413, 'payload_too_large', 'Request body too large', { headers: { Connection: 'close' } });
    const body = await req.json();
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > REPORT_MAX_BYTES) throw new HttpError(413, 'payload_too_large', 'Request body too large');
    const report = parseReport(body, { template: (method, path) => router.template(method, path) });
    // The server's record of the request, for this person only: it feeds the fingerprint, so that two people who hit the same
    // server error land on one issue.
    const server = report.api === null ? undefined : ring.find(report.api.requestId, actor.id);
    const fingerprint = fingerprintFor(report, server);

    state.sweep(ctx.clock.now().getTime());
    const key = `${actor.id}:${fingerprint}`;
    // The id of the request that failed, on every line of this report: with it the `error` line (and its stack) of that request is one grep away.
    const reported = report.api === null ? {} : { reportedRid: report.api.requestId };
    // A report of this fingerprint is under way: wait for it. When it worked the issue is known (a comment follows) and when
    // it failed this one tries for itself. No await between leaving this loop and putting the new promise into inFlight.
    for (let pending = state.inFlight.get(fingerprint); pending !== undefined; pending = state.inFlight.get(fingerprint)) {
      await pending.catch(() => undefined);
    }
    const now = ctx.clock.now().getTime();
    const done = state.seen.get(key);
    if (done !== undefined && done.at > now - ERROR_REPORT_LIMITS.duplicateMs) {
      ctx.log({ event: 'error_report.duplicate', by: actor.id, number: done.number, ...reported });
      return ok({ number: done.number, url: issueUrl(done.number), duplicate: true });
    }

    reserve(actor, now);
    const version = appVersion();
    const client = describeClient(req.headers['user-agent']);
    const run = (async (): Promise<Outcome> => {
      await Promise.resolve();
      try {
        const outcome = await send(actor, report, fingerprint, server, version, client, now);
        state.seen.set(key, { number: outcome.number, at: now });
        ctx.log({ event: outcome.action === 'created' ? 'error_report.created' : 'error_report.commented', by: actor.id, kind: report.kind, number: outcome.number, fp: fingerprint, ...reported });
        return outcome;
      } catch (err) {
        const failure = toHttpError(err);
        // A kind and a status: nothing GitHub said, nothing the person did, never the token. Something that is not a GithubFailure
        // is a defect in this code, not an answer of GitHub: it also gets the name of the error (never its message).
        ctx.log({
          event: 'error_report.failed',
          by: actor.id,
          kind: report.kind,
          reason: failure.code,
          status: err instanceof GithubFailure ? err.status : 0,
          ...reported,
          ...(err instanceof GithubFailure ? {} : { error: err instanceof Error ? err.name : typeof err }),
        });
        throw failure;
      } finally {
        state.inFlight.delete(fingerprint);
      }
    })();
    state.inFlight.set(fingerprint, run);
    const outcome = await run;
    return ok({ number: outcome.number, url: issueUrl(outcome.number), action: outcome.action }, outcome.action === 'created' ? 201 : 200);
  });
}
