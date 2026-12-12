// In-app feedback: a signed-in member picks Bug or Idee, types a title and a description, and the server creates a
// GitHub issue for it, under the owner's account, DURING that request (src/github.ts; no queue, no retry worker). The
// feature is off without GITHUB_TOKEN and GITHUB_REPO (src/config.ts): the form says so and nothing calls GitHub.
//
// What is stored: nothing. There is no table, no migration, nothing in a backup. The limits and the duplicate guard
// live in this process's memory (and start again at a restart), on the injected clock.
//
// What the issue holds (src/feedback-text.ts): the title "{display name} - {title}", the labels, and a body with the
// description and a small context block, all of it made inert. What it never holds: an e-mail address, a user name, an
// IP address, a session, or the raw User-Agent (only a browser and system family worked out from it, which is neither
// stored nor logged).
//
// What the person gets back: the issue number and a link the app builds itself from GITHUB_REPO and that number. The
// html_url GitHub returns is never read. A failure is a stable app code with a Dutch sentence (public/strings.js); the
// code never is a 401 (the app would take it for a signed-out session), and no text of GitHub's reaches the client or
// the log. Log lines carry ids, the kind of feedback and a status, never a title, a description or the token.
//
// Three guards, all before GitHub is called and all in memory:
//  - a duplicate guard: the same person sending the same type, title and description within 10 minutes gets the first
//    result back (200 with duplicate: true) and no second issue; two identical requests at the same moment share one call;
//    a failed attempt is not remembered, so sending it again is a real second try;
//  - a limit per person (5 an hour: a failed call counts, a refused form or a duplicate does not);
//  - a limit for the household (30 a day).
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './auth.ts';
import { findProjectRoot } from './config.ts';
import {
  FEEDBACK_TYPES,
  LABELS,
  type FeedbackType,
  cleanDescription,
  cleanName,
  cleanTitle,
  describeClient,
  hasReference,
  issueBody,
  issueTitle,
} from './feedback-text.ts';
import { GithubFailure, checkRepo, createIssue } from './github.ts';
import { HttpError, me, ok, type Ctx, type Principal, type Router } from './http.ts';
import { Fields } from './validate.ts';

export const FEEDBACK_PER_PERSON_PER_HOUR = 5;
export const FEEDBACK_PER_DAY = 30;
export const DUPLICATE_WINDOW_MS = 10 * 60_000;
/** How many remembered results the duplicate guard keeps at most (a household sends a handful: this only bounds memory). */
export const REMEMBER_MAX = 200;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The admin check: 6 an admin in 5 minutes. It is a read on GitHub's API, so it is not free to hammer. */
export const ADMIN_CHECKS = 6;
export const ADMIN_CHECK_WINDOW_MS = 5 * 60_000;
/** Coarse limits on what is read from the body; the exact rules (3 to 120 and 1 to 5000 code points) are in feedback-text.ts. */
const RAW_TITLE_MAX = 1_000;
const RAW_DESCRIPTION_MAX = 20_000;

/**
 * The screens a person can come from (the routes of public/app.js, except Meer and Feedback itself). Only a name from
 * this list ends up in the issue; anything else is "unknown", never an error: an old copy of the app on a phone may
 * send a name this server does not know, and that must not stop the feedback. test/feedback.test.ts ties the list to app.js.
 */
export const SCREENS: readonly string[] = ['home', 'agenda', 'reserve', 'series', 'inbox', 'usage', 'fuel', 'tickets', 'stats', 'history', 'car', 'account'];

let versionOfApp: string | undefined;
/** The version in package.json (a constant for now), for the context block; "unknown" when it cannot be read. */
export function appVersion(): string {
  if (versionOfApp !== undefined) return versionOfApp;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(findProjectRoot(), 'package.json'), 'utf8')) as { version?: unknown };
    versionOfApp = typeof pkg.version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(pkg.version) ? pkg.version : 'unknown';
  } catch {
    versionOfApp = 'unknown';
  }
  return versionOfApp;
}

/** The screen label for the context block: a known route name, else "unknown". Shape-checked, never a validation error. */
function screenLabel(raw: unknown): string {
  return typeof raw === 'string' && SCREENS.includes(raw) ? raw : 'unknown';
}

/** What a failure of the GitHub call is called to the client. The codes are literals here so test/strings.test.ts sees them. */
function toHttpError(err: unknown): HttpError {
  if (err instanceof GithubFailure) {
    switch (err.kind) {
      case 'denied':
        return new HttpError(502, 'feedback_github_denied', 'GitHub did not accept the token');
      case 'busy':
        return new HttpError(503, 'feedback_github_busy', 'GitHub asks to slow down', { headers: { 'Retry-After': String(err.retryAfter ?? 60) } });
      case 'repo':
        return new HttpError(502, 'feedback_repo_unavailable', 'The repository was not found');
      case 'rejected':
        return new HttpError(502, 'feedback_rejected', 'GitHub refused the issue');
      case 'unavailable':
        return new HttpError(502, 'feedback_unavailable', 'GitHub did not give a usable answer');
    }
  }
  return new HttpError(502, 'feedback_unavailable', 'GitHub did not give a usable answer');
}

/** Seconds until the oldest of `stamps` leaves a window of `windowMs`, at least 1. */
export function waitSeconds(oldest: number, windowMs: number, now: number): number {
  return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
}

/** Drop the stamps older than `windowMs` from every list of a map, and the lists that end up empty. */
export function pruneStamps(map: Map<number, number[]>, now: number, windowMs: number): void {
  for (const [id, stamps] of map) {
    const live = stamps.filter((t) => t > now - windowMs);
    if (live.length === 0) map.delete(id);
    else map.set(id, live);
  }
}

/**
 * Everything the feedback route remembers, in memory: the sends of each person in the last hour and of the household in
 * the last day, the results of sends that worked (for the duplicate window), the sends under way, and the checks of each
 * admin. sweep() drops what has expired and caps the duplicate memory, so none of it grows beyond what happened in the last
 * day. It is a class of its own so that a test can fill it and look at what is left.
 */
export class FeedbackState {
  /** Sends of one person in the last hour (a failed call is still a send). */
  readonly perPerson = new Map<number, number[]>();
  /** Sends of everybody in the last day. */
  perDay: number[] = [];
  /** Results of sends that worked, by person and text, for the duplicate window. */
  readonly recent = new Map<string, { number: number; at: number }>();
  /** Sends under way: a second identical request waits for the first instead of making an issue of its own. */
  readonly inFlight = new Map<string, Promise<number>>();
  /** Admin checks of one admin in the last minutes. */
  readonly checks = new Map<number, number[]>();

  /** Drop what has expired from every map, and keep only the newest REMEMBER_MAX results. */
  sweep(now: number): void {
    pruneStamps(this.perPerson, now, HOUR_MS);
    this.perDay = this.perDay.filter((t) => t > now - DAY_MS);
    for (const [key, entry] of this.recent) if (entry.at <= now - DUPLICATE_WINDOW_MS) this.recent.delete(key);
    // Hard cap: the oldest results go first (a Map keeps insertion order).
    for (const key of this.recent.keys()) {
      if (this.recent.size <= REMEMBER_MAX) break;
      this.recent.delete(key);
    }
    pruneStamps(this.checks, now, ADMIN_CHECK_WINDOW_MS);
  }
}

export function registerFeedbackRoutes(router: Router, ctx: Ctx): void {
  const { config } = ctx;
  const state = new FeedbackState();

  /** Put one send on the books for this person and for the household, or answer 429. Called before GitHub is. */
  function reserve(actor: Principal, now: number): void {
    const mine = state.perPerson.get(actor.id) ?? [];
    if (mine.length >= FEEDBACK_PER_PERSON_PER_HOUR) {
      ctx.log({ event: 'feedback.rate_limited', by: actor.id, limit: 'hour' });
      throw new HttpError(429, 'feedback_hour_limit', 'Too much feedback in an hour', { headers: { 'Retry-After': String(waitSeconds(mine[0] as number, HOUR_MS, now)) } });
    }
    if (state.perDay.length >= FEEDBACK_PER_DAY) {
      ctx.log({ event: 'feedback.rate_limited', by: actor.id, limit: 'day' });
      throw new HttpError(429, 'feedback_day_limit', 'Too much feedback today', { headers: { 'Retry-After': String(waitSeconds(state.perDay[0] as number, DAY_MS, now)) } });
    }
    state.perPerson.set(actor.id, [...mine, now]);
    state.perDay = [...state.perDay, now];
  }

  /** The link to the issue, built from the configuration and the number, never taken from GitHub's answer. */
  const issueUrl = (number: number): string => `https://github.com/${config.github?.owner}/${config.github?.repo}/issues/${number}`;

  router.add('POST', '/api/feedback', 'user', async (req) => {
    const actor = me(req);
    const github = config.github;
    if (!github) throw new HttpError(503, 'feedback_not_configured', 'Feedback is not set up on this server');
    const body = await req.json();
    const f = new Fields(body);
    const type = f.oneOf('type', FEEDBACK_TYPES);
    const rawTitle = f.string('title', { max: RAW_TITLE_MAX });
    const rawDescription = f.string('description', { max: RAW_DESCRIPTION_MAX, trim: false });
    let title: string | undefined;
    if (rawTitle !== undefined) {
      const clean = cleanTitle(rawTitle);
      if (!clean.ok) f.fail('title', clean.code);
      else if (hasReference(clean.value)) f.fail('title', 'has_reference');
      else title = clean.value;
    }
    let description: string | undefined;
    if (rawDescription !== undefined) {
      const clean = cleanDescription(rawDescription);
      if (clean.ok) description = clean.value;
      else f.fail('description', clean.code);
    }
    f.done();
    // f.done() threw when anything was wrong, so all three are here.
    const kind = type as FeedbackType;
    const cleanedTitle = title as string;
    const cleanedDescription = description as string;

    const now = ctx.clock.now().getTime();
    state.sweep(now);
    const key = `${actor.id}:${sha256Hex(`${kind}\n${cleanedTitle}\n${cleanedDescription}`)}`;
    const duplicateOf = (number: number) => {
      ctx.log({ event: 'feedback.duplicate', by: actor.id, number });
      return ok({ number, url: issueUrl(number), duplicate: true });
    };
    const done = state.recent.get(key);
    if (done) return duplicateOf(done.number);
    // No await between this check and state.inFlight.set() below: that keeps "one call for two identical requests" atomic.
    const pending = state.inFlight.get(key);
    if (pending) return duplicateOf(await pending);

    reserve(actor, now);
    const name = cleanName(actor.displayName);
    const issue = {
      title: issueTitle(name, cleanedTitle),
      body: issueBody({
        type: kind,
        name,
        description: cleanedDescription,
        version: appVersion(),
        screen: screenLabel(body['screen']),
        client: describeClient(req.headers['user-agent']),
        sentAt: new Date(now).toISOString(),
      }),
      labels: LABELS[kind],
    };
    const send = (async (): Promise<number> => {
      try {
        const { number } = await createIssue(ctx.fetch, github, issue);
        state.recent.set(key, { number, at: now });
        ctx.log({ event: 'feedback.created', by: actor.id, kind, number });
        return number;
      } catch (err) {
        const failure = toHttpError(err);
        // A kind and a status: nothing GitHub said, nothing the person typed, never the token. Something that is not a
        // GithubFailure is a defect in this code, not an answer of GitHub: it also gets the name of the error (never its
        // message), so that it does not hide behind "status 0" among the timeouts.
        ctx.log({
          event: 'feedback.failed',
          by: actor.id,
          kind,
          reason: failure.code,
          status: err instanceof GithubFailure ? err.status : 0,
          ...(err instanceof GithubFailure ? {} : { error: err instanceof Error ? err.name : typeof err }),
        });
        throw failure;
      } finally {
        state.inFlight.delete(key);
      }
    })();
    state.inFlight.set(key, send);
    const number = await send;
    return ok({ number, url: issueUrl(number) }, 201);
  });

  // The admin's check of the link: one read-only GET on the repository. It never creates an issue.
  router.add('POST', '/api/admin/feedback/check', 'admin', async (req) => {
    const actor = me(req);
    const now = ctx.clock.now().getTime();
    state.sweep(now);
    const mine = state.checks.get(actor.id) ?? [];
    if (mine.length >= ADMIN_CHECKS) {
      ctx.log({ event: 'feedback.rate_limited', by: actor.id, limit: 'check' });
      throw new HttpError(429, 'too_many_attempts', 'Too many checks. Try again later.', { headers: { 'Retry-After': String(waitSeconds(mine[0] as number, ADMIN_CHECK_WINDOW_MS, now)) } });
    }
    state.checks.set(actor.id, [...mine, now]);
    const github = config.github;
    if (!github) return ok({ status: 'not_configured', repo: null, private: null, tokenExpiresAt: null });
    const result = await checkRepo(ctx.fetch, github);
    ctx.log({ event: 'feedback.checked', by: actor.id, status: result.status });
    return ok({ status: result.status, repo: `${github.owner}/${github.repo}`, private: result.private, tokenExpiresAt: result.tokenExpiresAt });
  });
}
