// What the documents say about the aanvragen on a standing reservation (README.md, docs/DEPLOYMENT.md, docs/API.md,
// docs/GLOSSARY.md) is checked against the code: the schema step, the copy written first, the numbers of the one table that
// holds the limits, the released semantics, and the vocabulary. Files are read with CRLF turned into LF and whitespace
// flattened, so a Windows checkout reads the same as a Linux one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAIM_CODES } from '../src/claim-rules.ts';
import { SCHEMA_VERSION } from '../src/db.ts';
import { CLAIM_LIMITS } from '../src/series-rule.ts';
import { S } from '../public/strings.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (rel: string): string => read(rel).replace(/\s+/g, ' ');

/** The text of the `### Claims on standing reservations (schema v10)` subsection, up to the next heading of level 1 to 3. */
function subsection(): string {
  const guide = read('docs/DEPLOYMENT.md');
  const start = guide.indexOf('### Claims on standing reservations (schema v10)');
  assert.ok(start >= 0, 'docs/DEPLOYMENT.md has the subsection "Claims on standing reservations (schema v10)"');
  const rest = guide.slice(start + 4);
  const next = rest.search(/^#{1,3} /m);
  return (next < 0 ? rest : rest.slice(0, next)).replace(/\s+/g, ' ');
}

test('the guide tells the operator about the v10 upgrade: the copy written first, going back, the one new column, and the checklist', () => {
  assert.ok(SCHEMA_VERSION >= 10, 'the subsection is about the step to v10');
  const text = subsection();
  for (const needle of ['pre-migrate-v9.db', '`claim_holder_id`', '`reservations`']) assert.ok(text.includes(needle), `the subsection names ${needle}`);
  assert.match(text, /Going back:\*\* stop the app, restore that file/, 'it says how to go back');
  assert.match(text, /An older app refuses to open a v10 database/, 'and that an older app cannot open the new file');
  assert.match(text, /No table is added, nothing is rewritten and nothing is back-filled/, 'what happens to the data that is there');
  assert.match(text, /holds password hashes, token digests and calendar secrets like every backup/, 'the backup note: the copy is a secret');
  assert.match(text, /\*\*Checklist after the update:\*\*[^*]*`pre-migrate-v9\.db`/, 'the checklist asks for the copy');
  const cache = /const CACHE = '(car-static-v(\d+))'/.exec(read('public/sw.js'));
  const named = /`car-static-v(\d+)`/.exec(text);
  assert.ok(cache && named, 'the service worker has a versioned cache and the guide names one');
  assert.ok(Number(named?.[1]) <= Number(cache?.[2]) && Number(named?.[1]) >= 13, 'the guide names the cache of the release that brought the aanvragen, or a newer one is in the code');
  // The v9 subsection is still there, on its own, and the v10 one is not inside it.
  assert.ok(read('docs/DEPLOYMENT.md').includes('### Standing reservations (schema v9)'));
});

test('the documents say what approving does: the whole occurrence is released, the date is never booked again, nothing is shortened or split', () => {
  const guide = subsection();
  assert.match(guide, /\*\*Approving releases the whole occurrence\.\*\*/);
  assert.match(guide, /records the date as \*released\*\*\* in `reservation_series_skips`/);
  assert.match(guide, /A released date is never booked again: not by the top-up, not by \*Deze en alle volgende\*, not by a later top-up/);
  assert.match(guide, /An occurrence is not shortened or split/);
  const readme = flat('README.md');
  assert.match(readme, /\*\*Approving releases the whole occurrence\*\*: the date is deleted and recorded as released, so it is never booked again/);
  assert.match(readme, /An occurrence is not shortened or split \(that is a follow-up decision\)/);
  assert.match(readme, /Approving deletes the whole occurrence, it is not shortened or split/);
  assert.match(read('docs/API.md').replace(/\s+/g, ' '), /A released date is never booked again/);
});

test('the limit the documents state is the number of the one table that holds it, and the Dutch sentence says it too', () => {
  const most = CLAIM_LIMITS.maxOpenPerRequester;
  assert.ok(subsection().includes(`At most ${most} open claims per person`), 'DEPLOYMENT states the limit');
  assert.ok(subsection().includes('a constant in `src/series-rule.ts`'), 'and where it is written');
  assert.ok(flat('README.md').includes(`At most ${most} open requests per person`), 'README: the limit');
  assert.ok(flat('docs/API.md').includes(`More than ${most} open claims is \`409 claim_limit\``), 'API.md: the limit');
  assert.match(S.errors.claim_limit, new RegExp(`\\b${most}\\b`), 'the sentence people read says how many');
});

test('the API document names the new error codes, the keys and the routes it adds, and says tokens do not see them', () => {
  const api = flat('docs/API.md');
  for (const code of Object.values(CLAIM_CODES)) assert.ok(api.includes(`\`${code}\``) || api.includes(code), `API.md names ${code}`);
  for (const needle of ['`claimable`', '`claim: true`'.replace('`claim: true`', '"claim": true'), '`claimsOn`', '`claimsIn`', '`claimsOut`', 'GET /api/admin/released', 'claim_only_self', '`expired`']) {
    assert.ok(api.includes(needle), `API.md names ${needle}`);
  }
  assert.match(api, /A token cannot call them, and `\/api\/v1\/reservations` shows no claim data/);
  for (const reason of ['started', 'linked', 'one_off', 'other_holder', 'several_holders', 'requester_inactive']) assert.ok(api.includes(`\`${reason}\``), `API.md names the reason ${reason}`);
});

test('the README names the new files and the schema step, and the glossary has the three terms with their words in the texts', () => {
  const readme = read('README.md');
  assert.ok(readme.includes(`schema v${SCHEMA_VERSION}`), 'the layout names the schema it is at');
  for (const file of ['src/claims.ts', 'src/claim-rules.ts']) assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  for (const name of ['claims.ts', 'claim-rules.ts']) assert.ok(readme.includes(name), `the README layout names ${name}`);
  assert.ok(readme.includes('Claims on standing reservations (schema v10)'), 'the README points at the guide');
  assert.ok(readme.includes('*Standing reservations (schema v9)*'), 'and still at the v9 one');
  const glossary = read('docs/GLOSSARY.md');
  for (const term of ['aanvraag', 'akkoord', 'overnemen']) assert.ok(glossary.includes(`| ${term} |`), `the glossary has a row for ${term}`);
  // The words of the glossary are the ones the screens use (test/dutch.test.ts checks every row; this names the three).
  assert.ok(S.agenda.claimBy('Anna').toLowerCase().includes('aanvraag'));
  assert.ok(S.agenda.claimWaiting('Ben').toLowerCase().includes('akkoord'));
  assert.ok(S.reserve.claimOfferText('Ben', 'zo 14 jun').toLowerCase().includes('overnemen'));
  assert.equal(/\b(claim|verzoek)\b/i.test(`${S.reserve.claimOfferTitle('Ben')} ${S.reserve.claimOfferText('Ben', 'x')} ${S.reserve.claimAsk('Ben')} ${S.agenda.claimBy('Anna')} ${S.errors.claim_limit}`), false, 'and the words people read never say "claim" or "verzoek"');
});
