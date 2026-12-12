// The text of an in-app feedback issue: what a person typed, made safe, and the issue title and body built from it.
// Pure functions, no I/O, so every rule is a test (test/feedback-text.test.ts, with a strict fence reader that
// checks that nothing a person typed ends up outside a code fence).
//
// This module is English on purpose: the issue is written for the owner of the repository, in the language of the
// repository. The Dutch words the person sees are in public/strings.js, and the browser applies the same length and
// reference rules (public/views/feedback.js, tied to this file by test/feedback-view.test.ts).
//
// What "safe" means here. The person's words go into a public GitHub issue, so they must not be able to
//  - ping somebody (@name, @org/team) or cross-link another issue (#123, GH-123, owner/repo#123) from the title,
//  - break out of the code fence the description is written in, or fake a heading of their own,
//  - hide text with invisible or direction-changing characters (zero-width characters, bidi overrides, tag characters).
// The title is one line without any of those. The description keeps its line breaks, is written in a code fence that is
// longer than any run of backticks inside it, and is cut off at a length.

export const TITLE_MIN = 3;
export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 5000;
/** GitHub's own limit for the title of an issue. */
export const ISSUE_TITLE_MAX = 256;
/** What stands for a name that is empty once it has been made safe. */
export const ANONYMOUS_NAME = 'Anoniem';

export type FeedbackType = 'bug' | 'idea';
export const FEEDBACK_TYPES: readonly FeedbackType[] = ['bug', 'idea'];

/** The labels an issue gets: the kind of feedback, and via-app (which must exist in the repository, see docs/DEPLOYMENT.md). */
export const VIA_APP_LABEL = 'via-app';
export const LABELS: Record<FeedbackType, string[]> = { bug: ['bug', VIA_APP_LABEL], idea: ['enhancement', VIA_APP_LABEL] };
/** The extra label of an issue that the app made from an error without anybody typing it (src/error-report.ts); it must exist in the repository too. */
export const AUTO_REPORT_LABEL = 'auto-report';
/** The first line of the body of every report issue: 16 hex characters, written by the server only (src/error-report-text.ts). */
export const FINGERPRINT_LINE_RE = /^<!-- error-fingerprint: ([0-9a-f]{16}) -->(?:\r?\n|$)/;
export const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
const TYPE_NAME: Record<FeedbackType, string> = { bug: 'Bug', idea: 'Idea' };

/**
 * What is taken out of a text: control characters (\p{Cc}: NUL, escape, the C1 range), format characters (\p{Cf}: soft
 * hyphen, zero-width space, joiners, the bidi marks, embeddings, overrides and isolates U+202A to U+202E and U+2066 to
 * U+2069, the word joiner, the byte order mark, the tag characters), the line and paragraph separators (\p{Zl},
 * \p{Zp}), lone surrogates (\p{Cs}) and four letters that draw nothing (the Hangul fillers). Unicode property classes
 * rather than a list of ranges, so a character added to Unicode later is covered too.
 * One consequence, accepted: the zero-width joiner is a format character, so a joined emoji (a family, a profession)
 * falls apart into its parts and a flag of a region (tag characters) into its black flag. Safety first.
 */
export const REMOVED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;
export const LINE_BREAKS = /\r\n?|[\u{85}\u{2028}\u{2029}]/gu;

/** Length in Unicode code points, the way a person counts characters (an emoji is one, not two UTF-16 units). */
export function codePointLength(text: string): number {
  return [...text].length;
}

/** The first `max` code points of a text; a surrogate pair is never cut in half. */
export function cutCodePoints(text: string, max: number): string {
  return max <= 0 ? '' : [...text].slice(0, max).join('');
}

/** One line: all white space (also a line break or tab) is one space, nothing invisible, composed (NFC), trimmed. */
export function tidyLine(raw: string): string {
  return raw
    .replace(/[\t\n\v\f\r\u{85}\u{2028}\u{2029}\p{Zs}]+/gu, ' ')
    .replace(REMOVED, '')
    .replace(/ {2,}/g, ' ')
    .normalize('NFC')
    .trim();
}

export type TextResult = { ok: true; value: string } | { ok: false; code: 'required' | 'too_short' | 'too_long' };

/** The title a person typed: one clean line of 3 to 120 code points. (References are refused separately, see hasReference.) */
export function cleanTitle(raw: string): TextResult {
  const value = tidyLine(raw);
  const length = codePointLength(value);
  if (length === 0) return { ok: false, code: 'required' };
  if (length < TITLE_MIN) return { ok: false, code: 'too_short' };
  if (length > TITLE_MAX) return { ok: false, code: 'too_long' };
  return { ok: true, value };
}

/**
 * Would this title ping or cross-link on GitHub? "@name", "#123", "GH-123" (and so "owner/repo#123"). A title that
 * does is refused, so that the title stays exactly what the person typed; the name part has these characters removed.
 */
export function hasReference(title: string): boolean {
  return /@[\p{L}\p{N}]|#[0-9]|\bgh-[0-9]/iu.test(title);
}

/**
 * The description a person typed: line breaks kept (CRLF and the other line separators become one \n), tabs kept,
 * everything else invisible removed, composed (NFC), trimmed, 1 to 5000 code points.
 */
export function cleanDescription(raw: string): TextResult {
  const value = raw
    .replace(LINE_BREAKS, '\n')
    .replace(REMOVED, (ch) => (ch === '\n' || ch === '\t' ? ch : ''))
    .normalize('NFC')
    .trim();
  const length = codePointLength(value);
  if (length === 0) return { ok: false, code: 'required' };
  if (length > DESCRIPTION_MAX) return { ok: false, code: 'too_long' };
  return { ok: true, value };
}

/**
 * The display name as it may stand in a title: one clean line without "@" and "#" (so it cannot ping or link), and
 * without "GH-" in front of a number. A name that is nothing after that is "Anoniem".
 * The invisible characters go first: with one inside "GH-12" ("G", a zero-width space, "H-12") the replacement would not
 * see a reference, and taking the invisible character out afterwards would build it. The second tidyLine closes the
 * gaps that the removals leave.
 */
export function cleanName(raw: string): string {
  const name = tidyLine(tidyLine(raw).replace(/[@#]/g, '').replace(/\bgh-(?=[0-9])/gi, 'GH '));
  return name === '' ? ANONYMOUS_NAME : name;
}

/**
 * The title of the issue: "name - title", at most 256 code points. When it is too long the name is shortened, never
 * the title (the person's own words stay whole), by code point so a character is never cut in half. Both parts must
 * already be clean (cleanName, cleanTitle).
 */
export function issueTitle(name: string, title: string): string {
  const separator = ' - ';
  const room = ISSUE_TITLE_MAX - codePointLength(separator) - codePointLength(title);
  if (room < 1) return cutCodePoints(title, ISSUE_TITLE_MAX);
  const shown = codePointLength(name) > room ? cutCodePoints(name, room).trimEnd() : name;
  return `${shown === '' ? cutCodePoints(ANONYMOUS_NAME, room) : shown}${separator}${title}`;
}

/** The code fence for a text: backticks, one more than the longest run of backticks inside it, at least three. */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** A text inside its own code fence, on its own lines. Inside a code block GitHub shows text exactly as it is: no mention, link, image or HTML. */
export function fenced(text: string): string {
  const fence = fenceFor(text);
  return `${fence}\n${text}\n${fence}`;
}

/** The family of a browser and of an operating system from a User-Agent: fixed names only, no version, never the raw text. */
export function describeClient(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').slice(0, 512);
  const browser =
    /\bEdgA?\/|\bEdgiOS\//.test(ua) ? 'Edge'
    : /\bOPR\/|\bOpera\b/.test(ua) ? 'Opera'
    : /\bSamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /\bFirefox\/|\bFxiOS\//.test(ua) ? 'Firefox'
    : /\bChrome\/|\bCriOS\//.test(ua) ? 'Chrome'
    : /\bSafari\//.test(ua) ? 'Safari'
    : 'Unknown browser';
  const os =
    /\b(iPhone|iPad|iPod)\b/.test(ua) ? 'iOS'
    : /\bAndroid\b/.test(ua) ? 'Android'
    : /\bWindows\b/.test(ua) ? 'Windows'
    : /\bCrOS\b/.test(ua) ? 'ChromeOS'
    : /\bMac OS X\b|\bMacintosh\b/.test(ua) ? 'macOS'
    : /\bLinux\b|\bX11\b/.test(ua) ? 'Linux'
    : 'Unknown OS';
  return `${browser} on ${os}`;
}

export interface IssueBodyInput {
  type: FeedbackType;
  /** Already clean (cleanName). */
  name: string;
  /** Already clean (cleanDescription). */
  description: string;
  version: string;
  /** A label of a screen of the app, never typed by a person (see src/feedback.ts). */
  screen: string;
  /** describeClient(). */
  client: string;
  /** UTC, ISO 8601. */
  sentAt: string;
}

/**
 * The body of the issue. English headings; the description and the context block each in a fence of their own, so
 * everything a person typed (the description, and the display name in the context) is inside a fence. The context holds
 * no e-mail address, user name, IP address, session or raw User-Agent: only what is listed here.
 */
export function issueBody(input: IssueBodyInput): string {
  const context = [
    `Type: ${input.type}`,
    `Name: ${input.name}`,
    `App version: ${input.version}`,
    `Screen: ${input.screen}`,
    `Browser: ${input.client}`,
    `Sent (UTC): ${input.sentAt}`,
  ].join('\n');
  return ['## Type', '', TYPE_NAME[input.type], '', '## Description', '', fenced(input.description), '', '## Context', '', fenced(context), ''].join('\n');
}
