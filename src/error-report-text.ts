// The text of a bug report that the app makes from an error: what the browser sent, checked and made safe again, the
// fingerprint that tells two reports of one bug apart from two bugs, and the body of the issue and of a later comment.
// Pure functions, no I/O (the one exception to "no I/O" would be the clock, and that is passed in), so every rule is a
// test (test/error-report-text.test.ts, with the strict fence reader of test/issue-body-strict.ts).
//
// The server is the guarantee. The browser redacts and names things as a convenience, so that the sheet shows what will be
// sent, but nothing here trusts that: a hostile client can send anything, so parseReport() checks the shape and the
// counts, strips every control, invisible and direction-changing character, runs the redaction again, keeps only names
// from a fixed list or of a fixed shape, and the body writer puts everything that is not one of its own fixed lines in a
// code fence that is longer than any run of backticks inside it (the rule of src/feedback-text.ts). So whatever arrives
// cannot ping a person, cross-link an issue, render a link, an image or HTML, or break out of its section.
//
// Two lines of an issue are not inside a fence on purpose, and both are made only by the server: the fingerprint marker on
// the first line (16 hex characters, checked) and "Previously reported as #N (closed)" with N an integer from GitHub's
// own answer. The headings are fixed English; the title is "{name} - {Dutch generated title}" (error-report-titles.ts).
//
// What a report holds, and what it never does: the steps before the error (what kind of step, a label the browser chose
// from the app's own texts, how long ago, and for a request its method, path, status, request id and duration), the error
// (a name from a list, a message with its quotes and secrets taken out, up to 8 frames of the app's own files without
// line numbers), the context (app version, screen, browser and system family, size class, installed or tab, online, the
// cache name, the time) and an optional note of the person. It never holds a typed value, a password, an e-mail address,
// an IP address, a cookie, a header, a body, a query string, a token or a secret address.
import { createHash } from 'node:crypto';
import { cutText, isAppFileName, isFunctionName, normaliseMessage, redactPath, redactText, scrubMessage } from '../shared/redact.js';
import { ERROR_NAMES, generatedTitle, type TitleFacts } from './error-report-titles.ts';
import type { ServerError } from './error-ring.ts';
import { SCREENS } from './feedback.ts';
import { cleanName, codePointLength, fenced, FINGERPRINT_RE, hasReference, issueTitle, LINE_BREAKS, REMOVED, tidyLine } from './feedback-text.ts';
import { Fields, ValidationError, failIfAny } from './validate.ts';

/** The whole request body: more than this is refused before it is parsed (413). */
export const REPORT_MAX_BYTES = 16 * 1024;
export const MAX_STEPS = 30;
/** How far back a step may lie: the trail drops entries older than ten minutes. */
export const MAX_STEP_AGE_SECONDS = 600;
export const STEP_TEXT_MAX = 120;
export const NOTE_MAX = 1000;
export const MESSAGE_MAX = 200;
export const FRAMES_MAX = 8;
/** How many frames a client may send in all (it sends at most 8; the rest is room for a different count of frames of its own). */
const FRAMES_RAW_MAX = 20;
const PATH_MAX = 120;

export const REPORT_KINDS = ['error', 'rejection', 'shell', 'api', 'shape'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const STEP_KINDS = ['route', 'tap', 'key', 'submit', 'field', 'sheet', 'sheet-close', 'api', 'online', 'offline', 'visible', 'update', 'csp'] as const;
export type StepKind = (typeof STEP_KINDS)[number];
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const;
const VIEWPORTS = ['phone', 'tablet', 'desktop'] as const;

export interface ApiCall {
  method: string;
  /** The path as the browser used it, ids kept, no query, redacted. */
  path: string;
  status: number;
  /** The X-Request-Id of the answer: 12 hex characters, or '' for a step that has none. */
  requestId: string;
  ms: number;
}

export interface ReportStep {
  /** Seconds before the error. */
  t: number;
  kind: StepKind;
  text: string;
  api: ApiCall | null;
}

export interface ReportFrame {
  file: string;
  fn: string;
}

export interface ParsedReport {
  kind: ReportKind;
  /** A known screen name, or "unknown". */
  screen: string;
  /** The error itself (kinds error, rejection, shell), else null. */
  error: { name: string; message: string; frames: ReportFrame[] } | null;
  /** The request that failed (kinds api and shape), else null. */
  api: ApiCall | null;
  /** The route pattern the server found for that request ("/api/usage/:id"), else undefined. */
  template: string | undefined;
  /** Oldest first. */
  steps: ReportStep[];
  context: { viewport: (typeof VIEWPORTS)[number] | 'unknown'; standalone: boolean; online: boolean; cache: string };
  seen: number;
  note: string;
}

export interface ParseOptions {
  /** The route pattern a request to this method and path would reach ("/api/usage/:id"), or undefined for no such route. */
  template(method: string, path: string): string | undefined;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string };
const bad = (code = 'invalid_value'): { ok: false; code: string } => ({ ok: false, code });
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** One line of text from the browser: nothing invisible, nothing secret, cut. The invisible characters go FIRST: a zero-width space inside "pat_" must not hide the token from the redaction. */
function plainLine(raw: string, max: number): string {
  return cutText(redactText(tidyLine(raw), max * 2), max).trim();
}

function parseApiCall(raw: unknown, opts: { requireId: boolean }): Parsed<ApiCall> {
  if (!isObject(raw)) return bad();
  const { method, path, status, requestId, ms } = raw;
  if (typeof method !== 'string' || !(METHODS as readonly string[]).includes(method)) return bad();
  if (typeof path !== 'string' || path.length > PATH_MAX || !/^\/api\/[A-Za-z0-9/_.-]*$/.test(path)) return bad();
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return bad();
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > 3_600_000) return bad();
  let id = '';
  if (requestId !== undefined && requestId !== null && requestId !== '') {
    if (typeof requestId !== 'string' || !/^[0-9a-f]{12}$/.test(requestId)) return bad();
    id = requestId;
  } else if (opts.requireId) {
    return bad('required');
  }
  return { ok: true, value: { method, path: redactPath(path), status, requestId: id, ms } };
}

function parseSteps(raw: unknown): Parsed<ReportStep[]> {
  if (!Array.isArray(raw)) return bad();
  if (raw.length > MAX_STEPS) return bad('too_many');
  const steps: ReportStep[] = [];
  for (const item of raw as unknown[]) {
    if (!isObject(item)) return bad();
    const { t, kind, text } = item;
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 0 || t > MAX_STEP_AGE_SECONDS) return bad();
    if (typeof kind !== 'string' || !(STEP_KINDS as readonly string[]).includes(kind)) return bad();
    if (text !== undefined && (typeof text !== 'string' || text.length > 1000)) return bad();
    let api: ApiCall | null = null;
    if (kind === 'api') {
      const call = parseApiCall(item['api'], { requireId: false });
      if (!call.ok) return bad();
      api = call.value;
    }
    // A route step is a screen name and at most the two query keys of the trail: nothing else is accepted in it.
    const line = typeof text === 'string' ? plainLine(text, STEP_TEXT_MAX) : '';
    const shown = kind === 'route' && !/^[a-z]{1,20}(?: view=[a-z0-9]{1,12})?(?: date=\d{4}-\d{2}-\d{2})?$/.test(line) ? '?' : line;
    steps.push({ t, kind: kind as StepKind, text: shown, api });
  }
  // Oldest first, whatever order they were sent in.
  return { ok: true, value: steps.sort((a, b) => b.t - a.t) };
}

function parseError(raw: unknown): Parsed<NonNullable<ParsedReport['error']>> {
  if (!isObject(raw)) return bad();
  const { name, message, frames } = raw;
  if (typeof name !== 'string' || name.length > 80) return bad();
  if (typeof message !== 'string' || message.length > 2000) return bad();
  if (!Array.isArray(frames)) return bad();
  if (frames.length > FRAMES_RAW_MAX) return bad('too_many');
  const kept: ReportFrame[] = [];
  for (const frame of frames as unknown[]) {
    if (!isObject(frame) || typeof frame['file'] !== 'string' || typeof frame['fn'] !== 'string') return bad();
    // A frame that is not a plain name of a file of the app is not an application frame: it is left out, not trusted.
    if (!isAppFileName(frame['file']) || kept.length >= FRAMES_MAX) continue;
    kept.push({ file: frame['file'], fn: isFunctionName(frame['fn']) ? frame['fn'] : '' });
  }
  const errorName = (ERROR_NAMES as readonly string[]).includes(name) ? name : 'Error';
  return { ok: true, value: { name: errorName, message: scrubMessage(tidyLine(message), MESSAGE_MAX), frames: kept } };
}

function parseContext(raw: unknown): Parsed<ParsedReport['context']> {
  if (!isObject(raw)) return bad();
  const { viewport, standalone, online, cache } = raw;
  if (typeof standalone !== 'boolean' || typeof online !== 'boolean') return bad();
  return {
    ok: true,
    value: {
      viewport: (VIEWPORTS as readonly unknown[]).includes(viewport) ? (viewport as (typeof VIEWPORTS)[number]) : 'unknown',
      standalone,
      online,
      cache: typeof cache === 'string' && /^car-static-v\d{1,4}$/.test(cache) ? cache : '',
    },
  };
}

/** The note a person added: line breaks kept, invisible characters out, secrets out, 0 to 1000 code points. */
function parseNote(raw: unknown): Parsed<string> {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return bad('must_be_string');
  if (raw.length > NOTE_MAX * 4) return bad('too_long');
  const value = redactText(
    raw
      .replace(LINE_BREAKS, '\n')
      .replace(REMOVED, (ch) => (ch === '\n' || ch === '\t' ? ch : ''))
      .normalize('NFC')
      .trim(),
    NOTE_MAX * 2,
  );
  return codePointLength(value) > NOTE_MAX ? bad('too_long') : { ok: true, value };
}

/**
 * The report a browser sent, checked: the shape and counts of every field, the characters, the redaction. A problem is a
 * ValidationError with one code per top-level field (kind, error, api, steps, context, seen, note). A screen name the
 * server does not know is "unknown", never an error: an old copy of the app on a phone may send one.
 */
export function parseReport(input: Record<string, unknown>, opts: ParseOptions): ParsedReport {
  const errors: Record<string, string> = {};
  const f = new Fields(input);
  const kind = f.oneOf('kind', REPORT_KINDS);
  Object.assign(errors, f.errors);

  const wantsError = kind === 'error' || kind === 'rejection' || kind === 'shell';
  const wantsApi = kind === 'api' || kind === 'shape';
  let error: ParsedReport['error'] = null;
  let api: ApiCall | null = null;
  let template: string | undefined;
  if (kind !== undefined) {
    if (wantsError) {
      if (input['error'] === undefined) errors['error'] = 'required';
      else {
        const parsed = parseError(input['error']);
        if (parsed.ok) error = parsed.value;
        else errors['error'] = parsed.code;
      }
    }
    if (wantsApi) {
      if (input['api'] === undefined) errors['api'] = 'required';
      else {
        const parsed = parseApiCall(input['api'], { requireId: true });
        if (!parsed.ok) errors['api'] = parsed.code;
        else if (kind === 'api' ? ![500, 501, 507].includes(parsed.value.status) : parsed.value.status < 200 || parsed.value.status > 299 || parsed.value.status === 204) errors['api'] = 'invalid_value';
        else if ((template = opts.template(parsed.value.method, (input['api'] as { path: string }).path)) === undefined) errors['api'] = 'invalid_value';
        else api = parsed.value;
      }
    }
  }

  let steps: ReportStep[] = [];
  const parsedSteps = parseSteps(input['steps'] ?? []);
  if (parsedSteps.ok) steps = parsedSteps.value;
  else errors['steps'] = parsedSteps.code;

  let context: ParsedReport['context'] = { viewport: 'unknown', standalone: false, online: true, cache: '' };
  const parsedContext = parseContext(input['context']);
  if (parsedContext.ok) context = parsedContext.value;
  else errors['context'] = input['context'] === undefined ? 'required' : parsedContext.code;

  let seen = 1;
  if (input['seen'] !== undefined) {
    const raw = input['seen'];
    if (typeof raw !== 'number' || !Number.isInteger(raw)) errors['seen'] = 'must_be_integer';
    else if (raw < 1 || raw > 99) errors['seen'] = raw < 1 ? 'too_small' : 'too_large';
    else seen = raw;
  }

  let note = '';
  const parsedNote = parseNote(input['note']);
  if (parsedNote.ok) note = parsedNote.value;
  else errors['note'] = parsedNote.code;

  failIfAny(errors);
  if (kind === undefined) throw new ValidationError({ kind: 'required' });
  const screen = typeof input['screen'] === 'string' && SCREENS.includes(input['screen']) ? input['screen'] : 'unknown';
  return { kind, screen, error, api, template, steps, context, seen, note };
}

// ----------------------------------------------------------------------------------------------------- fingerprint

/** A function name without its object prefix ("Object.render" and "render" are one function; the browsers differ in this). */
const bareName = (fn: string): string => fn.slice(fn.lastIndexOf('.') + 1);

/** The first frame of the app as "file:function", or ''. */
export function firstFrame(frames: readonly ReportFrame[]): string {
  const first = frames[0];
  return first === undefined ? '' : `${first.file}:${bareName(first.fn)}`;
}

export interface FingerprintParts {
  kind: ReportKind;
  errorName: string;
  message: string;
  /** "file:function" of the first frame of the app, or "". */
  frame: string;
  /** The route pattern for a request, the screen name for an error in the browser. */
  route: string;
  status: number;
}

/**
 * A short hash of what makes a bug THE bug: the kind of report, the error class, the message with its quoted values, numbers
 * and hex strings taken out, the first application frame without its line number, the route and the status. The same bug
 * with other ids or another release gives the same fingerprint; another kind, route, status or place in the code does not.
 */
export function fingerprintOf(p: FingerprintParts): string {
  const text = [p.kind, p.errorName, normaliseMessage(p.message), p.frame, p.route, String(p.status)].join('|');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * What goes into the fingerprint for this report. For a failed request it is the server's own record of that request when
 * there is one (the same person's, found by the request id): the error class, the message and the frame in the server's code.
 * Without a record it is the route and the status only.
 */
export function fingerprintFor(report: ParsedReport, server: ServerError | undefined): string {
  if (report.api !== null) {
    return fingerprintOf({
      kind: report.kind,
      errorName: server?.name ?? '',
      message: server?.message ?? '',
      frame: server === undefined ? '' : firstFrame(server.frames),
      route: `${report.api.method} ${report.template ?? ''}`,
      status: report.api.status,
    });
  }
  const error = report.error as NonNullable<ParsedReport['error']>;
  return fingerprintOf({ kind: report.kind, errorName: error.name, message: error.message, frame: firstFrame(error.frames), route: report.screen, status: 0 });
}

// ----------------------------------------------------------------------------------------------------------- title

/** The facts the generated title is made from (error-report-titles.ts): nothing a person typed. */
export function titleFacts(report: ParsedReport): TitleFacts {
  return {
    kind: report.kind,
    screen: report.screen,
    errorName: report.error?.name ?? 'Error',
    file: report.error?.frames[0]?.file ?? null,
    api: report.api !== null && report.template !== undefined ? { method: report.api.method, template: report.template, status: report.api.status } : null,
  };
}

/**
 * "{display name} - {generated title}", at most 256 code points, the name shortened first (src/feedback-text.ts).
 * Everything in the generated title is fixed or worked out by the server except one thing a client chooses: the file name
 * of the first frame (isAppFileName accepts "GH-12.js", and GitHub links "GH-12" in a title to issue 12). So the title
 * is checked as a whole, and a title that reads as a reference is made again without the file.
 */
export function reportTitle(displayName: string, facts: TitleFacts): string {
  let generated = generatedTitle(facts);
  if (hasReference(generated)) generated = generatedTitle({ ...facts, file: null });
  return issueTitle(cleanName(displayName), generated);
}

// ------------------------------------------------------------------------------------------------------------ body

/** What the headline of each kind says: fixed English, no variable part. */
const HAPPENED: Record<ReportKind, string> = {
  error: 'An uncaught error was reported from the app.',
  rejection: 'An unhandled promise rejection was reported from the app.',
  shell: 'An error was caught while the app was drawing a screen.',
  api: 'The server answered a request with an error.',
  shape: 'The server answered a request with something the app did not expect.',
};

/** "-42 s" for a step that happened 42 seconds before the error. */
const ago = (t: number): string => `-${t} s`;

function stepLine(step: ReportStep, index: number): string {
  const head = `${index + 1}. [${ago(step.t)}] ${step.kind}`;
  if (step.api !== null) {
    const { method, path, status, requestId, ms } = step.api;
    return `${head}: ${method} ${path} -> ${status} (${ms} ms${requestId === '' ? '' : `, request ${requestId}`})`;
  }
  return step.text === '' ? head : `${head}: ${step.text}`;
}

/** The numbered steps, one per line, oldest first. */
export function stepsText(steps: readonly ReportStep[]): string {
  return steps.map(stepLine).join('\n');
}

function serverLines(server: ServerError): string[] {
  const lines = [
    '',
    'Server record of the same request:',
    `  Route: ${server.method} ${server.route ?? '(before routing)'}`,
    `  Error: ${server.name}${server.code === '' ? '' : ` (${server.code})`}${server.message === '' ? '' : `: ${server.message}`}`,
  ];
  for (const frame of server.frames) lines.push(`  at ${frame.fn === '' ? '(anonymous)' : frame.fn} (${frame.file})`);
  return lines;
}

function technicalDetails(report: ParsedReport, server: ServerError | undefined): string {
  const lines = [`Kind: ${report.kind}`];
  if (report.error !== null) {
    lines.push(`Error: ${report.error.name}${report.error.message === '' ? '' : `: ${report.error.message}`}`);
    if (report.error.frames.length === 0) lines.push('Frames: none of the app');
    for (const frame of report.error.frames) lines.push(`  at ${frame.fn === '' ? '(anonymous)' : frame.fn} (${frame.file})`);
  }
  if (report.api !== null) {
    lines.push(`Request: ${report.api.method} ${report.template ?? report.api.path}`, `Status: ${report.api.status}`, `Request id: ${report.api.requestId}`, `Duration: ${report.api.ms} ms`);
  }
  if (server !== undefined) lines.push(...serverLines(server));
  return lines.join('\n');
}

export interface ReportBodyInput {
  report: ParsedReport;
  /** 16 hex characters, made by fingerprintFor(). */
  fingerprint: string;
  /** Already clean (cleanName). */
  name: string;
  version: string;
  /** describeClient(). */
  client: string;
  /** UTC, ISO 8601. */
  sentAt: string;
  /** The server's own record of that request, for the same person only. */
  server: ServerError | undefined;
  /** The number of the closed issue this one follows, or null. */
  previous: number | null;
}

/** The marker line: the only machine-readable part of an issue, made from checked hex. */
export function markerLine(fingerprint: string): string {
  if (!FINGERPRINT_RE.test(fingerprint)) throw new Error('A fingerprint is 16 hex characters');
  return `<!-- error-fingerprint: ${fingerprint} -->`;
}

/**
 * The body of a new issue. The marker is the first line. Then fixed English headings; under each one either a fixed line
 * or a code fence, so that every word that came from the browser (the steps, the message, the names, the note) is inside a
 * fence of its own that is longer than any backtick run in it.
 */
export function reportBody(input: ReportBodyInput): string {
  const { report } = input;
  const context = [
    `Reporter: ${input.name}`,
    `App version: ${input.version}`,
    `Screen: ${report.screen}`,
    `Browser: ${input.client}`,
    `Viewport: ${report.context.viewport}`,
    `Display: ${report.context.standalone ? 'installed app' : 'browser tab'}`,
    `Online: ${report.context.online ? 'yes' : 'no'}`,
    `Service worker cache: ${report.context.cache === '' ? 'unknown' : report.context.cache}`,
    `Sent (UTC): ${input.sentAt}`,
    `Times seen: ${report.seen}`,
  ].join('\n');
  const lines = [markerLine(input.fingerprint)];
  if (input.previous !== null && Number.isSafeInteger(input.previous) && input.previous >= 1) lines.push(`Previously reported as #${input.previous} (closed)`);
  lines.push(
    '',
    '## What happened',
    '',
    HAPPENED[report.kind],
    '',
    '## Steps before the error',
    '',
    report.steps.length === 0 ? 'No steps were recorded.' : fenced(stepsText(report.steps)),
    '',
    '## Technical details',
    '',
    fenced(technicalDetails(report, input.server)),
    '',
    '## Context',
    '',
    fenced(context),
    '',
    '## Reporter note',
    '',
    report.note === '' ? 'No note.' : fenced(report.note),
    '',
  );
  return lines.join('\n');
}

export interface CommentInput {
  report: ParsedReport;
  name: string;
  version: string;
  sentAt: string;
}

/** The ONE comment that a second report of a known bug adds: who, when, which version, the new steps and the note. */
export function commentBody(input: CommentInput): string {
  const { report } = input;
  const who = [`Reporter: ${input.name}`, `Sent (UTC): ${input.sentAt}`, `App version: ${input.version}`, `Screen: ${report.screen}`, `Times seen: ${report.seen}`].join('\n');
  return [
    '## Seen again',
    '',
    fenced(who),
    '',
    '## Steps before the error',
    '',
    report.steps.length === 0 ? 'No steps were recorded.' : fenced(stepsText(report.steps)),
    '',
    '## Reporter note',
    '',
    report.note === '' ? 'No note.' : fenced(report.note),
    '',
  ].join('\n');
}
