// The sheet "Er ging iets mis" (public/errorsheet.js): it shows exactly what is sent, a step that is left out is absent from what
// is posted, the note has a counter and a limit, a failed send keeps the report for a retry, and one press posts once.
// The real sheet runs against the fake DOM; the problem is a fixture and the send is a stub that the test controls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../public/api.js';
import { h } from '../public/dom.js';
import { buildPayload, type Problem } from '../public/errorreport.js';
import { NOTE_MAX, agoText, showReportSheet, stepText } from '../public/errorsheet.js';
import { S } from '../public/strings.js';
import { NOW, all, byText, doc, one, until, withClient, type FakeDom, type FakeElement } from './fake-dom.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const problem = (over: Partial<Problem> = {}): Problem =>
  ({
    kind: 'error',
    key: 'k',
    screen: 'usage',
    error: { name: 'TypeError', message: 'x is not a function', frames: [{ file: 'views/usage.js', fn: 'render' }, { file: 'app.js', fn: 'run' }] },
    steps: [
      { t: 120, kind: 'route', text: 'agenda' },
      { t: 42, kind: 'tap', text: 'Boeken' },
      { t: 9, kind: 'field', text: 'textbox on usage' },
      { t: 1, kind: 'api', text: '', api: { method: 'POST', path: '/api/usage', status: 200, requestId: '0123456789ab', ms: 31 } },
    ],
    context: { viewport: 'phone', standalone: true, online: true, cache: 'car-static-v14' },
    seen: 1,
    ...over,
  }) as Problem;

interface Opened {
  dom: FakeDom;
  dialog: FakeElement;
  posted: object[];
  /** Make the next send fail with this error; with nothing, sends succeed. */
  failWith: (err: unknown) => void;
  /** Hold the send until released. */
  hold: () => () => void;
  notes: Array<{ omitted: number[]; note: string }>;
}

async function opened(p: Problem, fn: (o: Opened) => Promise<void>): Promise<void> {
  await withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const posted: object[] = [];
    const notes: Opened['notes'] = [];
    let failure: unknown = null;
    let gate: Promise<void> | null = null;
    const o: Opened = {
      dom,
      dialog: undefined as unknown as FakeElement,
      posted,
      notes,
      failWith: (err) => void (failure = err),
      hold: () => {
        let release = () => {};
        gate = new Promise<void>((resolve) => void (release = resolve));
        return release;
      },
    };
    showReportSheet({
      problem: p,
      payloadOf: (omitted, note) => {
        notes.push({ omitted: [...omitted], note });
        return buildPayload(p, omitted, note);
      },
      send: async (payload) => {
        posted.push(payload);
        if (gate) await gate;
        if (failure) throw failure;
      },
    });
    o.dialog = dom.dialogs[0] as FakeElement;
    await fn(o);
    closeIfOpen(dom);
  });
}

const closeIfOpen = (dom: FakeDom) => dom.body.querySelectorAll('dialog').forEach((d) => d.close());
const sendButton = (d: FakeElement) => byText(d, 'button', S.errorReport.send);
const omitButtons = (d: FakeElement) => all(d, '.error-step button');

test('the sheet has a title, says what happened in a sentence of its own, and holds the steps, the details, the context and the note', () =>
  opened(problem(), async ({ dialog }) => {
    const E = S.errorReport;
    assert.equal(one(dialog, '.sheet-title').textContent, E.title);
    assert.equal(one(dialog, '.error-what').textContent, E.what.error);
    const headings = all(dialog, 'h3').map((h) => h.textContent);
    assert.deepEqual(headings, [E.stepsTitle, E.detailsTitle, E.contextTitle]);
    assert.ok(dialog.textContent.includes(E.intro));
    assert.ok(dialog.textContent.includes(E.serverAdds), 'it says what the server adds on its own');
    assert.equal(all(dialog, 'textarea').length, 1);
    assert.ok(dialog.textContent.includes(E.notice), 'and that the report is public, before sending');
    assert.equal(byText(dialog, 'button', E.notNow).textContent, E.notNow);
  }));

test('every step is a numbered list item with its time and text, exactly as it will be sent', () =>
  opened(problem(), async ({ dialog }) => {
    const p = problem();
    assert.equal(all(dialog, 'ol.error-steps').length, 1);
    const items = all(dialog, '.error-step');
    assert.equal(items.length, p.steps.length);
    p.steps.forEach((step, i) => {
      const item = items[i] as FakeElement;
      assert.equal(one(item, '.step-text').textContent, stepText(step));
      assert.equal(one(item, '.step-time').textContent, agoText(step.t));
    });
    assert.equal(stepText(p.steps[1] as never), `${S.errorReport.stepKinds.tap}: Boeken`);
    assert.equal(stepText(p.steps[3] as never), `${S.errorReport.stepKinds.api}: POST /api/usage → 200 (31 ms)`);
    assert.equal(agoText(0), S.errorReport.agoNow);
    assert.equal(agoText(42), '42 s eerder');
    assert.equal(agoText(125), '2 min 5 s eerder');
    assert.equal(one(dialog, '.hint[role="status"]').textContent, S.errorReport.stepsLeft(4));
  }));

test('the public line comes before the long list, the count of steps stands above it, and the list keeps its role', () =>
  opened(problem(), async ({ dialog }) => {
    const E = S.errorReport;
    const text = dialog.textContent;
    assert.ok(text.indexOf(E.notice) < text.indexOf(E.stepsTitle), 'the person reads that the report is public before they scroll past the steps');
    const count = one(dialog, '.hint[role="status"]');
    const list = one(dialog, 'ol.error-steps');
    const order = all(dialog, '.hint[role="status"], ol.error-steps');
    assert.deepEqual(order, [count, list], 'the count is above the list');
    assert.equal(list.getAttribute('role'), 'list', 'a list whose markers are drawn by the stylesheet stays a list for a screen reader');
    assert.equal(all(dialog, '.sheet-foot .feedback-notice').length, 0);
  }));

test('the technical details and the context are what the payload holds, and nothing in the sheet is something that is not sent', () =>
  opened(problem(), async ({ dialog }) => {
    const text = dialog.textContent;
    for (const shown of ['TypeError', 'x is not a function', 'views/usage.js (render)', 'app.js (run)', 'car-static-v14', S.errorReport.device.phone, S.errorReport.installed.yes, S.errorReport.connected.yes, 'Ritten']) {
      assert.ok(text.includes(shown), shown);
    }
  }));

test('an API problem shows the call, its status and the request id', () =>
  opened(problem({ kind: 'api', error: undefined as never, api: { method: 'GET', path: '/api/fuel', status: 500, requestId: 'abcdefabcdef', ms: 8 }, seen: 3 }), async ({ dialog }) => {
    const text = dialog.textContent;
    for (const shown of ['GET /api/fuel', '500', 'abcdefabcdef', S.errorReport.what.api, S.errorReport.detail.seen]) assert.ok(text.includes(shown), shown);
  }));

test('a step can be left out: it is struck and flagged in words, the count follows, and it is absent from what is posted; it can be taken back', () =>
  opened(problem(), async ({ dialog, posted, notes }) => {
    const [first, second] = omitButtons(dialog) as [FakeElement, FakeElement];
    assert.equal(first.textContent, S.errorReport.omit);
    assert.ok((first.getAttribute('aria-label') ?? '').startsWith(S.errorReport.omit), 'the accessible name starts with the visible text');
    await second.fire('click');
    const item = second.parent as FakeElement;
    assert.ok(item.className.includes('omitted'));
    assert.equal(one(item, '.step-flag').hidden, false);
    assert.equal(one(item, '.step-flag').textContent, S.errorReport.omitted);
    assert.equal(second.textContent, S.errorReport.keep);
    assert.ok((second.getAttribute('aria-label') ?? '').startsWith(S.errorReport.keep));
    assert.equal(second.getAttribute('aria-pressed'), null, 'the state is in the name, not in aria-pressed on top of it (it would be read twice)');
    assert.equal(one(dialog, '.hint[role="status"]').textContent, S.errorReport.stepsLeft(3));
    await sendButton(dialog).fire('click');
    await until(() => posted.length === 1, 'the post');
    const body = posted[0] as { steps: Array<{ kind: string; text?: string }> };
    assert.deepEqual(notes[0]?.omitted, [1]);
    assert.equal(body.steps.length, 3);
    assert.ok(!body.steps.some((s) => s.text === 'Boeken'), 'the step that was left out is not in the request');
    await until(() => dialog.open === false, 'the sheet to close');
  }));

test('a step that was left out can be taken back before sending', () =>
  opened(problem(), async ({ dialog, posted }) => {
    const second = omitButtons(dialog)[1] as FakeElement;
    await second.fire('click');
    await second.fire('click');
    assert.equal(second.textContent, S.errorReport.omit);
    assert.equal(second.getAttribute('aria-pressed'), null);
    assert.equal(second.getAttribute('aria-label'), S.errorReport.omitName(2, stepText(problem().steps[1] as never)), 'and its name is the one of a step that is sent again');
    assert.equal(one(dialog, '.hint[role="status"]').textContent, S.errorReport.stepsLeft(4));
    await sendButton(dialog).fire('click');
    await until(() => posted.length === 1, 'the post');
    assert.equal((posted[0] as { steps: unknown[] }).steps.length, 4);
    await until(() => dialog.open === false, 'the sheet to close');
  }));

test('with every step left out the report still goes, with no steps; with no steps at all the sheet says so', async () => {
  await opened(problem(), async ({ dialog, posted }) => {
    for (const b of omitButtons(dialog)) await b.fire('click');
    assert.equal(one(dialog, '.hint[role="status"]').textContent, S.errorReport.stepsLeft(0));
    await sendButton(dialog).fire('click');
    await until(() => posted.length === 1, 'the post');
    assert.deepEqual((posted[0] as { steps: unknown[] }).steps, []);
    await until(() => dialog.open === false, 'the sheet to close');
  });
  await opened(problem({ steps: [] }), async ({ dialog }) => {
    assert.equal(all(dialog, 'ol.error-steps').length, 0);
    assert.equal(one(dialog, '.hint[role="status"]').textContent, S.errorReport.noSteps);
  });
});

test('the note has a counter in characters, a limit of 1000 and a sentence when it is too long; nothing is sent while it is', () =>
  opened(problem(), async ({ dialog, posted }) => {
    const note = one(dialog, 'textarea');
    const counter = one(dialog, '.counter');
    assert.equal(NOTE_MAX, 1000);
    assert.equal(counter.textContent, S.feedback.counter(0, NOTE_MAX));
    note.value = 'Ik drukte op opslaan';
    await note.fire('input');
    assert.equal(counter.textContent, S.feedback.counter(20, NOTE_MAX));
    note.value = '\u{1F697}'.repeat(NOTE_MAX);
    await note.fire('input');
    assert.equal(counter.textContent, S.feedback.counter(NOTE_MAX, NOTE_MAX), 'a car emoji is one character, as the server counts it');
    note.value = `${'x'.repeat(NOTE_MAX)}y`;
    await note.fire('input');
    assert.equal(counter.textContent, S.feedback.counterOver(NOTE_MAX + 1, NOTE_MAX, 1));
    assert.ok(counter.className.includes('over'), 'and it says so in more than a colour');
    await sendButton(dialog).fire('click');
    assert.deepEqual(posted, [], 'nothing is sent');
    assert.equal(S.fieldErrors.too_long, one(dialog, '.field-error').textContent);
    assert.equal(doc().activeElement, note, 'focus goes to the note');
    assert.equal(dialog.open, true);
    note.value = 'kort';
    await note.fire('input');
    assert.equal(all(dialog, '.field-error').filter((e) => e.textContent !== '').length, 0, 'typing takes the error away');
  }));

test('the note is trimmed and posted with the report', () =>
  opened(problem(), async ({ dialog, posted, notes }) => {
    const note = one(dialog, 'textarea');
    note.value = '   Dit gebeurde na het opslaan   ';
    await sendButton(dialog).fire('click');
    await until(() => posted.length === 1, 'the post');
    assert.equal(notes[0]?.note, 'Dit gebeurde na het opslaan');
    assert.equal((posted[0] as { note: string }).note, 'Dit gebeurde na het opslaan');
    await until(() => dialog.open === false, 'the sheet to close');
  }));

test('one press posts once: the button is disabled and says Melden while the report is on its way', () =>
  opened(problem(), async ({ dialog, posted, hold }) => {
    const release = hold();
    const send = sendButton(dialog);
    await send.fire('click');
    assert.equal(send.disabled, true);
    assert.equal(send.textContent, S.errorReport.sending);
    await send.fire('click');
    await send.fire('click');
    assert.equal(posted.length, 1, 'a second press while the first is on its way is ignored');
    release();
    await until(() => dialog.open === false, 'the sheet to close');
    assert.equal(posted.length, 1);
  }));

test('a failure keeps the sheet exactly as it was, says why in Dutch, gives the button back and puts focus on it; a retry posts again', () =>
  opened(problem(), async ({ dialog, posted, failWith, notes }) => {
    const second = omitButtons(dialog)[1] as FakeElement;
    await second.fire('click');
    const note = one(dialog, 'textarea');
    note.value = 'mijn notitie';
    failWith(new ApiError(502, 'error_report_unavailable', 'x'));
    const send = sendButton(dialog);
    await send.fire('click');
    await until(() => !one(dialog, '.form-error').hidden, 'the failure');
    assert.equal(one(dialog, '.form-error').textContent, S.errors.error_report_unavailable);
    assert.equal(one(dialog, '.form-error').getAttribute('role'), 'alert');
    assert.equal(one(dialog, '.sheet-foot .form-error').textContent, S.errors.error_report_unavailable, 'it is in the footer, over the buttons: the body is a long scroll and would hide it');
    assert.equal(dialog.open, true);
    assert.equal(send.disabled, false);
    assert.equal(send.textContent, S.errorReport.send);
    assert.equal(doc().activeElement, send);
    assert.equal(note.value, 'mijn notitie');
    assert.ok((second.getAttribute('aria-label') ?? '').startsWith(S.errorReport.keep), 'the step stays left out');
    failWith(null);
    await send.fire('click');
    await until(() => dialog.open === false, 'the sheet to close');
    assert.equal(posted.length, 2);
    assert.deepEqual(notes.map((n) => n.omitted), [[1], [1]]);
    assert.deepEqual(notes.map((n) => n.note), ['mijn notitie', 'mijn notitie']);
  }));

test('every failure of the report route has a Dutch sentence, and a failure the app does not know says something generic, never GitHub\'s text', () =>
  opened(problem(), async ({ dialog, failWith }) => {
    for (const code of ['error_report_denied', 'error_report_unavailable', 'error_report_busy', 'error_report_hour_limit', 'error_report_day_limit', 'error_report_household_limit', 'error_report_not_configured']) {
      failWith(new ApiError(500, code, 'GitHub said: token abc is bad'));
      await sendButton(dialog).fire('click');
      await until(() => !one(dialog, '.form-error').hidden && sendButton(dialog).disabled === false, code);
      const shown = one(dialog, '.form-error').textContent;
      assert.equal(shown, (S.errors as Record<string, string>)[code], code);
      assert.ok(!shown.includes('GitHub said'));
    }
  }));

test('Niet nu closes the sheet without sending, and the sheet is out of the trail of steps', () =>
  opened(problem(), async ({ dialog, posted, dom }) => {
    assert.equal(dialog.getAttribute('data-trace'), 'off');
    await byText(dialog, 'button', S.errorReport.notNow).fire('click');
    assert.equal(dialog.open, false);
    assert.deepEqual(posted, []);
    assert.equal(dom.body.querySelectorAll('dialog').length, 0, 'it is gone from the page');
  }));

test('closing the sheet gives focus back to what had it', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const opener = dom.mount(h('button', { type: 'button' }, 'Meer'));
    opener.focus();
    showReportSheet({ problem: problem(), payloadOf: (omitted, note) => buildPayload(problem(), omitted, note), send: async () => {} });
    const dialog = dom.dialogs[0] as FakeElement;
    dialog.close();
    assert.equal(doc().activeElement, opener);
  }));

test('the sheet sits on the shared components and styles by class only (no inline style, no raw HTML)', () => {
  const sheetSource = fs.readFileSync(path.join(root, 'public/errorsheet.js'), 'utf8');
  assert.ok(!/\.innerHTML|\.style\b|setAttribute\('style'/.test(sheetSource));
  assert.match(sheetSource, /from '\.\/ui\.js'/);
  const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
  for (const cls of ['error-what', 'error-steps', 'error-step', 'step-time', 'step-text', 'step-flag', 'error-details']) assert.ok(css.includes(`.${cls}`), `.${cls} has a style`);
  assert.match(css, /\.error-step\.omitted \.step-text \{[^}]*line-through/, 'a left-out step is not shown by colour alone');
  // A list item that is a flex or grid box has no marker, so the number the accessible names speak of ("stap 3") must be drawn.
  assert.match(css, /\.error-step::before \{[^}]*content: counter\(step\)/, 'every step shows its number');
  assert.match(css, /\.sheet-foot \.form-error \{[^}]*flex: 1 0 100%/, 'a failed send is shown in the footer, over the buttons');
});
