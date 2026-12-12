// The words around the bug report of an error, outside the code: what README.md says it collects and never collects, what
// docs/DEPLOYMENT.md tells the operator (the setting, the label, the limits, the logs, how to switch it off), the glossary rows
// and .env.example. Every number and sentence the documents quote is read from the code or the Dutch dictionary, so a change
// in one without the other fails here. Read with LF line endings: a Windows checkout may have CRLF.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { S } from '../public/strings.js';
import { ERROR_REPORT_LIMITS } from '../src/error-report.ts';
import { MAX_STEPS, NOTE_MAX, REPORT_MAX_BYTES } from '../src/error-report-text.ts';
import { generatedTitle } from '../src/error-report-titles.ts';
import { AUTO_REPORT_LABEL } from '../src/feedback-text.ts';
import { SCHEMA_VERSION } from '../src/db.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
/** The same with every run of white space as one space, so a line break in the middle of a sentence does not matter. */
const flat = (rel: string): string => read(rel).replace(/\s+/g, ' ');

/** The subsection of section 18 about the bug reports. */
function subsection(): string {
  const guide = read('docs/DEPLOYMENT.md');
  const start = guide.indexOf('### Bug reports from errors');
  assert.ok(start >= 0, 'the guide has a subsection for the bug reports from errors');
  const rest = guide.slice(start + 4);
  const next = rest.search(/^#{2,3} /m);
  return (next < 0 ? rest : rest.slice(0, next)).replace(/\s+/g, ' ');
}

test('the guide says there is no migration, and that is true: the schema is not touched by this feature', () => {
  const text = subsection();
  assert.match(text, /There is no migration/);
  assert.match(text, /no `pre-migrate` copy is written/);
  assert.ok(SCHEMA_VERSION >= 10, 'the guide says the schema stays at v10 or later');
  assert.match(text, /schema stays at v10/);
});

test('the setting is documented where an operator looks: .env.example, the guide, the switch-off list and troubleshooting', () => {
  const example = read('.env.example');
  assert.match(example, /^ERROR_REPORTS=on$/m, '.env.example has the setting, on');
  assert.match(example, new RegExp(AUTO_REPORT_LABEL), '.env.example names the label that has to exist');
  const guide = flat('docs/DEPLOYMENT.md');
  const text = subsection();
  for (const word of ['ERROR_REPORTS', '`on` by default', '`off` is a silent kill switch', 'GITHUB_TOKEN', 'GITHUB_REPO', 'error_report_not_configured']) {
    assert.ok(text.includes(word), `the subsection names ${word}`);
  }
  assert.match(text, /start-up error that never prints the value/);
  assert.ok(guide.includes('Bug reports from errors: `ERROR_REPORTS=off` in `.env`'), 'the list of switches says how to switch it off');
  assert.ok(guide.includes('Reports of errors never arrive or fail, but feedback works'), 'troubleshooting has a row for it');
});

test('the label, the labels of an issue and the example title are the ones the code makes', () => {
  assert.equal(AUTO_REPORT_LABEL, 'auto-report');
  const text = subsection();
  assert.ok(text.includes('`bug`, `via-app` and `auto-report`'), 'the three labels');
  assert.ok(text.includes('Create the label `auto-report` first'), 'the owner is told to make it');
  const example = generatedTitle({ kind: 'api', screen: 'usage', errorName: 'Error', file: null, api: { method: 'POST', template: '/api/usage', status: 500 } });
  assert.equal(example, 'Fout op Ritten: POST /api/usage gaf 500');
  assert.ok(text.includes(`Anna - ${example}`), 'the guide quotes a title that the code really generates');
  assert.ok(read('README.md').includes(`Anna - ${example}`), 'and so does the README');
  assert.match(text, /<!-- error-fingerprint: 0123456789abcdef -->/);
  for (const heading of ['What happened', 'Steps before the error', 'Technical details', 'Context', 'Reporter note']) {
    assert.ok(text.includes(heading), `the guide names the heading ${heading}`);
  }
  assert.ok(text.includes('Previously reported as #N (closed)'), 'and the sentence of a closed predecessor');
});

test('the numbers the guide and the README quote are the numbers of the code and of the Dutch sentences', () => {
  assert.deepEqual(
    [ERROR_REPORT_LIMITS.perPersonPerHour, ERROR_REPORT_LIMITS.perPersonPerDay, ERROR_REPORT_LIMITS.perDay],
    [3, 10, 20],
    'the limits',
  );
  const text = subsection();
  assert.ok(text.includes('3 reports per person per hour, 10 per person per day, 20 per day for the household'));
  assert.ok(S.errorReport.mode.title && S.fieldErrors, 'the dictionary is there');
  assert.match(S.errors['error_report_hour_limit'] ?? '', /maximum van 3 foutmeldingen per uur/);
  assert.match(S.errors['error_report_day_limit'] ?? '', /maximum van 10 foutmeldingen per dag/);
  assert.equal(MAX_STEPS, 30);
  assert.equal(NOTE_MAX, 1000);
  assert.equal(REPORT_MAX_BYTES, 16 * 1024);
  assert.ok(text.includes('at most 30 and at most 10 minutes old'), 'the trail');
  assert.ok(text.includes('(16 KB)'), 'the size cap');
  assert.ok(text.includes('the same problem at most once in 10 minutes'), 'the offer rule');
  assert.ok(text.includes('at most 3 times per visit'), 'the offer cap');
  assert.ok(text.includes('24 hours'), 'the per-person dedupe');
  assert.ok(text.includes('first 100 issues'), 'the list limit after a restart');
});

test('the Dutch names the guide quotes are the ones on screen', () => {
  const text = subsection();
  const M = S.errorReport.mode;
  for (const quoted of [S.errorReport.title, M.title, M.ask, M.auto, M.never, S.errorReport.reportProblem]) {
    assert.ok(text.includes(quoted), `the guide names "${quoted}"`);
  }
  assert.ok(text.includes(S.errorReport.send), 'the button');
  assert.ok(text.includes('Nooit'), 'the choice that offers nothing');
});

test('README says what is collected and what never is, names the pieces, and lists what could not be verified', () => {
  const readme = flat('README.md');
  for (const word of [
    'An error can be reported in one tap',
    '**What is collected:**',
    '**What is never collected:**',
    '`ERROR_REPORTS=off`',
    'Previously reported as #N (closed)',
    'public/trace.js',
    'public/tracelabels.js',
    'public/errorreport.js',
    'public/errorsheet.js',
    'shared/redact.js',
    'POST /api/feedback/error',
    'src/error-report.ts',
    'src/error-ring.ts',
    '**false-positive rate**',
    '`e2e/errorreport.spec.ts`',
    'forgiveExpectedServerErrors',
  ]) {
    assert.ok(readme.includes(word), `the README names ${word}`);
  }
  for (const never of ['passwords', 'notes', "other people's names", 'amounts', 'odometer readings', 'tokens', 'cookies', 'the secret calendar link', 'screenshots']) {
    assert.ok(readme.includes(never), `the README says that ${never} are never collected`);
  }
  for (const nongoal of ['no screenshots or session replay', 'no third-party error service', 'nothing is stored in the database', 'an issue is never closed by the app']) {
    assert.ok(readme.includes(nongoal), `the README lists the non-goal "${nongoal}"`);
  }
});

test('the files the README and the guide name exist', () => {
  for (const file of [
    'public/trace.js',
    'public/tracelabels.js',
    'public/errorreport.js',
    'public/errorsheet.js',
    'shared/redact.js',
    'src/error-report.ts',
    'src/error-report-text.ts',
    'src/error-report-titles.ts',
    'src/error-ring.ts',
    'e2e/errorreport.spec.ts',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  }
});

test('the glossary fixes the three words of the feature, and the dictionary uses them', () => {
  const glossary = read('docs/GLOSSARY.md');
  const row = (term: string): string => glossary.split('\n').find((line) => line.startsWith(`| ${term} |`)) ?? '';
  assert.match(row('Error report'), /\| foutmelding \| bugmelding \|/);
  assert.match(row('Steps (the trail)'), /\| stappen \| klikpad \|/);
  assert.match(row('Report (send an error report)'), /\| melden \| rapporteren \|/);
  assert.ok(S.errorReport.send.toLowerCase().startsWith('meld'), 'the button is the verb melden');
  assert.match(S.errorReport.stepsTitle, /stappen/);
  assert.match(S.errorReport.sent, /foutmelding/);
  const all = JSON.stringify(S.errorReport);
  assert.doesNotMatch(all, /bugmelding|klikpad|rapporteer/i, 'none of the words the glossary rules out');
});

test('the guide does not claim what was not done: it says nothing ran against the real GitHub or a real phone', () => {
  const text = subsection();
  assert.match(text, /\*\*Not verified\*\* \(nothing here ran against the real GitHub or a real phone\)/);
  assert.ok(text.includes('real iOS Safari error events'));
  assert.ok(text.includes('the real false-positive rate'));
});
