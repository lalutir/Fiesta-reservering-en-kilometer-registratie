// The naming policy of the trail of steps (public/tracelabels.js). A step may carry the name of a control only when that name is a
// sentence of the app (public/strings.js); everything else a control can be called is somebody's data and is never recorded.
// The policy is built from a dictionary, so these tests hand it a small one of their own, and then check the real one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_LITERAL_LETTERS, STATIC_MAX, buildPolicy, nameOf, plain } from '../public/tracelabels.js';
import { S } from '../public/strings.js';

const GAP = '…';

const dictionary = {
  nav: { book: 'Boeken', save: 'Rit opslaan' },
  long: 'Dit is een heel lange uitleg die geen naam van een knop is maar een zin die in de app staat en die veel te lang is voor een label.',
  empty: '',
  list: ['Eerste regel', 'Tweede regel'],
  // a template with gaps: the dynamic parts are what must never be recorded
  cancel: (name: string, when: string) => `Annuleer de reservering van ${name} om ${when}`,
  // a function that ignores its arguments is a static string in disguise
  fixed: (_name: string) => 'Altijd dezelfde tekst',
  // an identity would match any name at all
  identity: (name: string) => name,
  // so would a function with almost nothing of its own
  almost: (name: string) => `${name} ok`,
  thrower: (_name: string): string => {
    throw new Error('no');
  },
  numberOut: (n: number) => n as unknown as string,
  undefinedOut: (name: string) => `Hallo ${undefined} ${name}`,
};
const policy = buildPolicy(dictionary);

test('a static string of the dictionary is a label, a longer one is a sentence and not the name of a control', () => {
  assert.equal(policy.nameOf('Boeken'), 'Boeken');
  assert.equal(policy.nameOf('Rit opslaan'), 'Rit opslaan');
  assert.equal(policy.nameOf('Eerste regel'), 'Eerste regel', 'an array of strings is walked too');
  assert.equal(policy.nameOf('  Rit   opslaan \n'), 'Rit opslaan', 'white space is collapsed before comparing');
  assert.ok(dictionary.long.length > STATIC_MAX);
  assert.equal(policy.nameOf(dictionary.long), null);
  assert.equal(policy.nameOf(''), null);
  assert.equal(policy.nameOf(null), null);
  assert.equal(policy.nameOf(undefined), null);
});

test('a name that is not a sentence of the app is never recorded: a person, a note, an amount', () => {
  for (const name of ['Anna', 'Opmerking: bel Ben voor de sleutel', 'Anna 12,50', 'Rit opslaan en nog iets', 'boeken', 'Boeken!']) {
    assert.equal(policy.nameOf(name), null, name);
  }
});

test('a template is recorded as the template, never with what stood in its gaps', () => {
  const recorded = policy.nameOf('Annuleer de reservering van Anna om 14:00');
  assert.equal(recorded, `Annuleer de reservering van ${GAP} om ${GAP}`);
  assert.ok(!recorded?.includes('Anna'));
  assert.ok(!recorded?.includes('14:00'));
  assert.equal(policy.nameOf('Annuleer de reservering van Jan Willem van den Berg om morgenochtend'), `Annuleer de reservering van ${GAP} om ${GAP}`);
  assert.equal(policy.nameOf('Annuleer de reservering van Anna'), null, 'the whole template has to match');
  assert.equal(policy.nameOf('Daarna: Annuleer de reservering van Anna om 14:00'), null, 'and from the start');
  assert.equal(policy.nameOf(`Annuleer de reservering van ${'x'.repeat(500)} om 14:00`), null, 'a gap is no longer than a name that fits on a button');
});

test('a function that ignores its arguments, throws, returns no text or leaves almost nothing of its own is not a template', () => {
  assert.equal(policy.nameOf('Altijd dezelfde tekst'), null, 'a function that ignores its arguments is not a pattern (and its text is not a label either)');
  assert.equal(policy.nameOf('Anna'), null, 'an identity would match every name');
  assert.equal(policy.nameOf('Anna ok'), null, `fewer than ${MIN_LITERAL_LETTERS} letters of its own text`);
  assert.equal(policy.nameOf('Hallo undefined Anna'), null, 'a function that renders undefined into its text is no template');
  assert.equal(policy.templates.length, 1, 'only the one real template is kept');
});

test('templates are tried longest literal text first, so the most specific one names the control', () => {
  const two = buildPolicy({ a: (x: string) => `Open ${x} nu`, b: (x: string) => `Open de reservering van ${x} nu` });
  assert.equal(two.nameOf('Open de reservering van Anna nu'), `Open de reservering van ${GAP} nu`);
  assert.equal(two.nameOf('Open Anna nu'), `Open ${GAP} nu`);
});

test('the real dictionary: its buttons are named, a note or a person is not, and the dynamic part of a sentence never gets in', () => {
  assert.equal(nameOf(S.nav.reserve), 'Boeken');
  assert.equal(nameOf('Opmerking: de sleutel ligt bij de buren'), null);
  assert.equal(nameOf('Anna'), null);
  assert.equal(nameOf(plain(S.errorReport.send)), S.errorReport.send);
  // Every text the policy can return for a template holds no private-use sentinel and no digit that stood in a gap.
  const labels = buildPolicy(S);
  assert.ok(labels.labels.size > 300, `${labels.labels.size} labels`);
  assert.ok(labels.templates.length > 50, `${labels.templates.length} templates`);
  for (const t of labels.templates) {
    assert.doesNotMatch(t.text, new RegExp(`[${String.fromCodePoint(0xe000)}-${String.fromCodePoint(0xe004)}]`, 'u'));
    assert.ok(t.letters >= MIN_LITERAL_LETTERS);
  }
});

test('a template of the real dictionary whose name is typed by a person is recorded as the template (an example per kind)', () => {
  const sample = labelOfTemplateWithGaps();
  assert.ok(sample, 'the dictionary has a template with a gap in it');
  const [template, filled] = sample as [string, string];
  const recorded = nameOf(filled);
  assert.equal(recorded, template);
  assert.ok(!recorded?.includes('Zorro Zuidema'));
});

/** Find a function of S that takes a name, and what it says for 'Zorro Zuidema'. */
function labelOfTemplateWithGaps(): [string, string] | null {
  const policyOfS = buildPolicy(S);
  const walk = (node: unknown): [string, string] | null => {
    if (typeof node === 'function' && node.length === 1) {
      try {
        const filled = String(node('Zorro Zuidema'));
        const recorded = policyOfS.nameOf(filled);
        if (recorded !== null && recorded.includes(GAP) && filled.includes('Zorro Zuidema') && filled.length <= STATIC_MAX) return [recorded, filled];
      } catch {
        return null;
      }
    } else if (node !== null && typeof node === 'object') {
      for (const value of Object.values(node)) {
        const found = walk(value);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(S);
}

test('plain collapses white space and trims', () => {
  assert.equal(plain('  a \n\t b  '), 'a b');
});
