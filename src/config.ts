import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidTimeZone } from '../shared/time.js';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** How many calendar months of frozen monthly totals are kept (the current month and the ones before it). */
export const DEFAULT_STATS_RETENTION_MONTHS = 24;

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/**
 * Optional Tikkie payment-request adapter. Off unless all three variables are
 * set. UNVERIFIED: written against a stub only (see src/payments.ts).
 */
export interface TikkieConfig {
  url: string;
  apiKey: string;
  accessToken: string;
}

/**
 * The link to GitHub for the in-app feedback form (src/github.ts, src/feedback.ts). Off unless GITHUB_TOKEN and
 * GITHUB_REPO are both set. The token is a NON-ENUMERABLE property: JSON.stringify, a spread, Object.keys and
 * util.inspect of the config (or of this object) never show it, so a log line or an error that carries the config
 * cannot leak it. Only github.ts reads it, to put it in the Authorization header. Build one with makeGithubConfig().
 */
export interface GithubConfig {
  readonly owner: string;
  readonly repo: string;
  /** Origin of the GitHub API: https://api.github.com in production, a loopback http address in the tests. No trailing slash. */
  readonly apiBase: string;
  /** The fine-grained personal access token. Never enumerable, never logged, never sent anywhere but api.github.com. */
  readonly token: string;
}

export interface Config {
  port: number;
  bindHost: string;
  dataDir: string;
  /** Household time zone (IANA name). All timestamps are stored in UTC. */
  tz: string;
  trustProxy: boolean;
  cookieSecure: boolean;
  adminUsername: string | undefined;
  adminPassword: string | undefined;
  backupKeepDays: number;
  scrypt: ScryptParams;
  /** Size of the visibility and retention window in calendar months. */
  windowMonths: number;
  /**
   * How many months of monthly statistics totals are kept, the current month included (STATS_RETENTION_MONTHS).
   * Only these numbers live that long: every other record keeps the window above.
   */
  statsRetentionMonths: number;
  publicDir: string;
  sharedDir: string;
  /** Web Push kill switch (PUSH_ENABLED, default on). Push also needs a subject, see pushSubject. */
  pushEnabled: boolean;
  /**
   * The VAPID "sub" claim sent to the push services: PUSH_CONTACT when set, else
   * https://<DOMAIN>. Undefined (push off) when push is disabled or neither gives one.
   */
  pushSubject: string | undefined;
  tikkie: TikkieConfig | undefined;
  /** In-app feedback that becomes a GitHub issue; undefined (feature off) when GITHUB_TOKEN and GITHUB_REPO are not set. */
  github: GithubConfig | undefined;
  /**
   * The kill switch of the bug report from an error (ERROR_REPORTS, default on). It is the raw setting: the report is only
   * possible with a link to GitHub as well, and errorReportsOn() is the one place that combines the two.
   */
  errorReports: boolean;
}

/** Can a person be offered a bug report of an error? The switch is on AND there is a link with GitHub to send it to. */
export function errorReportsOn(config: Pick<Config, 'errorReports' | 'github'>): boolean {
  return config.errorReports && config.github !== undefined;
}

/**
 * Directory that holds package.json. Found by walking up from this file so it
 * works from src/ (dev, tests), dist/src/ (built) and the container image.
 */
export function findProjectRoot(fromUrl: string = import.meta.url): string {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Project root (package.json) not found');
    dir = parent;
  }
}

type Env = Record<string, string | undefined>;

function intEnv(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function boolEnv(env: Env, name: string, def: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`${name} must be true or false`);
}

function strEnv(env: Env, name: string): string | undefined {
  const raw = env[name];
  return raw === undefined || raw === '' ? undefined : raw;
}

const HOST_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/** PUSH_CONTACT (https: or mailto:) wins; otherwise https://<DOMAIN> when DOMAIN is a bare host name. */
function pushSubject(env: Env, enabled: boolean): string | undefined {
  const contact = strEnv(env, 'PUSH_CONTACT')?.trim();
  if (contact !== undefined && !/^(https:\/\/[^\s/]+\S*|mailto:[^\s@]+@[^\s@]+)$/.test(contact)) {
    throw new Error('PUSH_CONTACT must be an https:// URL or a mailto: address');
  }
  if (!enabled) return undefined;
  if (contact !== undefined) return contact;
  const domain = strEnv(env, 'DOMAIN')?.trim();
  return domain !== undefined && HOST_NAME_RE.test(domain) ? `https://${domain.toLowerCase()}` : undefined;
}

/** All three TIKKIE_* variables or none: half a configuration is a mistake worth failing on. */
function tikkieConfig(env: Env): TikkieConfig | undefined {
  const url = strEnv(env, 'TIKKIE_PAYMENT_REQUEST_URL');
  const apiKey = strEnv(env, 'TIKKIE_API_KEY');
  const accessToken = strEnv(env, 'TIKKIE_ACCESS_TOKEN');
  if (url === undefined && apiKey === undefined && accessToken === undefined) return undefined;
  const missing = [
    ['TIKKIE_PAYMENT_REQUEST_URL', url],
    ['TIKKIE_API_KEY', apiKey],
    ['TIKKIE_ACCESS_TOKEN', accessToken],
  ].filter(([, value]) => value === undefined).map(([name]) => name);
  if (missing.length > 0) throw new Error(`Tikkie needs TIKKIE_PAYMENT_REQUEST_URL, TIKKIE_API_KEY and TIKKIE_ACCESS_TOKEN together; missing: ${missing.join(', ')}`);
  if (!/^https:\/\/[^\s/]+/.test(url as string)) throw new Error('TIKKIE_PAYMENT_REQUEST_URL must start with https://');
  return { url: url as string, apiKey: apiKey as string, accessToken: accessToken as string };
}

/** The one address of the GitHub API the app talks to. */
export const GITHUB_API_ORIGIN = 'https://api.github.com';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Whether `base` is an address the app may send its GitHub token to: https://api.github.com, or plain http on a
 * loopback address (the tests, the smoke test and the browser suite run a stand-in there). Nothing else: no other
 * host, no credentials, no path, no query.
 */
export function isAllowedGithubBase(base: string): boolean {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) return false;
  if (url.protocol === 'https:') return url.origin === GITHUB_API_ORIGIN;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/** A GithubConfig whose token cannot be enumerated or serialised (see GithubConfig). */
export function makeGithubConfig(input: { owner: string; repo: string; token: string; apiBase?: string }): GithubConfig {
  const config = { owner: input.owner, repo: input.repo, apiBase: (input.apiBase ?? GITHUB_API_ORIGIN).replace(/\/+$/, '') };
  Object.defineProperty(config, 'token', { value: input.token, enumerable: false, writable: false, configurable: false });
  return config as GithubConfig;
}

const GITHUB_REPO_RE = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;
const GITHUB_TOKEN_RE = /^[!-~]{8,255}$/;

/**
 * GITHUB_TOKEN and GITHUB_REPO (owner/name) both or neither: half a configuration is a mistake worth failing on at
 * start-up. No message here ever contains a value of these variables. GITHUB_API_BASE_URL is a test-only override
 * (a loopback stand-in for GitHub); it is validated whenever it is set and is not advertised in .env.example.
 */
function githubConfig(env: Env): GithubConfig | undefined {
  const token = strEnv(env, 'GITHUB_TOKEN')?.trim();
  const repo = strEnv(env, 'GITHUB_REPO')?.trim();
  const base = strEnv(env, 'GITHUB_API_BASE_URL')?.trim();
  if (base !== undefined && !isAllowedGithubBase(base)) {
    throw new Error('GITHUB_API_BASE_URL must be https://api.github.com or an http address on this machine (127.0.0.1, localhost or [::1])');
  }
  if (!token && !repo) return undefined;
  if (!token || !repo) {
    throw new Error(`GitHub feedback needs GITHUB_TOKEN and GITHUB_REPO together; missing: ${token ? 'GITHUB_REPO' : 'GITHUB_TOKEN'}`);
  }
  const match = GITHUB_REPO_RE.exec(repo);
  if (!match || match[2] === '.' || match[2] === '..') throw new Error('GITHUB_REPO must be written as owner/name');
  if (!GITHUB_TOKEN_RE.test(token)) throw new Error('GITHUB_TOKEN must be 8 to 255 printable characters without spaces');
  return makeGithubConfig({ owner: match[1] as string, repo: match[2] as string, token, ...(base !== undefined ? { apiBase: base } : {}) });
}

/** Parse and validate the environment. Fails fast on bad values. */
export function loadConfig(env: Env, overrides: Partial<Config> = {}): Config {
  const root = findProjectRoot();
  const tz = strEnv(env, 'HOUSEHOLD_TZ') ?? 'Europe/Amsterdam';
  if (!isValidTimeZone(tz)) throw new Error(`HOUSEHOLD_TZ is not a valid IANA time zone: ${tz}`);
  const N = intEnv(env, 'SCRYPT_N', 2 ** 15, 2 ** 10, 2 ** 16);
  if ((N & (N - 1)) !== 0) throw new Error('SCRYPT_N must be a power of two');
  const pushEnabled = boolEnv(env, 'PUSH_ENABLED', true);
  const config: Config = {
    port: intEnv(env, 'PORT', 3000, 1, 65535),
    bindHost: strEnv(env, 'BIND_HOST') ?? '127.0.0.1',
    dataDir: path.resolve(strEnv(env, 'DATA_DIR') ?? path.join(root, 'data')),
    tz,
    trustProxy: boolEnv(env, 'TRUST_PROXY', false),
    cookieSecure: boolEnv(env, 'COOKIE_SECURE', true),
    adminUsername: strEnv(env, 'ADMIN_USERNAME'),
    adminPassword: strEnv(env, 'ADMIN_PASSWORD'),
    backupKeepDays: intEnv(env, 'BACKUP_KEEP_DAYS', 14, 1, 365),
    scrypt: { N, r: intEnv(env, 'SCRYPT_R', 8, 1, 16), p: intEnv(env, 'SCRYPT_P', 3, 1, 16) },
    windowMonths: 6,
    statsRetentionMonths: intEnv(env, 'STATS_RETENTION_MONTHS', DEFAULT_STATS_RETENTION_MONTHS, 6, 120),
    publicDir: path.resolve(strEnv(env, 'PUBLIC_DIR') ?? path.join(root, 'public')),
    sharedDir: path.resolve(strEnv(env, 'SHARED_DIR') ?? path.join(root, 'shared')),
    pushEnabled,
    pushSubject: pushSubject(env, pushEnabled),
    tikkie: tikkieConfig(env),
    github: githubConfig(env),
    errorReports: boolEnv(env, 'ERROR_REPORTS', true),
  };
  return { ...config, ...overrides };
}
