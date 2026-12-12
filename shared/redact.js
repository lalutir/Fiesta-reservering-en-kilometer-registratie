// What may be written down about a failure, written once for the server (log lines, the error ring, the bug report
// route) and the browser (/shared/redact.js, the same file: the trail of steps and the report sheet). Three groups,
// kept apart on purpose:
//
//  1. Redaction: take secrets and personal data out of a path or a text (redactPath, redactText, scrubMessage).
//  2. Normalising: make two messages of the same bug equal by removing what differs from run to run
//     (normaliseMessage). Only used for the fingerprint, never shown.
//  3. Frames: read a stack trace of Chrome, Firefox or Safari (or of the server) into the application frames, without
//     line numbers (parseFrames, isAppFileName, isFunctionName).
//
// The browser does all of this as a convenience, so the sheet shows what will be sent. The server does it again on
// whatever arrives (src/error-report-text.ts): a hostile client is the case that matters, so nothing here is trusted
// by being run in the browser. Pure functions, no I/O, nothing throws.

// -------------------------------------------------------------------------------------------------- 1. redaction

/**
 * A request path as it may stand in a log line or a report. Repeated slashes are collapsed (the router ignores empty
 * segments), the segment after calendar/ is the private feed secret, and any other long run of address-safe characters
 * (a token, a secret in an unexpected place) is replaced. This is what the access log of src/http.ts logPath() does.
 * @param {string} rawPath
 * @returns {string}
 */
export function redactPath(rawPath) {
  return rawPath
    .replace(/\/{2,}/g, '/')
    .replace(/(\/calendar\/)[^/]*/i, '$1[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}

/**
 * The first `max` code points of a text (a surrogate pair is never cut in half).
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function cutText(text, max) {
  return [...text].slice(0, Math.max(0, max)).join('');
}

/**
 * An address reduced to its path: no scheme, no host (and so no user name or password), no query, no fragment.
 * @param {string} url
 * @returns {string}
 */
function urlToPath(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(url);
  return m?.[1] ?? '[url]';
}

/**
 * A text with the secrets taken out: Authorization values, the tokens of this app (pat_) and of GitHub, e-mail
 * addresses, addresses reduced to their path (no host, no query), the private calendar feed secret and any other long
 * opaque run. Cut at `max` code points.
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function redactText(text, max = 300) {
  // Addresses first: their user name and password would otherwise be taken for an e-mail address and split the address in two.
  const clean = String(text ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]]*/gi, urlToPath)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]')
    // The tokens of this app are base64url, so "-" belongs to them: stopping at the first dash would leave the tail in the text.
    .replace(/\b(?:github_pat_|gh[pousr]_|pat_)[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]');
  return cutText(redactPath(clean), max);
}

/**
 * An error message made safe to publish: everything redactText() takes out, and every quoted span replaced by an
 * ellipsis in its quotes. A message such as JSON.parse's ("Unexpected token 'x', "<html>..." is not valid JSON") embeds
 * what was parsed, and that can be anything a person or a server sent; the words around it say what went wrong.
 * An apostrophe inside a word ("can't") is not a quote.
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function scrubMessage(text, max = 200) {
  const redacted = redactText(text, 2000)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/(?<![\p{L}\p{N}])(?:"[^"]{0,400}"|'[^']{0,400}'|`[^`]{0,400}`)(?![\p{L}\p{N}])/gu, (span) => `${span[0]}…${span[0]}`);
  return cutText(redacted.trim(), max).trimEnd();
}

// -------------------------------------------------------------------------------------------------- 2. normalising

/**
 * A message with what differs from run to run taken out, for the fingerprint of an error: quoted values, hex strings,
 * numbers, case and white space. "Cannot read properties of undefined (reading 'name')" and the same with another
 * property are one message.
 * @param {unknown} text
 * @returns {string}
 */
export function normaliseMessage(text) {
  return scrubMessage(text, 400)
    .toLowerCase()
    .replace(/(["'`])…\1/g, '#')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

// -------------------------------------------------------------------------------------------------- 3. frames

/**
 * A file name of the app as the browser sees it ("views/usage.js", "app.js"): a short relative path of plain characters
 * that ends in .js. The server accepts nothing else from a client, so a path cannot carry anything but a name.
 * @param {unknown} file
 * @returns {file is string}
 */
export function isAppFileName(file) {
  return typeof file === 'string' && file.length <= 60 && !file.includes('..') && /^(?:[a-z0-9_-]{1,30}\/){0,3}[A-Za-z0-9_.-]{1,40}\.m?js$/.test(file);
}

/**
 * The name of a server file as written in a report ("src/usage", "shared/time").
 * @param {unknown} file
 * @returns {file is string}
 */
export function isServerFileName(file) {
  return typeof file === 'string' && /^(?:src|shared)\/[A-Za-z0-9_-]{1,40}$/.test(file);
}

/**
 * A function name a stack trace may show ("render", "Object.render", "HTMLButtonElement.<anonymous>"): plain characters only.
 * @param {unknown} fn
 * @returns {fn is string}
 */
export function isFunctionName(fn) {
  return typeof fn === 'string' && /^[A-Za-z_$][\w$.<>]{0,59}$/.test(fn);
}

/**
 * @typedef {object} Frame
 * @property {'app' | 'extension' | 'other'} kind app: a file of this app (the browser: same origin; the server: src/ or
 *   shared/); extension: a browser extension (never the app's fault); other: anything else (not kept)
 * @property {string} file the normalised file for an app frame, '' otherwise
 * @property {string} fn the function name when it is a plain name, '' otherwise
 */

const EXTENSION_SCHEME = /^(?:chrome|moz|safari|safari-web|ms-browser)-extension:/i;

/**
 * The frames of a stack trace, newest first, without line and column numbers (a fix that moves a line must not change a
 * fingerprint). Chrome ("at fn (url:1:2)") and Firefox or Safari ("fn@url:1:2") are both read. With an `origin` this is a
 * browser stack: a file of that origin is an app frame, named by its path ("views/usage.js"). Without one it is the
 * server's: a file of src/ or shared/ (compiled in dist/ or not, .js or .ts) is an app frame named "src/usage"; node:
 * internals and node_modules are dropped.
 * @param {unknown} stack
 * @param {string} [origin]
 * @returns {Frame[]}
 */
export function parseFrames(stack, origin) {
  /** @type {Frame[]} */
  const frames = [];
  for (const raw of String(stack ?? '').split('\n').slice(0, 80)) {
    const line = raw.trim();
    let fn = '';
    let where;
    let m = /^at (?:async )?(?:new )?(.*?) \((.*)\)$/.exec(line);
    if (m) {
      fn = m[1] ?? '';
      where = m[2] ?? '';
    } else if ((m = /^at (?:async )?(\S.*)$/.exec(line))) {
      where = m[1] ?? '';
    } else if ((m = /^([^@]*)@(.+)$/.exec(line))) {
      fn = (m[1] ?? '').replace(/^(?:async\*|\*)/, '').replace(/\/<$/, '');
      where = m[2] ?? '';
    } else {
      continue;
    }
    const url = where.replace(/(?::\d+){1,2}$/, '');
    const name = isFunctionName(fn) ? fn : '';
    if (EXTENSION_SCHEME.test(url)) {
      frames.push({ kind: 'extension', file: '', fn: name });
    } else if (origin !== undefined) {
      const prefix = `${origin}/`;
      const path = url.startsWith(prefix) ? url.slice(prefix.length).replace(/[?#].*$/, '') : '';
      frames.push(isAppFileName(path) ? { kind: 'app', file: path, fn: name } : { kind: 'other', file: '', fn: name });
    } else if (/^node:|node_modules/.test(url)) {
      continue;
    } else {
      const own = /(?:^|[\\/])(?:dist[\\/])?(src|shared)[\\/]([A-Za-z0-9_-]+)\.(?:js|ts|mjs)$/.exec(url);
      frames.push(own ? { kind: 'app', file: `${own[1]}/${own[2]}`, fn: name } : { kind: 'other', file: '', fn: name });
    }
  }
  return frames;
}
