// What the person sees and what the app sends for the Feedback screen: the form, the counters, the same title and
// description rules as the server, the busy button, the thank-you with a link, a failure that keeps the typed text,
// the screen when the server has no link to GitHub, and the places that lead to it (Meer and the side rail).
//
// The real view code runs against the fake DOM, a stubbed fetch and a clock that stands still (test/fake-dom.ts). What
// the issue looks like is the server's job (test/feedback.test.ts, test/feedback-text.test.ts); layout at 390 and
// 320 px stays with the headless browser pass and e2e/feedback.spec.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { draftKey } from '../public/drafts.js';
import { PRIMARY, SECONDARY, placeOf, placesUnderMeer, titleOf } from '../public/nav.js';
import { S } from '../public/strings.js';
import {
  DESCRIPTION_MAX,
  TITLE_MAX,
  TITLE_MIN,
  codePointLength,
  counterText,
  hasReference,
  isGithubLink,
  readDescription,
  readTitle,
  render as renderFeedback,
} from '../public/views/feedback.js';
import { render as renderMore } from '../public/views/more.js';
import { DESCRIPTION_MAX as SERVER_DESCRIPTION_MAX, TITLE_MAX as SERVER_TITLE_MAX, TITLE_MIN as SERVER_TITLE_MIN, cleanDescription, cleanTitle, hasReference as serverHasReference } from '../src/feedback-text.ts';
import { ANNA, BEN, NOW, Reply, all, control, errorOf, fieldRow, hintOf, makeApp, one, refuse, submitForm, typeInto, until, win, withClient, type ApiStub, type Call, type FakeDom, type FakeElement, type Routes } from './fake-dom.ts';
import type { Json } from './helpers.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

const URL_OF_ISSUE = 'https://github.com/acme/car-app/issues/42';
const sentRoutes = (over: Routes = {}): Routes => ({ 'POST /api/feedback': () => new Reply({ number: 42, url: URL_OF_ISSUE }, 201), ...over });
const onApp = (feedback = true, me = ANNA) => makeApp(me, [ANNA, BEN], { feedback, lastScreen: 'agenda' });
const page = async (dom: FakeDom, app = onApp()): Promise<FakeElement> => dom.mount(await renderFeedback(app.app));
const typeRow = (p: unknown) => fieldRow(p, S.feedback.type);
const titleRow = (p: unknown) => fieldRow(p, S.feedback.titleLabel);
const descriptionRow = (p: unknown) => fieldRow(p, S.feedback.description);

function onlyWrite(api: ApiStub): Call {
  const writes = api.writes();
  assert.equal(writes.length, 1, `expected exactly one write, got ${JSON.stringify(writes.map((c) => `${c.method} ${c.path}`))}`);
  return writes[0] as Call;
}
const stored = (name: string, user = ANNA.id) => JSON.parse(localStorage.getItem(draftKey(user, name)) ?? 'null');

// ------------------------------------------------------------------ not set up

test('without a link to GitHub the screen says "niet ingesteld" and has no form', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom, api }) => {
    const p = await page(dom, onApp(false));
    assert.equal(one(p, 'h2').textContent, S.feedback.title);
    assert.ok(p.textContent.includes(S.feedback.notConfigured));
    assert.ok(p.textContent.includes(S.feedback.notConfiguredHint));
    assert.equal(one(p, '.empty .empty-title').textContent, S.feedback.notConfigured, 'the one sentence is the title of the empty state, the hint is its text');
    assert.equal(one(p, '.empty p').textContent, S.feedback.notConfiguredHint);
    assert.equal(all(p, 'form').length, 0);
    assert.equal(all(p, 'textarea').length, 0);
    assert.deepEqual(api.calls, [], 'nothing is asked or sent');
  }));

// ------------------------------------------------------------------ the form

test('the form has a kind, a title and a description with their labels, hints and counters, and says before sending that the text can be public', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const p = await page(dom);
    assert.equal(one(p, 'h2').textContent, S.feedback.title);
    const kind = control(typeRow(p));
    assert.equal(kind.tagName, 'select');
    assert.deepEqual(kind.querySelectorAll('option').map((o) => [o.value, o.textContent]), [['bug', S.feedback.types.bug], ['idea', S.feedback.types.idea]]);
    assert.equal(kind.value, 'bug');
    assert.equal(hintOf(typeRow(p)), S.feedback.typeHint.bug);
    assert.equal(control(titleRow(p)).tagName, 'input');
    assert.equal(control(descriptionRow(p)).tagName, 'textarea');
    assert.equal(hintOf(titleRow(p)), `${S.feedback.titleHint} ${S.feedback.counter(0, TITLE_MAX)}`);
    assert.equal(hintOf(descriptionRow(p)), `${S.feedback.descriptionHint} ${S.feedback.counter(0, DESCRIPTION_MAX)}`);
    // The notice sits in the form, before the button, and says nothing about the repository being public: it stays true when it is private.
    const form = one(p, 'form');
    const notice = one(form, '.feedback-notice');
    assert.equal(notice.textContent, S.feedback.notice);
    assert.ok(!/openbaar$/.test(S.feedback.notice) || /kunnen/.test(S.feedback.notice), 'neutral wording');
    const children = form.descendants();
    assert.ok(children.indexOf(notice) < children.indexOf(one(form, 'button[type="submit"]')), 'the notice comes before the button');
    assert.equal(one(form, 'button[type="submit"]').textContent, S.feedback.send);
    assert.equal(all(p, '.restored').length, 0, 'a fresh form has nothing to restore');
    // Every field has a label that points at it, and every hint is what the control is described by.
    for (const row of [typeRow(p), titleRow(p), descriptionRow(p)]) {
      const c = control(row);
      const label = one(row, 'label');
      assert.equal(label.getAttribute('for'), c.id);
      assert.ok((c.getAttribute('aria-describedby') ?? '').includes(`${c.id}-hint`), 'the hint is part of the description');
    }
  }));

test('the counter counts characters the way a person does (an emoji is one) and says by how many a text is too long', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const p = await page(dom);
    await typeInto(control(titleRow(p)), 'Ruitenwissers \u{1F697}\u{1F697}');
    assert.equal(hintOf(titleRow(p)), `${S.feedback.titleHint} ${S.feedback.counter(16, TITLE_MAX)}`, '13 letters, a space and 2 emoji');
    await typeInto(control(titleRow(p)), 'x'.repeat(125));
    assert.equal(hintOf(titleRow(p)), `${S.feedback.titleHint} ${S.feedback.counterOver(125, TITLE_MAX, 5)}`);
    await typeInto(control(descriptionRow(p)), '\u{1F697}'.repeat(5001));
    assert.equal(hintOf(descriptionRow(p)), `${S.feedback.descriptionHint} ${S.feedback.counterOver(5001, DESCRIPTION_MAX, 1)}`, '5001 emoji are 10002 UTF-16 units but 5001 characters');
    await typeInto(control(descriptionRow(p)), '   spaced   \n');
    assert.equal(hintOf(descriptionRow(p)), `${S.feedback.descriptionHint} ${S.feedback.counter(6, DESCRIPTION_MAX)}`, 'counted the way the server will read it: trimmed');
    // The line under the kind follows the choice.
    const kind = control(typeRow(p));
    kind.value = 'idea';
    await kind.fire('change');
    assert.equal(hintOf(typeRow(p)), S.feedback.typeHint.idea);
    kind.value = 'bug';
    await kind.fire('input');
    assert.equal(hintOf(typeRow(p)), S.feedback.typeHint.bug);
    assert.equal(counterText(3, 5), S.feedback.counter(3, 5));
    assert.equal(counterText(7, 5), S.feedback.counterOver(7, 5, 2));
  }));

test('a mistake is shown on its field before anything is sent, focus goes to the first wrong field, and the form is not reset', () =>
  withClient({ now: NOW, routes: sentRoutes() }, async ({ dom, api }) => {
    const p = await page(dom);
    await submitForm(p);
    assert.equal(errorOf(titleRow(p)), S.fieldErrors.required);
    assert.equal(errorOf(descriptionRow(p)), S.fieldErrors.required);
    assert.equal(control(titleRow(p)).getAttribute('aria-invalid'), 'true');
    assert.equal(dom.focused(), control(titleRow(p)), 'focus is on the first field that is wrong');
    await typeInto(control(titleRow(p)), 'ab');
    await typeInto(control(descriptionRow(p)), 'Genoeg tekst');
    await submitForm(p);
    assert.equal(errorOf(titleRow(p)), S.fieldErrors.too_short);
    assert.equal(errorOf(descriptionRow(p)), '', 'the error of the other field is gone');
    await typeInto(control(titleRow(p)), 'Zie #12 hierover');
    await submitForm(p);
    assert.equal(errorOf(titleRow(p)), S.fieldErrors.has_reference);
    await typeInto(control(titleRow(p)), 'Goed genoeg');
    await typeInto(control(descriptionRow(p)), '​  \n');
    await submitForm(p);
    assert.equal(errorOf(titleRow(p)), '');
    assert.equal(errorOf(descriptionRow(p)), S.fieldErrors.required);
    assert.equal(control(titleRow(p)).value, 'Goed genoeg', 'what was typed stays');
    assert.deepEqual(api.calls, [], 'nothing was sent for any of these');
  }));

test('the counter is a line of its own under the hint, and over the limit it is marked as well as worded', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const p = await page(dom);
    const counter = () => one(titleRow(p), 'small.hint .counter');
    assert.equal(counter().textContent, S.feedback.counter(0, TITLE_MAX));
    assert.equal(counter().classList.contains('over'), false);
    assert.equal(hintOf(titleRow(p)), `${S.feedback.titleHint} ${S.feedback.counter(0, TITLE_MAX)}`, 'one hint, which the field is described by: the hint and then the counter');
    await typeInto(control(titleRow(p)), 'x'.repeat(125));
    assert.equal(counter().textContent, S.feedback.counterOver(125, TITLE_MAX, 5), 'the words say by how many');
    assert.equal(counter().classList.contains('over'), true, 'and it is marked, so it stands out');
    await typeInto(control(titleRow(p)), 'x'.repeat(120));
    assert.equal(counter().classList.contains('over'), false, 'exactly at the limit is fine');
    assert.equal(all(titleRow(p), 'small.hint').length, 1);
    await typeInto(control(descriptionRow(p)), 'y'.repeat(5001));
    assert.equal(one(descriptionRow(p), 'small.hint .counter').classList.contains('over'), true);
    const css = readSource('public/style.css');
    assert.match(css, /\.feedback-view \.counter\s*\{[^}]*display:\s*block/, 'a line of its own: it no longer wraps in the middle of the sentence');
    assert.match(css, /\.feedback-view \.counter\.over\s*\{[^}]*color:\s*var\(--danger\)/);
  }));

test('a mistake that was pointed out goes away as soon as its field is touched, and the other field keeps its own', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const p = await page(dom);
    await submitForm(p);
    assert.equal(errorOf(titleRow(p)), S.fieldErrors.required);
    assert.equal(errorOf(descriptionRow(p)), S.fieldErrors.required);
    await typeInto(control(titleRow(p)), 'Een titel');
    assert.equal(errorOf(titleRow(p)), '', 'no red "Verplicht." next to a filled field');
    assert.notEqual(control(titleRow(p)).getAttribute('aria-invalid'), 'true');
    assert.equal(titleRow(p).classList.contains('invalid'), false);
    assert.equal(errorOf(descriptionRow(p)), S.fieldErrors.required, 'the field that was not touched still says what is wrong');
    assert.equal(control(descriptionRow(p)).getAttribute('aria-invalid'), 'true');
    await typeInto(control(descriptionRow(p)), 'Een tekst');
    assert.equal(errorOf(descriptionRow(p)), '');
  }));

test('Enter in the title moves on to the description and never sends: only the button sends a report that is public', () =>
  withClient({ now: NOW, routes: sentRoutes() }, async ({ dom, api }) => {
    const p = await page(dom);
    const title = control(titleRow(p));
    assert.equal(title.getAttribute('enterkeyhint'), 'next', 'the phone keyboard says "next", not "go"');
    await typeInto(title, 'Klaar met typen');
    await typeInto(control(descriptionRow(p)), 'De beschrijving was al ingevuld');
    title.focus();
    const enter = await title.fire('keydown', { key: 'Enter' });
    assert.equal(enter['defaultPrevented'], true, 'the browser does not submit the form');
    assert.equal(dom.focused(), control(descriptionRow(p)));
    const other = await title.fire('keydown', { key: 'a' });
    assert.equal(other['defaultPrevented'], false, 'other keys are left alone');
    const composing = await title.fire('keydown', { key: 'Enter', isComposing: true });
    assert.equal(composing['defaultPrevented'], false, 'Enter that confirms a composed character (an IME) is left alone');
    assert.deepEqual(api.calls, [], 'nothing was sent');
  }));

test('after a send that worked the thank-you takes focus (and with it the screen), because the button was at the bottom of a long form', () =>
  withClient({ now: NOW, routes: sentRoutes() }, async ({ dom }) => {
    const app = onApp();
    const p = await page(dom, app);
    await typeInto(control(titleRow(p)), 'Een titel');
    await typeInto(control(descriptionRow(p)), 'Een tekst');
    one(p, 'button[type="submit"]').focus();
    await submitForm(p);
    await until(() => app.toasts.length === 1, 'the thank-you');
    const result = one(p, '.feedback-result');
    assert.equal(result.getAttribute('tabindex'), '-1', 'focusable by the script, not a stop in the tab order');
    assert.equal(dom.focused(), result, 'focus is on the thank-you: it is in view, and a screen reader starts there');
    assert.match(readSource('public/style.css'), /\.feedback-result\s*\{[^}]*scroll-margin-top/, 'and the sticky top bar does not cover it');
  }));

test('the thank-you of the last send goes away when the next report is started, so it is never read as the answer to a new text', () =>
  withClient({ now: NOW, routes: sentRoutes() }, async ({ dom }) => {
    const app = onApp();
    const p = await page(dom, app);
    await typeInto(control(titleRow(p)), 'Een titel');
    await typeInto(control(descriptionRow(p)), 'Een tekst');
    await submitForm(p);
    await until(() => app.toasts.length === 1, 'the thank-you');
    assert.equal(one(p, '.feedback-result').hidden, false);
    await typeInto(control(titleRow(p)), 'Nog een titel');
    assert.equal(one(p, '.feedback-result').hidden, true, 'the old answer is gone as soon as a new text is started');
    await submitForm(p);
    assert.equal(one(p, '.feedback-result').hidden, true, 'a refusal on the screen does not bring it back');
  }));

test('a failure that names no field gives the button focus back (a button that is disabled while it sends loses it)', () =>
  withClient({ now: NOW, routes: { 'POST /api/feedback': () => refuse(502, 'feedback_unavailable') } }, async ({ dom }) => {
    const p = await page(dom);
    const submit = one(p, 'button[type="submit"]');
    // Like the browser: a button that becomes disabled while it has focus loses it, and the page falls back to <body>.
    let disabled = false;
    Object.defineProperty(submit, 'disabled', {
      configurable: true,
      get: () => disabled,
      set: (value: boolean) => {
        disabled = value;
        if (value && dom.focused() === submit) submit.blur();
      },
    });
    await typeInto(control(titleRow(p)), 'Een titel');
    await typeInto(control(descriptionRow(p)), 'Een tekst');
    submit.focus();
    await submitForm(p);
    await until(() => !one(p, 'p.form-error').hidden, 'the error');
    assert.equal(submit.disabled, false);
    assert.equal(dom.focused(), submit, 'ready for another try, with the keyboard where it was');
    assert.equal(one(p, '.feedback-result').hidden, true);
  }));

test('what a member reads when a send fails says what to do and that the text is kept, and has no words only the admin knows', () => {
  const retryable = ['feedback_github_denied', 'feedback_github_busy', 'feedback_repo_unavailable', 'feedback_unavailable', 'feedback_hour_limit', 'feedback_day_limit'];
  for (const code of retryable) {
    const text = (S.errors as Record<string, string>)[code] as string;
    assert.ok(text.includes('Je tekst staat nog in het formulier.'), `${code} says the text is kept`);
    assert.doesNotMatch(text, /token|opslagplaats|repository/i, `${code} has no words only the admin knows`);
  }
  assert.match(S.errors.feedback_rejected, /Pas je tekst aan/, 'a refusal of the text itself says to change it');
});

// ------------------------------------------------------------------ the rules are the server's rules

test('the title and description rules of the screen are the rules of the server, on a sample set', () => {
  assert.equal(TITLE_MIN, SERVER_TITLE_MIN);
  assert.equal(TITLE_MAX, SERVER_TITLE_MAX);
  assert.equal(DESCRIPTION_MAX, SERVER_DESCRIPTION_MAX);
  const titles = [
    '', ' ', 'ab', 'abc', 'a b', '  Wipers   squeak ', 'a'.repeat(120), 'a'.repeat(121), '\u{1F697}'.repeat(120), '\u{1F697}'.repeat(121),
    'Tab\tand\nnewline', 'zero​width', 'bidi‮flip', 'sep arator', 'lone\uD800surrogate', 'nbsp here', 'é composed',
    '@octocat', 'thanks @octocat', 'mail a@b.com', 'a @ b', 'see #12', 'issue #', 'GH-12', 'gh-7 is it', 'ghost', 'owner/repo#1', 'C# is fine', '​', 'ㅤㅤ',
  ];
  for (const t of titles) {
    const mine = readTitle(t);
    const theirs = cleanTitle(t);
    assert.equal(mine.ok, theirs.ok && !serverHasReference(theirs.value), JSON.stringify(t));
    if (mine.ok && theirs.ok) assert.equal(mine.value, theirs.value, JSON.stringify(t));
    if (!mine.ok) assert.equal(mine.code, theirs.ok ? 'has_reference' : theirs.code, JSON.stringify(t));
    assert.equal(hasReference(t), serverHasReference(t), `reference: ${JSON.stringify(t)}`);
    assert.equal(codePointLength(t), [...t].length);
  }
  const descriptions = [
    '', '  \n\t', 'a', 'Line one\r\nline two', 'one\rtwo', 'tab\tkept', 'x'.repeat(5000), 'x'.repeat(5001), '\u{1F697}'.repeat(5000), '\u{1F697}'.repeat(5001),
    'hidden​‮⁦chars', 'nul\u0000byte', 'sep a b', 'lone\uDC00', '```\n## Context\n```', '@octocat #12 [x](https://e.example)', '\u0085next', 'é',
  ];
  for (const d of descriptions) {
    const mine = readDescription(d);
    const theirs = cleanDescription(d);
    assert.deepEqual(mine, theirs, JSON.stringify(d.slice(0, 30)));
  }
});

test('only an address on github.com is made a link', () => {
  assert.equal(isGithubLink(URL_OF_ISSUE), true);
  for (const bad of ['http://github.com/a/b/issues/1', 'https://evil.example/https://github.com/a', 'https://github.com.evil.example/a', 'javascript:alert(1)', 'https://github.com/a b', 'https://github.com/', '', null, undefined, 42, { href: URL_OF_ISSUE }]) {
    assert.equal(isGithubLink(bad), false, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ sending

test('sending posts the kind, the title and the description as typed plus the screen the person came from, then thanks them with a link and empties the form and the unsent input', () =>
  withClient({ now: NOW, routes: sentRoutes() }, async ({ dom, api }) => {
    const opened: unknown[][] = [];
    win()['open'] = (...args: unknown[]) => void opened.push(args);
    const app = onApp();
    const p = await page(dom, app);
    const kind = control(typeRow(p));
    kind.value = 'idea';
    await kind.fire('change');
    await typeInto(control(titleRow(p)), '  Donkere modus  ');
    await typeInto(control(descriptionRow(p)), 'Graag een donkere modus.\nMet een schakelaar.');
    assert.ok(stored('feedback'), 'while it is typed it is kept');
    await submitForm(p);
    await until(() => app.toasts.length === 1, 'the thank-you');

    const call = onlyWrite(api);
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/feedback');
    assert.deepEqual(call.body, { type: 'idea', title: '  Donkere modus  ', description: 'Graag een donkere modus.\nMet een schakelaar.', screen: 'agenda' }, 'the server cleans and counts; the screen is where the person came from');

    assert.equal(app.toasts[0]?.message, S.feedback.sent);
    assert.equal(app.toasts[0]?.isError, false);
    assert.equal(app.toasts[0]?.action?.label, S.feedback.view);
    app.toasts[0]?.action?.run();
    assert.deepEqual(opened, [[URL_OF_ISSUE, '_blank', 'noopener,noreferrer']]);

    const result = one(p, '.feedback-result');
    assert.equal(result.hidden, false);
    assert.ok(result.textContent.includes(S.feedback.sent));
    const link = one(result, 'a');
    assert.equal(link.getAttribute('href'), URL_OF_ISSUE);
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(link.textContent, S.feedback.view);

    assert.equal(control(titleRow(p)).value, '');
    assert.equal(control(descriptionRow(p)).value, '');
    assert.equal(control(typeRow(p)).value, 'bug', 'back to the starting kind');
    assert.equal(hintOf(titleRow(p)), `${S.feedback.titleHint} ${S.feedback.counter(0, TITLE_MAX)}`, 'and the counters start again');
    assert.equal(localStorage.getItem(draftKey(ANNA.id, 'feedback')), null, 'the unsent input is gone: the text has left');
    assert.equal(one(p, 'button[type="submit"]').disabled, false);
    assert.equal(one(p, 'button[type="submit"]').textContent, S.feedback.send);
  }));

test('a repeated send says it was already sent, and a link that is not on github.com is never shown', () => {
  let answer: Reply = new Reply({ number: 42, url: URL_OF_ISSUE, duplicate: true }, 200);
  return withClient({ now: NOW, routes: { 'POST /api/feedback': () => answer } }, async ({ dom }) => {
    const app = onApp();
    const p = await page(dom, app);
    await typeInto(control(titleRow(p)), 'Dezelfde titel');
    await typeInto(control(descriptionRow(p)), 'Dezelfde tekst');
    await submitForm(p);
    await until(() => app.toasts.length === 1, 'the answer');
    assert.equal(app.toasts[0]?.message, S.feedback.sentAgain);
    assert.equal(one(p, '.feedback-result a').getAttribute('href'), URL_OF_ISSUE);

    answer = new Reply({ number: 43, url: 'https://evil.example/phish' }, 201);
    await typeInto(control(titleRow(p)), 'Een andere titel');
    await typeInto(control(descriptionRow(p)), 'Een andere tekst');
    await submitForm(p);
    await until(() => app.toasts.length === 2, 'the second answer');
    assert.equal(app.toasts[1]?.message, S.feedback.sent);
    assert.equal(app.toasts[1]?.action, undefined, 'no button that opens it');
    assert.equal(all(one(p, '.feedback-result'), 'a').length, 0, 'and no link');
  });
});

/** Many turns of the event loop (setTimeout is mocked by the fake DOM, setImmediate is not): whatever a handler started has gone as far as it goes. */
const turns = async (n = 50): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

test('while it is sending the button is busy and cannot be pressed again, and it comes back afterwards', () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return withClient({ now: NOW, routes: {} }, async ({ dom, api }) => {
    // A request that waits for the test: GitHub is slow.
    const real = (globalThis as Json)['fetch'] as (url: string, init?: Json) => Promise<unknown>;
    (globalThis as Json)['fetch'] = async (url: string, init?: Json) => {
      if (url.endsWith('/api/feedback')) {
        api.calls.push({ method: 'POST', path: '/api/feedback', query: '', body: JSON.parse(init?.['body'] as string) });
        await gate;
        return new Response(JSON.stringify({ number: 42, url: URL_OF_ISSUE }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      return real(url, init);
    };
    const app = onApp();
    const p = await page(dom, app);
    await typeInto(control(titleRow(p)), 'Langzaam antwoord');
    await typeInto(control(descriptionRow(p)), 'GitHub is traag');
    const sending = submitForm(p);
    const submit = one(p, 'button[type="submit"]');
    await until(() => submit.disabled, 'the busy button');
    assert.equal(submit.textContent, S.feedback.sending);
    const posts = (): number => api.calls.filter((c) => c.path === '/api/feedback').length;
    // Not awaited: without the guard this second send would wait for the same gate, and the test would hang instead of failing.
    const again = submitForm(p);
    // A second send needs a few more turns of the event loop before its request is made: give it every chance, then look.
    await turns();
    assert.equal(posts(), 1, 'a second submit (Enter in a field) while the first is on its way sends nothing');
    release();
    await sending;
    await again;
    await until(() => !submit.disabled, 'the button to come back');
    assert.equal(submit.textContent, S.feedback.send);
    await turns();
    assert.equal(posts(), 1, 'and still only one send after the answer came: a public report is never made twice by a double tap');
  });
});

// ------------------------------------------------------------------ failing

test('a failure at GitHub says so in Dutch, keeps everything that was typed (also after leaving and returning) and lets the person press the button again', () => {
  let answer: Reply = refuse(502, 'feedback_github_denied');
  return withClient({ now: NOW, routes: { 'POST /api/feedback': () => answer } }, async ({ dom, api }) => {
    const app = onApp();
    const p = await page(dom, app);
    const kind = control(typeRow(p));
    kind.value = 'idea';
    await kind.fire('change');
    await typeInto(control(titleRow(p)), 'Een idee voor later');
    await typeInto(control(descriptionRow(p)), 'Hier staat een heel verhaal.');
    await submitForm(p);
    const error = one(p, 'p.form-error');
    await until(() => !error.hidden, 'the error');
    assert.equal(error.textContent, S.errors.feedback_github_denied);
    assert.equal(error.getAttribute('role'), 'alert');
    assert.equal(control(titleRow(p)).value, 'Een idee voor later');
    assert.equal(control(descriptionRow(p)).value, 'Hier staat een heel verhaal.');
    assert.equal(control(typeRow(p)).value, 'idea');
    assert.deepEqual(app.toasts, [], 'a failure is not announced as a thank-you');
    assert.equal(one(p, '.feedback-result').hidden, true);
    const submit = one(p, 'button[type="submit"]');
    assert.equal(submit.disabled, false, 'usable again');
    assert.equal(submit.textContent, S.feedback.send);
    assert.deepEqual(Object.keys(stored('feedback').values).sort(), ['description', 'title', 'type'], 'and kept as unsent input');

    // Leave and come back: it is still there, with the line that says so.
    dom.body.replaceChildren();
    const again = await page(dom, app);
    assert.equal(control(titleRow(again)).value, 'Een idee voor later');
    assert.equal(control(descriptionRow(again)).value, 'Hier staat een heel verhaal.');
    assert.equal(one(again, '.restored span').textContent, S.ui.unsaved);

    // The same words again once it works: one more request, and now it is over.
    answer = new Reply({ number: 9, url: URL_OF_ISSUE }, 201);
    await submitForm(again);
    await until(() => app.toasts.length === 1, 'the thank-you');
    assert.equal(api.writes().length, 2);
    assert.equal(localStorage.getItem(draftKey(ANNA.id, 'feedback')), null);
    assert.equal(control(titleRow(again)).value, '');
  });
});

test('every refusal of the server has its own Dutch sentence on screen', async () => {
  const seen = new Set<string>();
  for (const code of ['feedback_not_configured', 'feedback_github_denied', 'feedback_github_busy', 'feedback_repo_unavailable', 'feedback_rejected', 'feedback_unavailable', 'feedback_hour_limit', 'feedback_day_limit']) {
    await withClientAnswer(code, async (text) => {
      assert.equal(text, (S.errors as Record<string, string>)[code], code);
      assert.ok(!seen.has(text), `${code} has a sentence of its own`);
      seen.add(text);
    });
  }
});

/** Send once against a server that refuses with this code; hand back the sentence the form shows. */
async function withClientAnswer(code: string, check: (text: string) => Promise<void>): Promise<void> {
  const status = code.endsWith('_limit') ? 429 : code === 'feedback_not_configured' ? 503 : 502;
  await withClient({ now: NOW, routes: { 'POST /api/feedback': () => refuse(status, code) } }, async ({ dom }) => {
    const p = await page(dom);
    await typeInto(control(titleRow(p)), 'Een titel');
    await typeInto(control(descriptionRow(p)), 'Een beschrijving');
    await submitForm(p);
    const error = one(p, 'p.form-error');
    await until(() => !error.hidden, `the sentence for ${code}`);
    await check(error.textContent);
  });
}

test('a field the server refuses is shown on that field, with the typed text kept', () =>
  withClient({ now: NOW, routes: { 'POST /api/feedback': () => refuse(422, 'validation_failed', { fields: { title: 'has_reference', description: 'too_long' } }) } }, async ({ dom }) => {
    const p = await page(dom);
    // Something the screen does not know is wrong: a rule that is newer on the server than in this copy of the app.
    await typeInto(control(titleRow(p)), 'Eerlijke titel');
    await typeInto(control(descriptionRow(p)), 'Een tekst');
    await submitForm(p);
    await until(() => errorOf(titleRow(p)) !== '', 'the field errors');
    assert.equal(errorOf(titleRow(p)), S.fieldErrors.has_reference);
    assert.equal(errorOf(descriptionRow(p)), S.fieldErrors.too_long);
    assert.equal(control(titleRow(p)).value, 'Eerlijke titel');
    assert.equal(dom.focused(), control(titleRow(p)));
  }));

// ------------------------------------------------------------------ who sees what, and how to get there

test('the form is for the person who is signed in: another person on the same phone starts empty', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const first = await page(dom, onApp(true, ANNA));
    await typeInto(control(titleRow(first)), 'Van Anna');
    assert.ok(stored('feedback', ANNA.id));
    dom.body.replaceChildren();
    const other = await page(dom, onApp(true, BEN));
    assert.equal(control(titleRow(other)).value, '', 'Ben does not see what Anna typed');
    assert.equal(all(other, '.restored').length, 0);
  }));

test('Feedback is a place under Meer, only where the server can send it, and Meer lists it with its own line', () => {
  const rows = (feedback: boolean): string[] => placesUnderMeer({ feedback }).map((p) => p.name);
  assert.ok(rows(true).includes('feedback'));
  assert.ok(!rows(false).includes('feedback'), 'hidden when the server has no link to GitHub');
  assert.ok(SECONDARY.some((s) => s.name === 'feedback'));
  assert.equal(PRIMARY.some((s) => s.name === 'feedback'), false, 'it is not one of the five places of the bar');
  assert.equal(placeOf('feedback'), 'more');
  assert.equal(titleOf('feedback'), S.nav.feedback);
  assert.equal(S.nav.feedback, S.feedback.title);

  return withClient({ now: NOW, routes: { 'GET /api/inbox': () => ({ incoming: [], outgoing: [], incomingCount: 0 }) } }, async ({ dom }) => {
    const on = dom.mount(await renderMore(makeApp(ANNA, [ANNA], { feedback: true }).app));
    const link = all(on, 'a').find((a) => a.getAttribute('href') === '#/feedback');
    assert.ok(link, 'a row that leads to the screen');
    assert.ok(link.textContent.includes(S.nav.feedback));
    assert.ok(link.textContent.includes(S.more.sub.feedback));
    dom.body.replaceChildren();
    const off = dom.mount(await renderMore(makeApp(ANNA, [ANNA], { feedback: false }).app));
    assert.equal(all(off, 'a').some((a) => a.getAttribute('href') === '#/feedback'), false);
  });
});

test('the screen is registered in the shell: a route, a title, and the screen the person was on is remembered for the issue', () => {
  const app = readSource('public/app.js');
  assert.match(app, /import \* as feedback from '\.\/views\/feedback\.js'/);
  assert.match(app, /\bfeedback\b[^\n]*\n?/);
  assert.match(app, /VIEWS = \{[^}]*\bfeedback\b/s, 'a route');
  assert.match(app, /lastScreen/, 'the shell keeps the last screen');
  assert.match(app, /name !== 'more' && [^\n]*name !== 'feedback'|!== 'feedback'/, 'but not Meer or Feedback themselves');
  const api = readSource('public/api.js');
  assert.match(api, /feedback\??: boolean/);
  assert.match(api, /lastScreen/);
});

test('the screen is part of the offline shell, the page is not a place for a background refresh, and it holds no innerHTML', () => {
  assert.match(readSource('public/sw.js'), /'\/views\/feedback\.js'/);
  const source = readSource('public/views/feedback.js');
  assert.match(source, /export const live = false/);
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|\bconfirm\(|\balert\(/);
  assert.ok(!/fetch\(/.test(source), 'it only talks to the app\'s own API, through api.js');
  assert.ok(!/api\.github\.com/.test(source), 'and never to GitHub itself');
});
