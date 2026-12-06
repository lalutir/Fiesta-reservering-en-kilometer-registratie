// The text of a feedback issue (src/feedback-text.ts): exact titles, and a body that no typed text can get out of.
// Special characters are written with \u{...} or String.fromCodePoint so that this file has no invisible characters in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANONYMOUS_NAME,
  DESCRIPTION_MAX,
  ISSUE_TITLE_MAX,
  LABELS,
  TITLE_MAX,
  cleanDescription,
  cleanName,
  cleanTitle,
  codePointLength,
  cutCodePoints,
  describeClient,
  fenceFor,
  hasReference,
  issueBody,
  issueTitle,
  tidyLine,
  type FeedbackType,
} from '../src/feedback-text.ts';
import { HOSTILE, readFences } from './issue-body-strict.ts';

const CAR = String.fromCodePoint(0x1f697);
const SUV = String.fromCodePoint(0x1f699);
const LONE_HIGH = String.fromCharCode(0xd83d);
const LONE_LOW = String.fromCharCode(0xde00);
/** No lone surrogate in the text. (String.prototype.isWellFormed is ES2024, newer than the lib this project compiles against.) */
const wellFormed = (text: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
/** Characters that must never survive into a title or a description: control, format (zero-width, bidi), separators, lone surrogates. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

const title = (raw: string): string => {
  const result = cleanTitle(raw);
  assert.ok(result.ok, `"${raw}" is a title`);
  return result.value;
};
const description = (raw: string): string => {
  const result = cleanDescription(raw);
  assert.ok(result.ok, `"${raw.slice(0, 40)}" is a description`);
  return result.value;
};

// ------------------------------------------------------------------ the title of the issue

test('the issue title is "name - title" for plain text, emoji and a 120-character title', () => {
  assert.equal(issueTitle('Anna', 'Wipers squeak'), 'Anna - Wipers squeak');
  assert.equal(issueTitle('Ben', title(`Roof rack ${CAR} idea`)), `Ben - Roof rack ${CAR} idea`);
  const longest = 'a'.repeat(TITLE_MAX);
  assert.equal(issueTitle('Anna', title(longest)), `Anna - ${longest}`);
  assert.equal(codePointLength(issueTitle('Anna', title(longest))), 4 + 3 + TITLE_MAX);
  assert.equal(issueTitle('Anna', title('Wipers squeak')), 'Anna - Wipers squeak', 'a title that went through cleanTitle is unchanged when it is clean');
});

test('the title is one clean line: line breaks, tabs, zero-width characters and bidi overrides are gone', () => {
  assert.equal(title('  Hello\n\tworld  '), 'Hello world');
  assert.equal(title('a\r\nb\rc\nd'), 'a b c d');
  assert.equal(title('a\u2028b\u2029c\u0085d'), 'a b c d', 'the Unicode line and paragraph separators and NEL are white space');
  assert.equal(title('Hel\u200Blo wor\u200Dld'), 'Hello world', 'zero-width space and joiner');
  assert.equal(title('\u202Eevil\u202C text'), 'evil text', 'right-to-left override and pop');
  for (const mark of ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069', '‎', '‏', '؜']) {
    assert.equal(title(`ab${mark}cd`), 'abcd', `U+${mark.codePointAt(0)?.toString(16).toUpperCase()} is removed`);
  }
  assert.equal(title('\uFEFFstart'), 'start', 'byte order mark');
  assert.equal(title('soft\u00ADhyphen'), 'softhyphen');
  assert.equal(title('a\u0000b\u0007c\u001Bd'), 'abcd', 'NUL, bell and escape');
  assert.equal(title('a\u00A0 b'), 'a b', 'other spaces become one space');
  assert.equal(title('x\u3164y\u115Fz'), 'xyz', 'Hangul fillers draw nothing');
  assert.equal(title(`tag${String.fromCodePoint(0xe0041)}s`), 'tags', 'tag characters');
});

test('lone surrogates are removed, a surrogate pair (an emoji) stays', () => {
  assert.equal(title(`ab${LONE_HIGH}cd`), 'abcd');
  assert.equal(title(`ab${LONE_LOW}cd`), 'abcd');
  assert.equal(title(`ab${LONE_LOW}${LONE_HIGH}cd`), 'abcd', 'reversed halves are two lone surrogates, not a pair');
  assert.equal(title(`go ${CAR} go`), `go ${CAR} go`);
  for (const raw of [`abc${LONE_HIGH}`, `${LONE_LOW}cde`, `xyz${LONE_HIGH}${LONE_HIGH}y`]) assert.ok(wellFormed(title(raw)), JSON.stringify(raw));
});

test('the title is 3 to 120 code points, counted the way a person counts (an emoji is one)', () => {
  assert.deepEqual(cleanTitle(''), { ok: false, code: 'required' });
  assert.deepEqual(cleanTitle('   \n\t '), { ok: false, code: 'required' });
  assert.deepEqual(cleanTitle('\u200B\u202E'), { ok: false, code: 'required' }, 'only invisible characters is nothing at all');
  assert.deepEqual(cleanTitle('ab'), { ok: false, code: 'too_short' });
  assert.deepEqual(cleanTitle(`${CAR}${CAR}`), { ok: false, code: 'too_short' });
  assert.deepEqual(cleanTitle('abc'), { ok: true, value: 'abc' });
  assert.deepEqual(cleanTitle(`${CAR}${CAR}${CAR}`), { ok: true, value: `${CAR}${CAR}${CAR}` }, 'three emoji are three characters');
  assert.equal(cleanTitle('a'.repeat(TITLE_MAX)).ok, true);
  assert.deepEqual(cleanTitle('a'.repeat(TITLE_MAX + 1)), { ok: false, code: 'too_long' });
  assert.equal(cleanTitle(CAR.repeat(TITLE_MAX)).ok, true, '120 emoji are 240 UTF-16 units but 120 characters');
  assert.deepEqual(cleanTitle(CAR.repeat(TITLE_MAX + 1)), { ok: false, code: 'too_long' });
  // The length is the length after cleaning: invisible characters do not count for or against.
  assert.equal(cleanTitle(`${'a'.repeat(TITLE_MAX)}\u200B\u200B`).ok, true);
  assert.deepEqual(cleanTitle(`a\u200Bb`), { ok: false, code: 'too_short' });
});

test('a title that would ping or link on GitHub is a reference, a plain one is not', () => {
  for (const bad of ['@octocat broke it', 'thanks @octocat', 'fix #12', '#1', 'GH-12', 'see gh-7', 'owner/repo#1', 'a@b.com', '@org/team', 'mail@x']) {
    assert.equal(hasReference(bad), true, bad);
  }
  for (const fine of ['Wipers squeak', 'C# is nice', 'price # unknown', 'email me @ home', '#hashtag', 'no. 5', 'GH is a company', 'GHz clock', 'a - b']) {
    assert.equal(hasReference(fine), false, fine);
  }
});

test('the name part of the title has "@", "#" and "GH-" in front of a number taken out, and an empty name is Anoniem', () => {
  assert.equal(cleanName('Anna'), 'Anna');
  assert.equal(cleanName('@octocat'), 'octocat');
  assert.equal(cleanName('#1 fan'), '1 fan');
  assert.equal(cleanName('GH-12'), 'GH 12');
  assert.equal(cleanName('owner/repo#1'), 'owner/repo1');
  assert.equal(cleanName('  A\n B  '), 'A B');
  assert.equal(cleanName(`Zoël ${CAR}`), `Zoël ${CAR}`);
  assert.equal(cleanName(''), ANONYMOUS_NAME);
  assert.equal(cleanName('@#'), ANONYMOUS_NAME);
  assert.equal(cleanName('\u200B\u202E'), ANONYMOUS_NAME);
  assert.equal(ANONYMOUS_NAME, 'Anoniem');
  assert.equal(hasReference(cleanName('@octocat #12 GH-3')), false, 'whatever the name was, it cannot ping or link');
});

test('an invisible character inside "GH-12" in a name does not bring the reference back when it is removed', () => {
  const invisibles = ['​', '‍', '⁠', '­', '﻿', '‮', '\u0000', 'ㅤ'];
  for (const word of ['gh-12', 'GH-12', 'Gh-7']) {
    for (const hidden of invisibles) {
      for (let i = 1; i < word.length; i++) {
        const raw = `${word.slice(0, i)}${hidden}${word.slice(i)}`;
        const name = cleanName(raw);
        assert.equal(hasReference(name), false, `${JSON.stringify(raw)} became ${JSON.stringify(name)}`);
        assert.equal(hasReference(issueTitle(name, 'Wipers squeak')), false, `${JSON.stringify(raw)}: the whole title`);
      }
    }
  }
  assert.equal(cleanName('g​h-1'), 'GH 1');
  assert.equal(cleanName('Anna gh-­7'), 'Anna GH 7');
});

test('a name and a title over 256 code points: the name is shortened, never the title, and never in the middle of a character', () => {
  const t = title('t'.repeat(TITLE_MAX));
  const long = issueTitle('N'.repeat(200), t);
  assert.equal(long, `${'N'.repeat(133)} - ${t}`);
  assert.equal(codePointLength(long), ISSUE_TITLE_MAX);
  assert.ok(long.endsWith(t), 'the title is whole');
  const emoji = issueTitle(CAR.repeat(200), t);
  assert.equal(emoji, `${CAR.repeat(133)} - ${t}`, 'cut by code point, not by UTF-16 unit');
  assert.ok(wellFormed(emoji));
  assert.equal(codePointLength(emoji), ISSUE_TITLE_MAX);
  // A name that fits is left alone, also right at the limit.
  assert.equal(issueTitle('N'.repeat(133), t), `${'N'.repeat(133)} - ${t}`);
  assert.equal(issueTitle('N'.repeat(134), t), `${'N'.repeat(133)} - ${t}`);
  // A name that is shortened does not end on a space.
  const spaced = issueTitle(`${'N'.repeat(132)} ${'M'.repeat(50)}`, t);
  assert.equal(spaced, `${'N'.repeat(132)} - ${t}`);
});

test('cutCodePoints and codePointLength agree with each other on text with emoji', () => {
  const text = `a${CAR}b${SUV}c`;
  assert.equal(codePointLength(text), 5);
  assert.equal(cutCodePoints(text, 2), `a${CAR}`);
  assert.equal(cutCodePoints(text, 3), `a${CAR}b`);
  assert.equal(cutCodePoints(text, 99), text);
  assert.equal(cutCodePoints(text, 0), '');
  assert.equal(cutCodePoints(text, -1), '');
  for (let n = 0; n <= 5; n++) assert.equal(codePointLength(cutCodePoints(text, n)), n);
});

test('a title is composed (NFC): an e with a combining accent is one character', () => {
  const composed = title('café noise');
  assert.equal(title('café noise'), composed);
  assert.equal(codePointLength(composed), 'café noise'.length);
});

// ------------------------------------------------------------------ the description

test('the description keeps its lines and tabs, the line breaks are \\n, and nothing invisible is left', () => {
  assert.equal(description('a\r\nb\rc\u2028d\u2029e\u0085f'), 'a\nb\nc\nd\ne\nf');
  assert.equal(description('line one\n\n\tindented'), 'line one\n\n\tindented');
  assert.equal(description('a\u0000b\u0007c'), 'abc');
  assert.equal(description('x\u202Ey\u200Bz\uFEFFw'), 'xyzw');
  assert.equal(description('  \n  text  \n\n'), 'text', 'trimmed');
  assert.ok(!INVISIBLE.test(description(`tags${String.fromCodePoint(0xe0041)} lone${LONE_HIGH}${LONE_LOW}${LONE_LOW} end`).replace(/[\n\t]/g, '')));
  assert.equal(description('café'), 'café', 'NFC');
});

test('the description is 1 to 5000 code points', () => {
  assert.deepEqual(cleanDescription(''), { ok: false, code: 'required' });
  assert.deepEqual(cleanDescription('  \n\t\u200B '), { ok: false, code: 'required' });
  assert.equal(cleanDescription('x').ok, true);
  assert.equal(cleanDescription('a'.repeat(DESCRIPTION_MAX)).ok, true);
  assert.deepEqual(cleanDescription('a'.repeat(DESCRIPTION_MAX + 1)), { ok: false, code: 'too_long' });
  assert.equal(cleanDescription(CAR.repeat(DESCRIPTION_MAX)).ok, true, '5000 emoji are 5000 characters');
  assert.deepEqual(cleanDescription(CAR.repeat(DESCRIPTION_MAX + 1)), { ok: false, code: 'too_long' });
  assert.equal(cleanDescription(`${'a'.repeat(DESCRIPTION_MAX)}\u200B\u0000\u200B`).ok, true, 'the count is taken after the invisible characters are removed');
  assert.equal(cleanDescription(`${'a\n'.repeat(2499)}ab`).ok, true, 'line breaks count as characters');
});

test('tidyLine is idempotent', () => {
  for (const raw of ['  a  b ', 'a\u200Bb', '\n\n', `x${LONE_HIGH}y`, 'café', `${CAR}  ${CAR}`, '']) {
    const once = tidyLine(raw);
    assert.equal(tidyLine(once), once, JSON.stringify(raw));
  }
});

// ------------------------------------------------------------------ the fence and the body

test('the fence is one backtick longer than the longest run inside the text, and at least three', () => {
  assert.equal(fenceFor(''), '```');
  assert.equal(fenceFor('plain'), '```');
  assert.equal(fenceFor('a`b``c'), '```');
  assert.equal(fenceFor('```'), '````');
  assert.equal(fenceFor('x`````y'), '``````');
  assert.equal(fenceFor('``` and ```````` here'), '`'.repeat(9));
  assert.equal(fenceFor('~~~~~~'), '```', 'tildes are not backticks');
  assert.equal(fenceFor('text ending in a backtick`'), '```');
});

const SAMPLE = {
  type: 'bug' as FeedbackType,
  name: 'Anna',
  description: 'Steering wheel rattles',
  version: '1.0.0',
  screen: 'agenda',
  client: 'Chrome on Android',
  sentAt: '2026-06-15T10:00:00.000Z',
};

test('the body has English headings, the description in the first fence and the context in the second', () => {
  const body = issueBody(SAMPLE);
  assert.equal(
    body,
    [
      '## Type',
      '',
      'Bug',
      '',
      '## Description',
      '',
      '```',
      'Steering wheel rattles',
      '```',
      '',
      '## Context',
      '',
      '```',
      'Type: bug',
      'Name: Anna',
      'App version: 1.0.0',
      'Screen: agenda',
      'Browser: Chrome on Android',
      'Sent (UTC): 2026-06-15T10:00:00.000Z',
      '```',
      '',
    ].join('\n'),
  );
  const read = readFences(body);
  assert.equal(read.blocks.length, 2);
  assert.equal(read.unclosed, false);
  assert.equal(read.blocks[0]?.text, 'Steering wheel rattles');
  assert.deepEqual(read.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context']);
  assert.match(issueBody({ ...SAMPLE, type: 'idea' }), /^## Type\n\nIdea\n/);
});

test('the context holds only what is listed: no e-mail address, user name, IP address, session or raw user agent', () => {
  const body = issueBody({ ...SAMPLE, client: describeClient('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36') });
  const context = readFences(body).blocks[1]?.text ?? '';
  assert.deepEqual(
    context.split('\n').map((line) => line.split(':')[0]),
    ['Type', 'Name', 'App version', 'Screen', 'Browser', 'Sent (UTC)'],
  );
  assert.ok(!/Mozilla|AppleWebKit|Pixel|126\.0/.test(body), 'the raw user agent is nowhere in the body');
  assert.ok(!/@|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(context.replace('App version: 1.0.0', '')), 'no address of any kind in the context');
});

test('the labels are bug or enhancement, plus via-app', () => {
  assert.deepEqual(LABELS.bug, ['bug', 'via-app']);
  assert.deepEqual(LABELS.idea, ['enhancement', 'via-app']);
});

// ------------------------------------------------------------------ hostile input

test('hostile descriptions cannot leave their fence: the first block holds the cleaned text exactly and nothing else is outside the template', () => {
  for (const [label, raw] of HOSTILE) {
    const result = cleanDescription(raw);
    assert.ok(result.ok, `${label} is a description`);
    const text = result.value;
    const read = readFences(issueBody({ ...SAMPLE, description: text }));
    assert.equal(read.blocks.length, 2, `${label}: two blocks, the description and the context`);
    assert.equal(read.unclosed, false, `${label}: nothing is left open`);
    assert.equal(read.blocks[0]?.text, text, `${label}: the first block is the description, character for character`);
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = read.blocks[0]?.fence ?? '';
    assert.ok(fence.length > longest && fence.length >= 3 && /^`+$/.test(fence), `${label}: the fence (${fence.length}) is longer than any backtick run (${longest})`);
    assert.equal(read.blocks[0]?.info, '', `${label}: no info string`);
    assert.deepEqual(read.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context'], `${label}: only the fixed headings are outside a fence`);
  }
});

test('a description of exactly 5000 characters fits the fence, one more is refused before it gets here', () => {
  const full = description('a'.repeat(DESCRIPTION_MAX));
  const read = readFences(issueBody({ ...SAMPLE, description: full }));
  assert.equal(read.blocks[0]?.text.length, DESCRIPTION_MAX);
  assert.equal(cleanDescription('a'.repeat(DESCRIPTION_MAX + 1)).ok, false);
});

test('the display name in the context block is inside a fence as well, whatever it looks like', () => {
  const names = ['Anna', '```', '`````` x', '@octocat', 'a\nb', '## Context', '~~~', CAR.repeat(5), '<b>bold</b>', '[x](https://evil.test)'];
  for (const raw of names) {
    const name = cleanName(raw);
    const read = readFences(issueBody({ ...SAMPLE, name }));
    assert.equal(read.blocks.length, 2, JSON.stringify(raw));
    assert.equal(read.unclosed, false, JSON.stringify(raw));
    const context = read.blocks[1]?.text ?? '';
    assert.ok(context.includes(`Name: ${name}`), JSON.stringify(raw));
    assert.equal(context.split('\n').length, 6, `${JSON.stringify(raw)}: the name is one line, so the context is six lines`);
    const longest = Math.max(0, ...(context.match(/`+/g) ?? []).map((run) => run.length));
    assert.ok((read.blocks[1]?.fence.length ?? 0) > longest, JSON.stringify(raw));
    assert.deepEqual(read.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context'], JSON.stringify(raw));
  }
});

/** A small seeded generator (mulberry32), so a failure can be repeated. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ['a', 'b', 'Z', ' ', '  ', '\n', '\r\n', '\t', '`', '``', '```', '~~~', '@', '#', '#1', 'GH-1', '/', '<', '>', '[', ']', '(', ')', '!', '\u200B', '\u200D', '\u202E', '\u2066', '\u2028', '\u0000', '\u0085', '\uFEFF', '\u00AD', '\u3164', LONE_HIGH, LONE_LOW, CAR, 'é', '##', '-'];

test('random hostile text: the title is one clean line within the limits and the body keeps everything typed inside its fence', () => {
  const random = seeded(20260615);
  let titles = 0;
  let bodies = 0;
  for (let i = 0; i < 400; i++) {
    const pieces = Array.from({ length: 1 + Math.floor(random() * 60) }, () => PIECES[Math.floor(random() * PIECES.length)] as string);
    const raw = pieces.join('');
    const t = cleanTitle(raw);
    if (t.ok) {
      titles++;
      assert.ok(!INVISIBLE.test(t.value), `no control, format or separator character in ${JSON.stringify(t.value)}`);
      assert.ok(wellFormed(t.value));
      const n = codePointLength(t.value);
      assert.ok(n >= 3 && n <= TITLE_MAX);
      const name = cleanName(raw);
      assert.equal(hasReference(name), false, `the name ${JSON.stringify(name)} cannot ping or link`);
      const full = issueTitle(name, t.value);
      assert.ok(codePointLength(full) <= ISSUE_TITLE_MAX);
      assert.ok(wellFormed(full));
      assert.ok(!full.includes('\n'));
    }
    const d = cleanDescription(raw);
    if (d.ok) {
      bodies++;
      const read = readFences(issueBody({ ...SAMPLE, name: cleanName(raw), description: d.value }));
      assert.equal(read.blocks.length, 2, JSON.stringify(raw));
      assert.equal(read.unclosed, false, JSON.stringify(raw));
      assert.equal(read.blocks[0]?.text, d.value, JSON.stringify(raw));
      assert.deepEqual(read.outside.filter((line) => line !== ''), ['## Type', 'Bug', '## Description', '## Context'], JSON.stringify(raw));
    }
  }
  assert.ok(titles > 50 && bodies > 200, `the generator produced ${titles} titles and ${bodies} bodies: the property test is not vacuous`);
});

// ------------------------------------------------------------------ the client

test('describeClient gives a browser and a system family from fixed names, never version numbers or the raw text', () => {
  const cases: Array<[string, string]> = [
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.153 Mobile/15E148 Safari/604.1', 'Chrome on iOS'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox on Linux'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', 'Safari on macOS'],
    ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', 'Samsung Internet on Android'],
  ];
  for (const [ua, family] of cases) assert.equal(describeClient(ua), family, ua);
  assert.equal(describeClient(undefined), 'Unknown browser on Unknown OS');
  assert.equal(describeClient(''), 'Unknown browser on Unknown OS');
  assert.equal(describeClient('curl/8.0'), 'Unknown browser on Unknown OS');
  for (const [ua] of cases) assert.ok(!/\d/.test(describeClient(ua)), 'no version number');
  // Only the first 512 characters are looked at.
  assert.equal(describeClient(`${'x'.repeat(600)} Chrome/126 Android`), 'Unknown browser on Unknown OS');
});
