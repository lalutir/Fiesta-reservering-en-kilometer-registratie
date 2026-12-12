// The only code that talks to GitHub: it creates an issue for a piece of in-app feedback and, for the admin, reads
// the repository to check that the link works. It follows the pattern of src/payments.ts: `fetchFn` is injected (a
// stub in the tests, so nothing leaves the machine), nothing here logs, and an answer from GitHub is never trusted
// for more than the one field that is needed.
//
// What leaves the machine, and where:
//  - Only to api.github.com. The base address comes from config (isAllowedGithubBase: https://api.github.com, or http
//    on a loopback address for the stand-in of the tests); it is checked again before every call. Redirects are
//    never followed (redirect 'manual'), so the Authorization header cannot be passed on to another host.
//  - The token goes in the Authorization header and nowhere else. It is never put in an error, a log line or a result.
//  - A call has a timeout of 10 seconds.
//
// What comes back, and what is used of it:
//  - createIssue: the issue number, nothing else. The html_url that GitHub returns is ignored (the app builds the link
//    itself from the configured repository), and so is any error text: a failure is only a kind and a status.
//  - checkRepo: whether the repository is private, and the expiry of the token (the header
//    github-authentication-token-expiration) when it is there and can be read.
//  - listIssues, getIssue, commentOnIssue (the bug report from an error, src/error-report.ts): of an issue only its number,
//    whether it is open or closed, and, in the list, the fingerprint on the first line of its body. Nothing else that is
//    in an issue (a title, a body, a label, who wrote it) is read or kept: whatever is there was typed by somebody.
import { isAllowedGithubBase, type GithubConfig } from './config.ts';
import { AUTO_REPORT_LABEL, FINGERPRINT_LINE_RE } from './feedback-text.ts';

/** The API version this code was written against. Sent with every call; one constant so a test pins it. */
export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_USER_AGENT = 'shared-car-app-feedback';
export const GITHUB_TIMEOUT_MS = 10_000;

/**
 * Why a call to GitHub failed, in the words of what the person or the admin can do about it:
 *  denied       the token is refused (401, or 403 without a rate limit): expired, revoked or without the Issues permission
 *  busy         GitHub asks to slow down (429, or 403 with a rate limit): wait and try again
 *  repo         the repository is not found, gone or moved (404, 410, 3xx): for a private repository GitHub also says 404 when the token has no access
 *  rejected     GitHub refused this one issue (422 and other 4xx)
 *  unavailable  GitHub or the network did not give a usable answer (5xx, not JSON, no number, timeout, no connection)
 */
export type GithubFailureKind = 'denied' | 'busy' | 'repo' | 'rejected' | 'unavailable';

export class GithubFailure extends Error {
  readonly kind: GithubFailureKind;
  /** The HTTP status, or 0 when there was no answer (timeout, no connection, a refused address). */
  readonly status: number;
  /** Seconds GitHub asked to wait, when it said so and it is a sensible number. */
  readonly retryAfter: number | undefined;

  constructor(kind: GithubFailureKind, status: number, retryAfter?: number) {
    // The message is only the kind and the status: it can safely end up in a log line.
    super(`github ${kind} (${status})`);
    this.name = 'GithubFailure';
    this.kind = kind;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export interface IssueInput {
  title: string;
  body: string;
  labels: string[];
}

export type RepoStatus = 'ok' | 'token_rejected' | 'repo_not_found' | 'unreachable';

export interface RepoCheck {
  status: RepoStatus;
  /** Whether the repository is private; null when GitHub did not say. */
  private: boolean | null;
  /** When the token expires (ISO 8601, UTC), when GitHub told and it could be read; otherwise null. */
  tokenExpiresAt: string | null;
}

function headersFor(cfg: GithubConfig, withBody: boolean): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cfg.token}`,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': GITHUB_USER_AGENT,
    ...(withBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

/** The address of the repository on the API, or a refusal when the configured base is not an allowed one. */
function repoUrl(cfg: GithubConfig, suffix: string): string {
  if (!isAllowedGithubBase(cfg.apiBase)) throw new GithubFailure('unavailable', 0);
  return `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}${suffix}`;
}

/** Give the connection back: the body of an answer that is not used is never read. */
function discard(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

/** Seconds from a Retry-After header, only a whole number of at most an hour. */
function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (raw === null || !/^\d{1,5}$/.test(raw.trim())) return undefined;
  const seconds = Number(raw);
  return seconds >= 1 && seconds <= 3600 ? seconds : undefined;
}

/** A 403 that is a rate limit (a Retry-After, or no calls left) and not a refusal of the token. */
function isRateLimited(res: Response): boolean {
  return res.headers.get('retry-after') !== null || res.headers.get('x-ratelimit-remaining') === '0';
}

/** What a status that is not a success means. Never called with a 2xx. */
function failureOf(res: Response): GithubFailure {
  const { status } = res;
  const retryAfter = retryAfterOf(res);
  if (status === 401) return new GithubFailure('denied', status);
  if (status === 429 || (status === 403 && isRateLimited(res))) return new GithubFailure('busy', status, retryAfter);
  if (status === 403) return new GithubFailure('denied', status);
  if (status === 404 || status === 410 || (status >= 300 && status < 400)) return new GithubFailure('repo', status);
  if (status >= 400 && status < 500) return new GithubFailure('rejected', status);
  return new GithubFailure('unavailable', status);
}

/** One call on the repository. The address, the headers, the redirect rule and the timeout are decided here and nowhere else. */
async function call(fetchFn: typeof fetch, cfg: GithubConfig, method: 'GET' | 'POST', suffix: string, body?: unknown): Promise<Response> {
  const url = repoUrl(cfg, suffix);
  try {
    return await fetchFn(url, {
      method,
      headers: headersFor(cfg, body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch {
    // Timeout, no connection, a refused address: the cause is not interesting and could name the host.
    throw new GithubFailure('unavailable', 0);
  }
}

/** Throw what an answer that is not a success means, after giving the connection back. */
function ensureOk(res: Response): void {
  if (res.ok) return;
  discard(res);
  throw failureOf(res);
}

/** The body of an answer as JSON; one that is not JSON is an answer GitHub did not give properly. */
async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new GithubFailure('unavailable', res.status);
  }
}

/**
 * Create an issue in the configured repository. Resolves to the issue number, or throws a GithubFailure.
 * The title and body are used exactly as given: making them safe is src/feedback-text.ts's job.
 */
export async function createIssue(fetchFn: typeof fetch, cfg: GithubConfig, issue: IssueInput): Promise<{ number: number }> {
  const res = await call(fetchFn, cfg, 'POST', '/issues', { title: issue.title, body: issue.body, labels: issue.labels });
  ensureOk(res);
  const number = ((await readJson(res)) as { number?: unknown } | null)?.number;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) throw new GithubFailure('unavailable', res.status);
  return { number };
}

/** The number of an issue as it may go into an address: a positive safe integer, whatever the caller passes. */
function issuePath(number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new GithubFailure('rejected', 0);
  return `/issues/${number}`;
}

export interface ListedIssue {
  number: number;
  state: 'open' | 'closed';
  /** The 16 hex characters of the fingerprint on the first line of the body. */
  marker: string;
}

/**
 * The issues of a bug report that GitHub knows (label auto-report, open and closed, the newest 100), as number, state and
 * fingerprint. An item is only listed when its body STARTS with the fingerprint line the app writes (FINGERPRINT_LINE_RE),
 * so an issue that merely mentions one, or a pull request, is not taken for a report.
 */
export async function listIssues(fetchFn: typeof fetch, cfg: GithubConfig): Promise<ListedIssue[]> {
  const res = await call(fetchFn, cfg, 'GET', `/issues?state=all&labels=${encodeURIComponent(AUTO_REPORT_LABEL)}&per_page=100`);
  ensureOk(res);
  const data = await readJson(res);
  if (!Array.isArray(data)) throw new GithubFailure('unavailable', res.status);
  const listed: ListedIssue[] = [];
  for (const item of data as unknown[]) {
    if (item === null || typeof item !== 'object') continue;
    const { number, state, body, pull_request: pullRequest } = item as { number?: unknown; state?: unknown; body?: unknown; pull_request?: unknown };
    if (pullRequest !== undefined || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) continue;
    if ((state !== 'open' && state !== 'closed') || typeof body !== 'string') continue;
    const marker = FINGERPRINT_LINE_RE.exec(body.slice(0, 120))?.[1];
    if (marker !== undefined) listed.push({ number, state, marker });
  }
  return listed;
}

/** Is this issue open or closed? A 404 or 410 (a repo-kind failure) means it is gone. */
export async function getIssue(fetchFn: typeof fetch, cfg: GithubConfig, number: number): Promise<{ state: 'open' | 'closed' }> {
  const res = await call(fetchFn, cfg, 'GET', issuePath(number));
  ensureOk(res);
  const state = ((await readJson(res)) as { state?: unknown } | null)?.state;
  if (state !== 'open' && state !== 'closed') throw new GithubFailure('unavailable', res.status);
  return { state };
}

/** Add one comment to an issue. The text is used exactly as given (src/error-report-text.ts makes it safe). */
export async function commentOnIssue(fetchFn: typeof fetch, cfg: GithubConfig, number: number, body: string): Promise<void> {
  const res = await call(fetchFn, cfg, 'POST', `${issuePath(number)}/comments`, { body });
  ensureOk(res);
  discard(res);
}

/**
 * The expiry of the token as an ISO instant. GitHub writes it like "2026-12-31 23:59:59 UTC" (an ISO 8601 instant is
 * accepted as well); anything else is not a date this code is willing to show.
 */
export function parseTokenExpiry(raw: string | null): string | null {
  if (raw === null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?: ?UTC|Z| ?\+00:?00)$/.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (y < 2000 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  // A day that does not exist (31 February) would roll over into the next month: refuse it.
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString();
}

/**
 * One read-only GET on the repository: does the link work? It never creates or changes anything. A read cannot prove
 * that the token may write issues (that permission is only tried when somebody sends feedback); it shows that the
 * token is accepted, that the repository can be found with it, and when the token expires.
 */
export async function checkRepo(fetchFn: typeof fetch, cfg: GithubConfig): Promise<RepoCheck> {
  const unreachable: RepoCheck = { status: 'unreachable', private: null, tokenExpiresAt: null };
  let res: Response;
  try {
    res = await call(fetchFn, cfg, 'GET', '');
  } catch {
    return unreachable;
  }
  // GitHub names the expiry of a valid token on its answers, also on a 404 for a repository it may not see.
  const tokenExpiresAt = parseTokenExpiry(res.headers.get('github-authentication-token-expiration'));
  if (res.ok) {
    let isPrivate: boolean | null = null;
    try {
      const flag = ((await res.json()) as { private?: unknown } | null)?.private;
      if (typeof flag === 'boolean') isPrivate = flag;
    } catch {
      // an answer that is not JSON still means the call worked; only the public/private line is missing
    }
    return { status: 'ok', private: isPrivate, tokenExpiresAt };
  }
  discard(res);
  const failure = failureOf(res);
  const status: RepoStatus = failure.kind === 'denied' ? 'token_rejected' : failure.kind === 'repo' ? 'repo_not_found' : 'unreachable';
  return { status, private: null, tokenExpiresAt: status === 'unreachable' ? null : tokenExpiresAt };
}
