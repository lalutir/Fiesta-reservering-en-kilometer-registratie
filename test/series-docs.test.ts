// The words around the standing weekly reservations that live outside the code: what docs/DEPLOYMENT.md tells an operator
// before the v9 upgrade, what README.md and the guide say the limits are (they must be the numbers of SERIES_LIMITS, the one
// place that writes them), what happens to the series of a person who is deactivated, what docs/API.md says a token sees, and
// that the glossary has the five Dutch terms and the dictionary uses them. Everything is read with LF line endings and with
// line breaks inside a sentence ignored, so a Windows checkout with CRLF reads the same.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { S } from '../public/strings.js';
import { SCHEMA_VERSION } from '../src/db.ts';
import { SERIES_LIMITS } from '../src/series-rule.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (rel: string): string => read(rel).replace(/\s+/g, ' ');

/** The text of the `### Standing reservations (schema v9)` subsection, up to the next heading of its level or higher. */
function subsection(): string {
  const guide = read('docs/DEPLOYMENT.md');
  const start = guide.indexOf('### Standing reservations (schema v9)');
  assert.ok(start >= 0, 'docs/DEPLOYMENT.md has the subsection "Standing reservations (schema v9)"');
  const rest = guide.slice(start + 4);
  const next = rest.search(/^#{1,3} /m);
  return (next < 0 ? rest : rest.slice(0, next)).replace(/\s+/g, ' ');
}

test('the guide tells the operator about the v9 upgrade: the copy written first, going back, the new tables and columns, and the checklist', () => {
  assert.ok(SCHEMA_VERSION >= 9, 'the subsection is about the step to v9');
  const text = subsection();
  for (const needle of ['pre-migrate-v8.db', '`reservation_series`', '`reservation_series_skips`', '`series_id`', '`series_date`', '`series_edited`']) {
    assert.ok(text.includes(needle), `the subsection names ${needle}`);
  }
  assert.match(text, /Going back:\*\* stop the app, restore that file/, 'it says how to go back');
  assert.match(text, /an older app refuses to open a v9 database/, 'and that an older app cannot open the new file');
  assert.match(text, /Nothing is rewritten and nothing is back-filled: every reservation that exists keeps being a one-off/, 'what happens to the data that is there');
  assert.match(text, /holds password hashes, token digests and calendar secrets like every backup/, 'the backup note: the copy is a secret');
  assert.match(text, /\*\*Checklist after the update:\*\*[^*]*`pre-migrate-v8\.db`/, 'the checklist asks for the copy');
  // The cache name the guide mentions is a real one: the phones pick the screens up under it, or under a newer one.
  const cache = /const CACHE = '(car-static-v(\d+))'/.exec(read('public/sw.js'));
  const named = /`car-static-v(\d+)`/.exec(text);
  assert.ok(cache && named, 'the service worker has a versioned cache and the guide names one');
  assert.ok(Number(named?.[1]) <= Number(cache?.[2]) && Number(named?.[1]) >= 12, 'the guide names the cache of the release that brought the series, or a newer one is in the code');
});

test('the limits the documents state are the numbers of the one table that holds them', () => {
  const { maxActivePerPerson: most, minIntervalWeeks: minWeeks, maxIntervalWeeks: maxWeeks, maxSpanHours: span, clashHorizonMonths: horizon } = SERIES_LIMITS;
  const guide = subsection();
  assert.ok(guide.includes(`at most ${most} active series per person, every ${minWeeks} to ${maxWeeks} weeks, a reservation of less than ${span} hours`), 'DEPLOYMENT states the guard rails');
  assert.ok(guide.includes(`within the next ${horizon} months`), 'and the clash horizon');
  assert.ok(guide.includes('all in one table in `src/series-rule.ts`'), 'and where they are written');
  const readme = flat('README.md');
  assert.ok(readme.includes(`every ${minWeeks} to ${maxWeeks} weeks`), 'README: the interval');
  assert.ok(readme.includes(`at most ${most} active ones per person`), 'README: the number of series');
  assert.ok(readme.includes(`within the next ${horizon} months`), 'README: the clash horizon');
  assert.ok(readme.includes(`under ${span} hours`), 'README: the longest reservation of a rule');
});

test('a deactivated person\'s series stop and are never revived, and a purge keeps the rule of an open-ended series: the documents say so', () => {
  const guide = subsection();
  assert.match(guide, /\*\*Deactivating a person\*\* stops their series from today in the same transaction/);
  assert.match(guide, /Reactivating the person does \*\*not\*\* bring the series back/);
  assert.match(guide, /Their other future one-off reservations stay as they are/);
  assert.match(guide, /A series without an end date is never purged/);
  const readme = flat('README.md');
  assert.match(readme, /the \*rule\* of an open-ended series stays as long as the series runs/);
  assert.match(readme, /a series that has ended goes once no reservation refers to it any more/);
  // An admin's change and a top-up conflict are the only two pushes; both are in the Dutch text module and switch off with PUSH_ENABLED.
  assert.match(guide, /gets exactly one notification \(a change that saves what is already there tells nobody\)/);
  assert.match(guide, /the holder gets one notification per series per run/);
  assert.match(guide, /switched off with `PUSH_ENABLED=false`/);
});

test('docs/API.md: a token sees the series of a date and never the buttons, and a script cannot change a series', () => {
  const api = flat('docs/API.md');
  assert.match(api, /a reservation that was not made by a rule has no `series` key at all/);
  assert.match(api, /The `seriesCan` buttons that the app shows are not part of this answer, and a script has no way to change a series/);
  for (const field of ['`series`', '`date`', '`edited`', '`rule`']) assert.ok(api.includes(`| ${field} |`), `the field table has ${field}`);
});

test('the glossary has the five terms of the standing reservations, and the dictionary says them', () => {
  const rows = read('docs/GLOSSARY.md')
    .split('\n')
    .filter((l) => l.startsWith('|'));
  const dictionary = JSON.stringify(S).toLowerCase();
  const terms = ['vaste reservering', 'herhalen', 'alleen deze', 'deze en alle volgende', 'serie stoppen'];
  for (const term of terms) {
    assert.ok(rows.some((l) => l.split('|')[3]?.trim() === term), `a glossary row has "${term}" as its Dutch term`);
    assert.ok(dictionary.includes(term), `the dictionary uses "${term}"`);
  }
  // The names the row for the series says not to use are not what the screens say.
  const row = rows.find((l) => l.split('|')[3]?.trim() === 'vaste reservering') ?? '';
  const discouraged = (row.split('|')[4] ?? '').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  assert.ok(discouraged.length >= 2, 'the row says which words not to use');
  for (const bad of discouraged) assert.ok(!dictionary.includes(bad), `the dictionary never says "${bad}"`);
});
