// shared/redact.js: what may be written down about a failure. The same file runs in the browser (the trail and the sheet)
// and on the server (the log, the error ring, the report route), so a rule changed here changes both.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logPath } from '../src/http.ts';
import {
  cutText,
  isAppFileName,
  isFunctionName,
  isServerFileName,
  normaliseMessage,
  parseFrames,
  redactPath,
  redactText,
  scrubMessage,
} from '../shared/redact.js';

const SECRET = 'A'.repeat(43);
// Built from pieces, so that the scan for tokens in test/deploy.test.ts does not take these made-up ones for real.
const GHP = `ghp_${'abcdefghij'.repeat(4)}`;
const FINE_GRAINED = `github_pat_${'11ABCDEFG0'}${'abcdefghijkl_mnopqrstuvwxyz'}`;


// ----------------------------------------------------------------------------------------------------- redactPath

test('redactPath keeps an ordinary path and replaces the feed secret and any long opaque run, however the slashes are written', () => {
  assert.equal(redactPath('/api/usage/12'), '/api/usage/12');
  assert.equal(redactPath(`/api/calendar/${SECRET}.ics`), '/api/calendar/[redacted]');
  assert.equal(redactPath(`/api//calendar///${SECRET}.ics`), '/api/calendar/[redacted]');
  assert.equal(redactPath('/api/calendar/short.ics'), '/api/calendar/[redacted]', 'whatever stands after calendar/, short or not');
  assert.equal(redactPath(`/somewhere/${SECRET}`), '/somewhere/[redacted]');
});

test('logPath is redactPath cut at 200 characters: the access log and the report use one rule', () => {
  for (const path of ['/api/usage/12', `/api/calendar/${SECRET}.ics`, `/x/${SECRET}/y`, '/api//a///b']) assert.equal(logPath(path), redactPath(path).slice(0, 200));
  assert.equal(logPath(`/${'a/'.repeat(300)}`).length, 200);
});

// ----------------------------------------------------------------------------------------------------- redactText

test('redactText takes out Authorization values, the tokens of this app and of GitHub, e-mail addresses and long opaque runs', () => {
  const text = [
    'Authorization: Bearer abcdef123456.token-value',
    `token pat_${SECRET}`,
    FINE_GRAINED,
    GHP,
    'mail anna@example.org please',
    `feed /api/calendar/${SECRET}.ics`,
  ].join('\n');
  const out = redactText(text, 2000);
  for (const secret of ['abcdef123456', SECRET, FINE_GRAINED, GHP, 'anna@example.org']) assert.ok(!out.includes(secret), `${secret} is still there`);
  assert.match(out, /Bearer \[redacted\]/);
  assert.match(out, /\[email\]/);
});

test('redactText takes out Basic credentials as well as Bearer ones, which are short enough to escape the rule for long runs', () => {
  const out = redactText('Authorization: Basic dXNlcjpwYXNzd29yZA== and basic YW5uYTpnZWhlaW0=', 2000);
  assert.ok(!out.includes('dXNlcjpwYXNzd29yZA'), out);
  assert.ok(!out.includes('YW5uYTpnZWhlaW0'), out);
  assert.match(out, /Basic \[redacted\]/);
});

test('redactText takes out a token by its prefix, also when it is too short for the rule for long opaque runs', () => {
  // Built from pieces, like the others (test/deploy.test.ts scans for tokens). 12 characters after the prefix: shorter than 32.
  const own = `${'pat'}_${'Ab12Cd34Ef56'}`;
  const classic = `${'ghp'}_${'Ab12Cd34Ef56'}`;
  const fine = `${'github_pat'}_${'Ab12Cd34Ef56'}`;
  for (const token of [own, classic, fine]) {
    const out = redactText(`value ${token} end`);
    assert.equal(out, 'value [redacted] end', `${token.slice(0, 6)}... is taken out`);
  }
  assert.equal(redactText('the pat_ prefix alone, and a pattern'), 'the pat_ prefix alone, and a pattern', 'a word that only looks like the start of one is left');
});

test('redactText takes out the WHOLE token of this app: base64url holds "-", and a tail after it must not stay behind', () => {
  // Real tokens are the prefix and 43 base64url characters (src/tokens.ts), so about one in three has a "-" somewhere. The first
  // dash must not end the match: the part after it is shorter than the 32 characters of the rule for long opaque runs.
  const tails = ['ABCDEFGHIJKLMNOPQRST-UVWXYZabcdefghijklmnop', 'ABCDEFGHIJKLM-NOPQRSTUVWXYZabcdefghijklmnop', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn-pq'];
  for (const tail of tails) {
    assert.equal(tail.length, 43);
    const out = redactText(`my token ${'pat'}_${tail} end`);
    assert.equal(out, 'my token [redacted] end', `${tail.slice(0, 8)}... is taken out as a whole`);
    assert.ok(!scrubMessage(`failed with ${'pat'}_${tail}`).includes('abcdefghij'), 'also through scrubMessage');
  }
});

test('redactText reduces an address to its path: no host, no user name or password, no query, no fragment', () => {
  assert.equal(redactText('failed https://user:pass@example.org/api/usage/3?token=abc#frag now'), 'failed /api/usage/3 now');
  assert.equal(redactText('see http://localhost:4173/#/history'), 'see /');
  assert.equal(redactText('base https://example.org'), 'base [url]');
});

test('redactText cuts by code point and never splits an emoji', () => {
  assert.equal(redactText('😀'.repeat(10), 3), '😀😀😀');
  assert.equal(cutText('a😀b', 2), 'a😀');
  assert.equal(cutText('abc', 0), '');
});

// --------------------------------------------------------------------------------------------------- scrubMessage

test('scrubMessage replaces every quoted span, because a message such as the one of JSON.parse embeds what was parsed', () => {
  assert.equal(scrubMessage(`Unexpected token '<', "<html>Anna's page</html>" is not valid JSON`), `Unexpected token '…', "…" is not valid JSON`);
  assert.equal(scrubMessage("Cannot read properties of undefined (reading 'displayName')"), "Cannot read properties of undefined (reading '…')");
  assert.equal(scrubMessage('x `secret value` y'), 'x `…` y');
});

test('an apostrophe inside a word is not a quote', () => {
  assert.equal(scrubMessage("can't read the user's value"), "can't read the user's value");
});

test('scrubMessage also redacts, joins lines, and cuts', () => {
  assert.equal(scrubMessage('line one\nline two\tend'), 'line one line two end');
  assert.ok(!scrubMessage(`failed with pat_${SECRET}`).includes(SECRET));
  assert.equal([...scrubMessage('word '.repeat(100))].length, 199, 'cut at 200, and a trailing space is trimmed');
  assert.equal([...scrubMessage('word '.repeat(100), 50)].length, 49);
  assert.equal(scrubMessage('x'.repeat(500)), '[redacted]', 'a long unbroken run is taken for a secret');
});

// ------------------------------------------------------------------------------------------------- normaliseMessage

test('normaliseMessage makes two messages of one bug equal: other ids, numbers, hex strings, quoted values and case', () => {
  const same = [
    "Cannot read properties of undefined (reading 'name')",
    "Cannot read properties of undefined (reading 'displayName')",
    "cannot READ properties of undefined (reading 'x')",
  ];
  assert.equal(new Set(same.map(normaliseMessage)).size, 1);
  assert.equal(normaliseMessage('Request 12 failed after 3400 ms'), normaliseMessage('Request 9 failed after 17 ms'));
  assert.equal(normaliseMessage('bad id 5f3a9c2b1d'), normaliseMessage('bad id 0123456789ab'));
  assert.notEqual(normaliseMessage('Cannot read properties of undefined'), normaliseMessage('x is not a function'));
});

// ----------------------------------------------------------------------------------------------------- file names

test('isAppFileName refuses two dots in a row anywhere in the name, also when the rest looks like a plain file', () => {
  for (const bad of ['a..js', '..js', 'a..b.js', 'views/a..b.js', 'x...js']) assert.ok(!isAppFileName(bad), bad);
  for (const good of ['a.b.js', 'chunk.v2.mjs', 'views/a.b.js']) assert.ok(isAppFileName(good), good);
});

test('isAppFileName accepts a short relative path of plain characters ending in .js and nothing else', () => {
  for (const good of ['app.js', 'views/usage.js', 'admin/admin.js', 'seriesform.js', 'a/b/c/d.js', 'errorreport.js']) assert.ok(isAppFileName(good), good);
  for (const bad of ['', '../app.js', 'views/../app.js', '/app.js', 'app.ts', 'app.js?x=1', 'app js', 'a/b/c/d/e.js', 'views/@name.js', `${'a'.repeat(70)}.js`, 'views\\usage.js', 'app.js#1', 'https://x/app.js']) assert.ok(!isAppFileName(bad), JSON.stringify(bad));
  assert.ok(!isAppFileName(undefined) && !isAppFileName(5) && !isAppFileName({}));
});

test('isServerFileName and isFunctionName', () => {
  assert.ok(isServerFileName('src/usage') && isServerFileName('shared/time'));
  for (const bad of ['usage', 'src/usage.ts', 'src/a/b', 'node_modules/x', 'src/', '../src/x']) assert.ok(!isServerFileName(bad), bad);
  for (const good of ['render', 'Object.render', 'HTMLButtonElement.<anonymous>', 'a.b.c', '$x', '_y']) assert.ok(isFunctionName(good), good);
  for (const bad of ['', '1abc', 'a b', 'a(b)', 'x'.repeat(61), '@name', '#1']) assert.ok(!isFunctionName(bad), bad);
});

// -------------------------------------------------------------------------------------------------- parseFrames

const ORIGIN = 'https://car.example.org';

test('parseFrames reads a Chrome stack of the browser: app frames by path, no line numbers, other origins not kept', () => {
  const stack = [
    'TypeError: Cannot read properties of undefined (reading \'x\')',
    `    at render (${ORIGIN}/views/usage.js:120:15)`,
    `    at async load (${ORIGIN}/app.js:55:9)`,
    `    at ${ORIGIN}/views/car.js:10:2`,
    '    at Array.map (<anonymous>)',
    '    at https://cdn.example.net/lib.js:1:1',
    `    at Object.run (${ORIGIN}/views/fuel.js?v=3:7:7)`,
  ].join('\n');
  assert.deepEqual(parseFrames(stack, ORIGIN), [
    { kind: 'app', file: 'views/usage.js', fn: 'render' },
    { kind: 'app', file: 'app.js', fn: 'load' },
    { kind: 'app', file: 'views/car.js', fn: '' },
    { kind: 'other', file: '', fn: 'Array.map' },
    { kind: 'other', file: '', fn: '' },
    { kind: 'app', file: 'views/fuel.js', fn: 'Object.run' },
  ]);
});

test('parseFrames reads a Firefox or Safari stack the same way', () => {
  const stack = [`render@${ORIGIN}/views/usage.js:120:15`, `async*load@${ORIGIN}/app.js:55:9`, `@${ORIGIN}/views/car.js:10:2`, 'map@[native code]', `handler/<@${ORIGIN}/dom.js:3:3`].join('\n');
  assert.deepEqual(parseFrames(stack, ORIGIN), [
    { kind: 'app', file: 'views/usage.js', fn: 'render' },
    { kind: 'app', file: 'app.js', fn: 'load' },
    { kind: 'app', file: 'views/car.js', fn: '' },
    { kind: 'other', file: '', fn: 'map' },
    { kind: 'app', file: 'dom.js', fn: 'handler' },
  ]);
});

test('parseFrames flags the frames of browser extensions, of every browser, and keeps no function name that is not plain', () => {
  const stack = ['    at x (chrome-extension://abcdef/content.js:1:1)', 'y@moz-extension://1234/inject.js:2:2', 'z@safari-web-extension://id/a.js:1:1', `    at weird name! (${ORIGIN}/app.js:1:1)`].join('\n');
  assert.deepEqual(
    parseFrames(stack, ORIGIN).map((f) => f.kind),
    ['extension', 'extension', 'extension', 'app'],
  );
  assert.equal(parseFrames(stack, ORIGIN)[3]?.fn, '', 'an odd name is dropped, the frame stays');
});

test('parseFrames of the server: src and shared, compiled or not, are one name; node: and node_modules are dropped', () => {
  const stack = [
    'Error: x',
    '    at usage (C:\\app\\dist\\src\\usage.js:10:5)',
    '    at file:///app/src/usage.ts:44:3',
    '    at Router.dispatch (/app/src/http.ts:200:20)',
    '    at fmt (/app/shared/format.js:5:5)',
    '    at node:internal/process/task_queues:95:5',
    '    at run (/app/node_modules/foo/index.js:1:1)',
    '    at somewhere (/other/place/file.js:1:1)',
  ].join('\n');
  assert.deepEqual(parseFrames(stack), [
    { kind: 'app', file: 'src/usage', fn: 'usage' },
    { kind: 'app', file: 'src/usage', fn: '' },
    { kind: 'app', file: 'src/http', fn: 'Router.dispatch' },
    { kind: 'app', file: 'shared/format', fn: 'fmt' },
    { kind: 'other', file: '', fn: 'somewhere' },
  ]);
});

test('parseFrames never throws and reads at most 80 lines, whatever it is given', () => {
  for (const junk of [undefined, null, 5, {}, '', '\n\n', 'at', 'a@', '@', '(((', '\u0000'.repeat(10)]) assert.ok(Array.isArray(parseFrames(junk, ORIGIN)));
  const long = Array.from({ length: 500 }, () => `    at f (${ORIGIN}/app.js:1:1)`).join('\n');
  assert.equal(parseFrames(long, ORIGIN).length, 80);
});
