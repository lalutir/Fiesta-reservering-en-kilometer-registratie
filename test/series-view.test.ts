// The screens of the standing reservations (vaste reserveringen) on a fake page: the weekly form on Boeken with its live
// preview, the screen that lists them with the change and stop sheets, the mark on the cards of the Agenda in every view
// and the scope sheet that asks how far a change reaches. The server decides everything (test/series.test.ts); what is
// tested here is what a person sees and presses, and that nothing is written before they confirm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SERIES_LIMITS } from '../src/series-rule.ts';
import { draftKey } from '../public/drafts.js';
import { INTERVALS, PREVIEW_DELAY_MS, livePreview, ruleSentence } from '../public/seriesform.js';
import { S } from '../public/strings.js';
import { render as renderAgenda, reservationCard } from '../public/views/agenda.js';
import { render as renderReserve } from '../public/views/reserve.js';
import { render as renderSeries } from '../public/views/series.js';
import { ADMIN, ANNA, BEN, NOW, Reply, all, at, byText, control, dateTime, doc, fieldRow, makeApp, one, refuse, reservation, submitForm, typeInto, until, withClient, type FakeElement, type Routes } from './fake-dom.ts';

const RULE = { weekdays: [0, 3], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', endDate: null, note: '' };
const RESULT = { booked: 40, updated: 0, removed: 0, detached: 0, kept: [], skipped: [{ date: '2026-07-02', reason: 'conflict', with: 'Ben' }], first: '2026-06-18', last: '2026-12-14', bookedThrough: '2026-12-14' };
const PREVIEW_OK = { preview: true, ok: true, result: RESULT };

const seriesDto = (over: Record<string, unknown> = {}) => ({
  id: 5,
  userId: 1,
  userName: 'Anna',
  rule: RULE,
  active: true,
  createdAt: NOW,
  updatedAt: NOW,
  upcoming: 40,
  edited: 2,
  next: [{ id: 21, date: '2026-06-18', start: '2026-06-18T07:00:00.000Z', end: '2026-06-18T09:00:00.000Z', edited: false }],
  bookedThrough: '2026-12-14',
  can: { edit: true, stop: true },
  ...over,
});
/** A date of series 5 as the reservation list gives it: the ordinary keys, `series` and `seriesCan`. */
const occurrence = (over: Record<string, unknown> = {}) =>
  reservation({ series: { id: 5, date: '2026-06-18', edited: false, rule: RULE }, seriesCan: { edit: true, stop: true }, ...over });

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** What the preview says (the heading that only a screen reader gets is left out). */
const panelText = (root: unknown): string => one(root, '.series-preview').textContent.replace(S.series.preview.title, '');
/** A control of the weekly rule: the one-off form has fields with the same labels (Van, Tot), but they are hidden then. */
const weeklyControl = (root: unknown, label: string): FakeElement => control(fieldRow(one(root, '.series-fields'), label));
const postsTo = (api: { calls: Array<{ method: string; path: string; body: unknown }> }, path: string) => api.calls.filter((c) => c.method !== 'GET' && c.path === path);

// ------------------------------------------------------------------ the rule

test('the steps in weeks the form offers are the ones the server allows, and the error sentence names the same limit', () => {
  assert.deepEqual(INTERVALS, Array.from({ length: SERIES_LIMITS.maxIntervalWeeks - SERIES_LIMITS.minIntervalWeeks + 1 }, (_, i) => SERIES_LIMITS.minIntervalWeeks + i));
  assert.match(S.errors.series_limit, new RegExp(`\\b${SERIES_LIMITS.maxActivePerPerson}\\b`), 'the sentence says how many');
  assert.match(S.series.preview.limit(SERIES_LIMITS.maxActivePerPerson), new RegExp(`\\b${SERIES_LIMITS.maxActivePerPerson}\\b`));
});

test('a rule is one Dutch sentence: the days, the times, a night that ends the next day, and the period', () => {
  assert.equal(ruleSentence(RULE), 'Elke week op maandag en donderdag, 09:00 – 11:00, vanaf 15 jun 2026, tot nader order');
  assert.equal(
    ruleSentence({ ...RULE, intervalWeeks: 2, weekdays: [1], startTime: '22:00', endTime: '06:00', endDate: '2026-12-01' }),
    'Om de week op dinsdag, 22:00 – 06:00 (tot de volgende dag), van 15 jun 2026 t/m 1 dec 2026',
  );
  assert.match(ruleSentence({ ...RULE, intervalWeeks: 3, weekdays: [0, 2, 4] }), /^Elke 3 weken op maandag, woensdag en vrijdag/);
});

// ------------------------------------------------------------------ Boeken: the weekly form

const weekdayChips = (page: unknown): FakeElement[] => all(page, '.weekday-chip input');
const modeButton = (page: unknown, label: string): FakeElement => byText(one(page, '.segmented'), 'button', label);
const weeklyRoutes = (extra: Routes = {}): Routes => ({
  'POST /api/series': (call) => (call.body?.preview ? PREVIEW_OK : new Reply({ series: seriesDto(), result: RESULT }, 201)),
  ...extra,
});

test('Boeken: the control is Eenmalig and Wekelijks; Eenmalig is the form it always was and Wekelijks swaps the times for the rule', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const page = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('') }));
    assert.equal(one(page, '.segmented').getAttribute('aria-label'), S.reserve.repeatLabel);
    assert.equal(modeButton(page, S.reserve.modeOnce).getAttribute('aria-pressed'), 'true');
    assert.equal(modeButton(page, S.reserve.modeWeekly).getAttribute('aria-pressed'), 'false');
    assert.equal(fieldRow(page, S.reserve.driver).hidden, false);
    assert.equal(one(page, '.series-group').hidden, true, 'the rule is not on the page yet');
    assert.equal(one(page, 'button[type="submit"]').textContent, S.reserve.submit);
    assert.equal(one(page, `a[href="#/series"]`).textContent.includes(S.reserve.seriesLink), true, 'and a way to the screen of the vaste reserveringen');

    await modeButton(page, S.reserve.modeWeekly).fire('click');
    assert.equal(modeButton(page, S.reserve.modeWeekly).getAttribute('aria-pressed'), 'true');
    assert.equal(one(page, '.series-group').hidden, false);
    assert.equal(fieldRow(page, S.reserve.driver).hidden, true, 'a standing reservation is for yourself: nobody to choose');
    assert.equal(fieldRow(page, S.reserve.start).hidden, true);
    assert.equal(fieldRow(page, S.reserve.end).hidden, true);
    assert.equal(one(page, 'button[type="submit"]').textContent, S.series.form.submit);
    assert.equal(weekdayChips(page).length, 7);
    assert.deepEqual(weekdayChips(page).map((c) => c.getAttribute('aria-label')), S.series.weekdayNames, 'every chip has the full day name for a screen reader');
    assert.equal(panelText(page), S.series.preview.pickDays, 'nothing to ask yet');

    await modeButton(page, S.reserve.modeOnce).fire('click');
    assert.equal(fieldRow(page, S.reserve.driver).hidden, false);
    assert.equal(one(page, '.series-group').hidden, true);
  }));

test('Boeken: the link of the screen opens on Wekelijks, and changing a reservation shows neither the control nor the link', () =>
  withClient({ now: NOW, routes: { 'GET /api/reservations/7': () => ({ reservation: reservation() }) } }, async ({ dom }) => {
    const weekly = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('mode=weekly') }));
    assert.equal(modeButton(weekly, S.reserve.modeWeekly).getAttribute('aria-pressed'), 'true');
    assert.equal(one(weekly, '.series-group').hidden, false);
    dom.body.replaceChildren();
    const editing = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: '7', query: new URLSearchParams('mode=weekly') }));
    assert.equal(all(editing, '.segmented').length, 0, 'a reservation that exists is edited as one');
    assert.equal(all(editing, 'a[href="#/series"]').length, 0);
    assert.equal(one(editing, 'button[type="submit"]').textContent, S.reserve.saveChanges);
  }));

test('Boeken: a preview is asked once the person stops changing things, shows what would happen, and a save posts the rule without preview and goes to the screen', () =>
  withClient({ now: NOW, routes: weeklyRoutes() }, async ({ dom, api, tick }) => {
    const me = makeApp(ANNA);
    const page = dom.mount(await renderReserve(me.app, { arg: undefined, query: new URLSearchParams('mode=weekly') }));
    await settle();
    assert.deepEqual(api.writes(), [], 'an empty form asks nothing');

    const [monday] = weekdayChips(page);
    (monday as FakeElement).checked = true;
    await (monday as FakeElement).fire('change');
    tick(PREVIEW_DELAY_MS - 1);
    assert.equal(postsTo(api, '/api/series').length, 0, 'not before the person has stopped');
    tick(1);
    await until(() => panelText(page).includes('Geboekt t/m'), 'the preview');
    assert.deepEqual(postsTo(api, '/api/series').map((c) => c.body), [{ weekdays: [0], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', endDate: null, firstDate: '2026-06-15', note: '', preview: true }]);
    const text = panelText(page);
    assert.match(text, /40 reserveringen worden geboekt, van 18 jun 2026 t\/m 14 dec 2026\./);
    assert.match(text, /Geboekt t\/m 14 dec 2026; verder wordt automatisch bijgeboekt\./, 'an open-ended rule says it is topped up');
    assert.match(text, /1 dag wordt overgeslagen/);
    assert.match(text, /2 jul 2026: Ben heeft de auto dan al gereserveerd/, 'who holds a skipped date');
    assert.equal(one(page, '.series-preview').getAttribute('role'), 'status', 'a screen reader hears the answer');

    // Every other field changes the question: the step, the times, an end date.
    const interval = weeklyControl(page, S.series.form.interval);
    interval.value = '2';
    await interval.fire('change');
    await typeInto(weeklyControl(page, S.series.form.start), '07:30');
    const openEnded = one(page, 'input[name="openEnded"]');
    openEnded.checked = false;
    await openEnded.fire('change');
    assert.equal(fieldRow(page, S.series.form.lastDate).hidden, false, 'an end date is asked for once "tot nader order" is off');
    await typeInto(weeklyControl(page, S.series.form.lastDate), '2026-09-30');
    tick(PREVIEW_DELAY_MS);
    await until(() => postsTo(api, '/api/series').length === 2, 'a second question');
    assert.deepEqual(postsTo(api, '/api/series')[1]?.body, { weekdays: [0], intervalWeeks: 2, startTime: '07:30', endTime: '11:00', endDate: '2026-09-30', firstDate: '2026-06-15', note: '', preview: true });
    await until(() => panelText(page).includes('Geboekt t/m 14 dec 2026.'), 'the preview for a rule with an end');
    assert.doesNotMatch(panelText(page), /bijgeboekt/, 'a rule with an end date is not topped up');

    // Saving: the same rule, no preview flag, then the screen of the vaste reserveringen.
    await typeInto(control(fieldRow(page, S.reserve.note)), 'Zwemles');
    await submitForm(page);
    await until(() => me.navigated.length === 1, 'the save');
    assert.deepEqual(postsTo(api, '/api/series').at(-1)?.body, { weekdays: [0], intervalWeeks: 2, startTime: '07:30', endTime: '11:00', endDate: '2026-09-30', firstDate: '2026-06-15', note: 'Zwemles' });
    assert.deepEqual(me.navigated, ['#/series']);
    assert.deepEqual(me.toasts, [{ message: `${S.series.form.created(40)}${S.series.form.createdSkipped(1)}`, isError: false }]);
    assert.equal(localStorage.getItem(draftKey(ANNA.id, 'reservation')), null, 'saved: what was kept is forgotten');
  }));

test('Boeken: a refused preview is data in the panel, not an error of the page', () => {
  let calls = 0;
  return withClient(
    {
      now: NOW,
      routes: {
        'POST /api/series': (call) => {
          calls++;
          if (call.body?.weekdays?.length === 1) return PREVIEW_OK;
          return { preview: true, ok: false, result: null, refusal: { status: 409, code: 'series_clash', fields: null, extra: { conflict: { seriesId: 9, userName: 'Ben', date: '2026-07-02', start: NOW, end: NOW, own: false } } } };
        },
      },
    },
    async ({ dom, tick }) => {
      const page = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('mode=weekly') }));
      const [monday, tuesday] = weekdayChips(page) as [FakeElement, FakeElement];
      monday.checked = true;
      await monday.fire('change');
      tick(PREVIEW_DELAY_MS);
      await until(() => panelText(page).includes('Geboekt t/m'), 'the first preview');
      tuesday.checked = true;
      await tuesday.fire('change');
      tick(PREVIEW_DELAY_MS);
      await until(() => panelText(page).includes(S.series.preview.clash('Ben', '2 jul 2026', false)), 'the refusal as text');
      assert.equal(one(page, '.series-preview').className.includes('refused'), true, 'the refusal is styled as one');
      assert.equal(calls, 2);
    },
  );
});

test('Boeken: a save with no day chosen marks the days and sends nothing; a refused save says why under the form and can be pressed again', () => {
  let refused = true;
  return withClient(
    {
      now: NOW,
      routes: {
        'POST /api/series': (call) => {
          if (call.body?.preview) return PREVIEW_OK;
          return refused ? refuse(409, 'series_clash', { conflict: { seriesId: 9, userName: 'Ben', date: '2026-07-02', start: NOW, end: NOW, own: true } }) : new Reply({ series: seriesDto(), result: RESULT }, 201);
        },
      },
    },
    async ({ dom, api }) => {
      const me = makeApp(ANNA);
      const page = dom.mount(await renderReserve(me.app, { arg: undefined, query: new URLSearchParams('mode=weekly') }));
      await submitForm(page);
      assert.deepEqual(api.writes(), [], 'nothing was sent');
      assert.equal(one(one(page, '.weekday-set'), '.field-error').textContent, S.fieldErrors.required);
      const [monday] = weekdayChips(page) as [FakeElement];
      // The message is far above the button on a phone: the first day is marked, tied to the message, and takes focus.
      assert.equal(monday.getAttribute('aria-invalid'), 'true');
      assert.equal(monday.getAttribute('aria-describedby'), one(one(page, '.weekday-set'), '.field-error').getAttribute('id'));
      assert.equal(doc().activeElement === monday, true, 'focus is on the first day, so the page scrolls to it');

      monday.checked = true;
      await monday.fire('change');
      await submitForm(page);
      assert.equal(monday.getAttribute('aria-invalid'), null, 'the mark goes with the next save');
      await until(() => !one(page, 'button[type="submit"]').disabled, 'the form to be usable again');
      assert.equal(one(page, '.form-error').textContent, S.series.preview.clash('Ben', '2 jul 2026', true));
      assert.deepEqual(me.navigated, [], 'still on the form');
      refused = false;
      await submitForm(page);
      await until(() => me.navigated.length === 1, 'the save');
    },
  );
});

test('Boeken: what was typed in the weekly form, the days included, comes back after leaving the form', () =>
  withClient({ now: NOW, routes: weeklyRoutes() }, async ({ dom }) => {
    const first = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('') }));
    await modeButton(first, S.reserve.modeWeekly).fire('click');
    const chips = weekdayChips(first);
    for (const i of [1, 3]) {
      (chips[i] as FakeElement).checked = true;
      await (chips[i] as FakeElement).fire('change');
    }
    await typeInto(weeklyControl(first, S.series.form.start), '08:15');
    dom.body.replaceChildren();

    const again = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('') }));
    assert.equal(modeButton(again, S.reserve.modeWeekly).getAttribute('aria-pressed'), 'true', 'still on Wekelijks');
    assert.deepEqual(weekdayChips(again).map((c) => c.checked), [false, true, false, true, false, false, false], 'the same days');
    assert.equal(weeklyControl(again, S.series.form.start).value, '08:15');
    assert.equal(all(again, '.restored').length, 1, 'with the line that says so');
    assert.equal(one(again, '.series-group').hidden, false);
    // A form that comes back with days chosen asks its question at once; wait for the answer, so nothing is left in flight.
    await until(() => panelText(again).includes('Geboekt t/m'), 'the preview of the restored rule');
    // Another person on the same phone sees none of it.
    dom.body.replaceChildren();
    const other = dom.mount(await renderReserve(makeApp(BEN).app, { arg: undefined, query: new URLSearchParams('') }));
    assert.equal(modeButton(other, S.reserve.modeOnce).getAttribute('aria-pressed'), 'true');
  }));

test('Boeken: the times of the one-off form and of the weekly rule are kept apart, so both come back after leaving the form', () =>
  withClient({ now: NOW, routes: weeklyRoutes() }, async ({ dom }) => {
    const first = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('') }));
    const onceStart = () => dateTime(fieldRow(first, S.reserve.start)).time;
    const onceEnd = () => dateTime(fieldRow(first, S.reserve.end)).time;
    await typeInto(onceStart(), '17:45');
    await typeInto(onceEnd(), '19:15');
    await modeButton(first, S.reserve.modeWeekly).fire('click');
    await typeInto(weeklyControl(first, S.series.form.start), '06:30');
    await typeInto(weeklyControl(first, S.series.form.end), '08:00');
    const kept = JSON.parse(localStorage.getItem(draftKey(ANNA.id, 'reservation')) ?? 'null').values;
    assert.equal(new Set(Object.values(kept)).size >= 5, true, 'mode and four different times are all kept');
    for (const time of ['17:45', '19:15', '06:30', '08:00']) assert.ok(Object.values(kept).includes(time), `${time} is kept`);
    dom.body.replaceChildren();

    const again = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined, query: new URLSearchParams('') }));
    assert.equal(weeklyControl(again, S.series.form.start).value, '06:30', 'the weekly start');
    assert.equal(weeklyControl(again, S.series.form.end).value, '08:00', 'the weekly end');
    assert.equal(dateTime(fieldRow(again, S.reserve.start)).time.value, '17:45', 'the one-off start is not lost');
    assert.equal(dateTime(fieldRow(again, S.reserve.end)).time.value, '19:15', 'the one-off end is not lost');
    // Back to Eenmalig: the one-off times are still what was typed.
    await modeButton(again, S.reserve.modeOnce).fire('click');
    assert.equal(dateTime(fieldRow(again, S.reserve.start)).time.value, '17:45');
    assert.equal(dateTime(fieldRow(again, S.reserve.end)).time.value, '19:15');
    // Let the preview of the restored rule finish, so nothing is left in flight.
    await settle();
  }));

test('a newer question cancels the older one, an answer that arrives late is ignored, and one question follows a burst of changes', () =>
  withClient({ now: NOW, routes: {} }, async ({ tick }) => {
    const shown: string[] = [];
    const panel = {
      el: null,
      pick: () => shown.push('pick'),
      loading: () => shown.push('loading'),
      failed: () => shown.push('failed'),
      show: (answer: { tag: string }) => shown.push(`show ${answer.tag}`),
    };
    const resolvers: Array<(answer: unknown) => void> = [];
    const signals: AbortSignal[] = [];
    const preview = livePreview({
      ask: (signal) => {
        signals.push(signal);
        return new Promise((resolve) => resolvers.push(resolve)) as never;
      },
      panel: panel as never,
      context: () => ({ endDate: null }),
      delay: 100,
    });

    const first = preview.now();
    const second = preview.now();
    assert.equal(signals[0]?.aborted, true, 'the older question was cancelled');
    assert.equal(signals[1]?.aborted, false);
    resolvers[1]?.({ tag: 'new' });
    await second;
    resolvers[0]?.({ tag: 'old' });
    await first;
    assert.deepEqual(shown, ['loading', 'loading', 'show new'], 'the late answer for the old question was not shown');

    // A burst of changes is one question, asked after the last one.
    shown.length = 0;
    preview.schedule();
    tick(60);
    preview.schedule();
    tick(60);
    assert.equal(signals.length, 2, 'not yet');
    tick(40);
    await settle();
    assert.equal(signals.length, 3, 'one question for the whole burst');

    // Leaving the form: nothing more is asked or shown.
    preview.stop();
    resolvers[2]?.({ tag: 'after leaving' });
    await settle();
    assert.equal(shown.includes('show after leaving'), false);
    assert.equal(signals[2]?.aborted, true);
  }));

// ------------------------------------------------------------------ the screen

test('Vaste reserveringen: a card per series with the rule, how far it is booked, the next dates and the changed days; an empty list says what to do', () =>
  withClient({ now: NOW, routes: { 'GET /api/series': () => ({ items: [seriesDto(), seriesDto({ id: 6, edited: 0, next: [], bookedThrough: null, can: { edit: false, stop: false }, userId: 2, userName: 'Ben' })], limits: SERIES_LIMITS }) } }, async ({ dom }) => {
    const page = dom.mount(await renderSeries(makeApp(ANNA).app));
    assert.equal(one(page, 'h2').textContent, S.series.title);
    const cards = all(page, '.series-card');
    assert.equal(cards.length, 2);
    const first = cards[0] as FakeElement;
    assert.equal(one(first, '.rule').textContent, ruleSentence(RULE));
    assert.equal(one(first, '.through').textContent, S.series.bookedThrough('14 dec 2026'));
    assert.match(one(first, '.upcoming').textContent, /^Volgende: .*18 jun/);
    assert.equal(one(first, '.edited').textContent, S.series.editedCount(2));
    assert.deepEqual(all(first, 'button').map((b) => b.textContent), [S.series.edit, S.series.stop]);
    assert.equal(byText(first, 'button', S.series.stop).className.includes('danger'), true, 'ending a series looks like cancelling');
    assert.equal(byText(first, 'button', S.series.edit).className.includes('danger'), false);
    assert.equal(one(page, 'a[href="#/reserve?mode=weekly"]').className.includes('primary'), true, 'below the limit making one is the main action');
    const second = cards[1] as FakeElement;
    assert.equal(one(second, '.through').textContent, S.series.nothingBooked);
    assert.equal(all(second, '.edited').length, 0);
    assert.equal(all(second, 'button').length, 0, "somebody else's series cannot be managed");
    assert.ok(all(page, 'p.hint').some((p) => p.textContent === S.series.howMany(1, 3)), 'how many of the allowed ones I have');
    assert.equal(one(page, 'a[href="#/reserve?mode=weekly"]').textContent.includes(S.series.create), true);
  }));

test('Vaste reserveringen: at the limit the screen says to stop one first, and the way to a new one stops being the main action', () => {
  const max = SERIES_LIMITS.maxActivePerPerson;
  return withClient({ now: NOW, routes: { 'GET /api/series': () => ({ items: Array.from({ length: max }, (_, i) => seriesDto({ id: 10 + i })), limits: SERIES_LIMITS }) } }, async ({ dom }) => {
    const page = dom.mount(await renderSeries(makeApp(ANNA).app));
    assert.ok(all(page, 'p.hint').some((p) => p.textContent === S.series.howMany(max, max)));
    assert.match(S.series.howMany(max, max), /Stop er eerst een om een nieuwe te maken/);
    assert.doesNotMatch(S.series.howMany(max - 1, max), /Stop er eerst/, 'only at the limit');
    const create = one(page, 'a[href="#/reserve?mode=weekly"]');
    assert.equal(create.textContent.includes(S.series.create), true, 'the way in stays');
    assert.equal(create.className.includes('primary'), false);
  });
});

test('the change sheet with no day left sends nothing and takes the person to the days, where the message is', () =>
  withClient(
    { now: NOW, routes: { 'GET /api/series': () => ({ items: [seriesDto()], limits: SERIES_LIMITS }), 'PATCH /api/series/5': () => PREVIEW_OK } },
    async ({ dom, api }) => {
      const page = dom.mount(await renderSeries(makeApp(ANNA).app));
      await byText(page, 'button', S.series.edit).fire('click');
      const sheet = dom.dialogs.at(-1) as FakeElement;
      await until(() => panelText(sheet).includes('Geboekt t/m'), 'the first preview');
      for (const chip of all(sheet, '.weekday-chip input')) {
        chip.checked = false;
        await chip.fire('change');
      }
      // Pressing the button puts focus on it (the sheet opened with focus on the first day, so it would pass without the fix).
      const save = byText(sheet, 'button', S.series.editSheet.save);
      save.focus();
      await save.fire('click');
      const [first] = all(sheet, '.weekday-chip input') as [FakeElement];
      assert.equal(one(one(sheet, '.weekday-set'), '.field-error').textContent, S.fieldErrors.required);
      assert.equal(first.getAttribute('aria-invalid'), 'true');
      assert.equal(doc().activeElement === first, true);
      assert.equal(api.writes().filter((c) => !(c.body as { preview?: boolean }).preview).length, 0, 'nothing real was sent');
      assert.equal(sheet.open, true);
    },
  ));

test('Vaste reserveringen: with nothing to show a member and an admin get their own sentence', async () => {
  for (const [me, text] of [[ANNA, S.series.none], [ADMIN, S.series.noneAdmin]] as const) {
    await withClient({ now: NOW, routes: { 'GET /api/series': () => ({ items: [], limits: SERIES_LIMITS }) } }, async ({ dom }) => {
      const page = dom.mount(await renderSeries(makeApp(me).app));
      assert.equal(one(page, '.empty').textContent.includes(text), true);
      assert.equal(all(page, '.series-card').length, 0);
    });
  }
});

test('Vaste reserveringen: an admin sees whose series each one is', () =>
  withClient({ now: NOW, routes: { 'GET /api/series': () => ({ items: [seriesDto({ userId: 2, userName: 'Ben' })], limits: SERIES_LIMITS }) } }, async ({ dom }) => {
    const page = dom.mount(await renderSeries(makeApp(ADMIN).app));
    assert.equal(one(page, '.holder').textContent, S.series.holder('Ben'));
  }));

test('Vaste reserveringen: stopping shows a preview first, sends nothing until the red button, and then redraws the screen', () =>
  withClient(
    {
      now: NOW,
      routes: {
        'GET /api/series': () => ({ items: [seriesDto()], limits: SERIES_LIMITS }),
        'POST /api/series/5/stop': (call) => (call.body?.preview ? { preview: true, ok: true, result: { ...RESULT, booked: 0, removed: 36, detached: 2, kept: [], skipped: [], first: null, last: null } } : { series: seriesDto(), result: RESULT }),
      },
    },
    async ({ dom, api }) => {
      const me = makeApp(ANNA);
      const page = dom.mount(await renderSeries(me.app));
      await byText(page, 'button', S.series.stop).fire('click');
      const sheet = dom.dialogs.at(-1) as FakeElement;
      assert.equal(one(sheet, '.sheet-title').textContent, S.series.stopSheet.title);
      assert.equal(one(sheet, '.sheet-message').textContent, ruleSentence(RULE));
      assert.equal(doc().activeElement === byText(sheet, 'button', S.series.stopSheet.confirm), false, 'the red button does not take focus');
      assert.equal(doc().activeElement === byText(sheet, 'button', S.cancel), true, 'the safe answer does, like in every question of the app');
      await until(() => panelText(sheet).includes('36'), 'the preview of the stop');
      assert.deepEqual(api.writes().map((c) => [c.path, c.body]), [['/api/series/5/stop', { from: '2026-06-15', cancelEdited: false, preview: true }]], 'only a question so far');
      assert.match(panelText(sheet), /36 reserveringen worden geannuleerd/);
      assert.match(panelText(sheet), /2 individueel aangepaste reserveringen blijven staan als losse reservering/);

      // The box changes the question.
      const cancelEdited = one(sheet, 'input[name="cancelEdited"]');
      cancelEdited.checked = true;
      await cancelEdited.fire('change');
      await settle();
      await byText(sheet, 'button', S.series.stopSheet.confirm).fire('click');
      await until(() => me.toasts.length === 1, 'the stop');
      assert.deepEqual(api.writes().at(-1)?.body, { from: '2026-06-15', cancelEdited: true }, 'the real call has no preview flag');
      assert.deepEqual(me.toasts, [{ message: S.series.stopSheet.stopped, isError: false }]);
      assert.equal(me.refreshes(), 1, 'the screen behind the sheet is drawn again');
      assert.equal(sheet.open, false, 'and the sheet is gone');
    },
  ));

test('Vaste reserveringen: changing from a day shows a preview, the box "ook individueel aangepaste dagen overschrijven" changes the question, and a refused save keeps the sheet open', () => {
  let refuseSave = true;
  return withClient(
    {
      now: NOW,
      routes: {
        'GET /api/series': () => ({ items: [seriesDto()], limits: SERIES_LIMITS }),
        'PATCH /api/series/5': (call) => {
          if (call.body?.preview) return { preview: true, ok: true, result: { ...RESULT, booked: 3, updated: 30, skipped: [], kept: [{ date: '2026-07-09', reason: 'edited' }, { date: '2026-07-16', reason: 'conflict', with: 'Ben' }] } };
          return refuseSave ? refuse(422, 'validation_failed', { fields: { endTime: 'must_differ_from_start' } }) : { series: seriesDto(), result: RESULT };
        },
      },
    },
    async ({ dom, api, tick }) => {
      const me = makeApp(ANNA);
      const page = dom.mount(await renderSeries(me.app));
      await byText(page, 'button', S.series.edit).fire('click');
      const sheet = dom.dialogs.at(-1) as FakeElement;
      assert.equal(one(sheet, '.sheet-title').textContent, S.series.editSheet.title);
      assert.equal(one(sheet, '.sheet-message').textContent, S.series.editSheet.from('15 jun 2026'));
      assert.equal(all(sheet, '.weekday-chip input').map((c) => c.checked).join(), 'true,false,false,true,false,false,false', 'the sheet starts at the rule as it is');
      assert.equal(all(sheet, 'input[name="firstDate"]').length, 0, 'the first day is not asked for when changing');
      await until(() => panelText(sheet).includes('30'), 'the preview');
      assert.deepEqual(postsTo(api, '/api/series/5')[0]?.body, { weekdays: [0, 3], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', endDate: null, from: '2026-06-15', note: '', overwriteEdited: false, preview: true }, 'the same rule, from the chosen day');
      assert.match(panelText(sheet), /30 reserveringen krijgen de nieuwe tijd/);
      assert.match(panelText(sheet), /9 jul 2026: individueel aangepast/, 'what is kept and why');
      assert.match(panelText(sheet), /16 jul 2026: de nieuwe tijd botst met Ben/);
      assert.equal(api.writes().filter((c) => !(c.body as { preview?: boolean }).preview).length, 0, 'nothing real so far');

      const overwrite = one(sheet, 'input[name="overwriteEdited"]');
      overwrite.checked = true;
      await overwrite.fire('change');
      tick(PREVIEW_DELAY_MS);
      await until(() => postsTo(api, '/api/series/5').length === 2, 'the question again');
      assert.equal((postsTo(api, '/api/series/5')[1]?.body as { overwriteEdited: boolean }).overwriteEdited, true);

      await typeInto(control(fieldRow(sheet, S.series.form.end)), '09:00');
      await byText(sheet, 'button', S.series.editSheet.save).fire('click');
      await until(() => one(sheet, '.form-error').hidden === false, 'the refusal');
      assert.equal(sheet.open, true, 'the sheet stays open so the person can correct it');
      assert.equal(me.toasts.length, 0);
      assert.equal(one(fieldRow(sheet, S.series.form.end), '.field-error').textContent, S.fieldErrors.must_differ_from_start);

      refuseSave = false;
      await typeInto(control(fieldRow(sheet, S.series.form.end)), '10:00');
      await byText(sheet, 'button', S.series.editSheet.save).fire('click');
      await until(() => me.toasts.length === 1, 'the change');
      assert.deepEqual(me.toasts, [{ message: S.series.editSheet.saved, isError: false }]);
      assert.equal(sheet.open, false);
    },
  );
});

// ------------------------------------------------------------------ the cards of the Agenda

const agendaRoutes = (items: unknown[]): Routes => ({ 'GET /api/reservations': () => ({ items }) });
const dayQuery = (view: string) => new URLSearchParams(`view=${view}&date=2026-06-15`);

test('the Agenda marks a date of a series in the list, the day, the three days and the week: the repeat icon, the words, and "aangepast" when it was changed alone', async () => {
  const items = [occurrence({ id: 7 }), occurrence({ id: 8, start: at(300), end: at(360), series: { id: 5, date: '2026-06-15', edited: true, rule: RULE } }), reservation({ id: 9, start: at(400), end: at(420) })];
  for (const view of ['list', 'day', '3days', 'week']) {
    await withClient({ now: NOW, routes: agendaRoutes(items) }, async ({ dom }) => {
      const page = dom.mount(await renderAgenda(makeApp(ANNA).app, { query: dayQuery(view) }));
      const cards = all(page, 'article.reservation');
      assert.equal(cards.length, 3, `${view}: all three are shown`);
      const marks = all(page, '.series-mark');
      assert.deepEqual(marks.map((m) => m.querySelector('span')?.textContent), [S.agenda.standing, S.agenda.standingEdited], `${view}: the words`);
      assert.ok(marks.every((m) => m.querySelector('svg.icon')), `${view}: the icon is not the only sign`);
      assert.equal(all(cards[2], '.series-mark').length, 0, `${view}: a one-off has no mark`);
    });
  }
});

test('the month view marks a day that has a date of a series and says so in the name of the day', () =>
  withClient({ now: NOW, routes: agendaRoutes([occurrence({ id: 7 }), reservation({ id: 9, start: '2026-06-20T08:00:00.000Z', end: '2026-06-20T09:00:00.000Z' })]) }, async ({ dom }) => {
    const page = dom.mount(await renderAgenda(makeApp(ANNA).app, { query: dayQuery('month') }));
    const marked = all(page, 'button.cal-cell').filter((c) => c.querySelector('.cal-repeat'));
    assert.equal(marked.length, 1);
    assert.match(marked[0]?.getAttribute('aria-label') ?? '', /1 reservering, 1 vaste reservering$/);
    const plain = all(page, 'button.cal-cell').find((c) => (c.getAttribute('aria-label') ?? '').includes('1 reservering') && !c.querySelector('.cal-repeat'));
    assert.ok(plain, 'a day with a one-off is not marked');
    assert.doesNotMatch(plain?.getAttribute('aria-label') ?? '', /vaste/);
  }));

test('Wijzigen on a date of a series asks how far the change reaches; Alleen deze is the ordinary edit page, the other two open the sheets from that date', () =>
  withClient(
    {
      now: NOW,
      routes: {
        'PATCH /api/series/5': () => ({ preview: true, ok: true, result: { ...RESULT, updated: 12, booked: 0, skipped: [], kept: [] } }),
        'POST /api/series/5/stop': () => ({ preview: true, ok: true, result: { ...RESULT, booked: 0, removed: 12, skipped: [], kept: [] } }),
      },
    },
    async ({ dom, api }) => {
      const me = makeApp(ANNA);
      const card = dom.mount(reservationCard(me.app, occurrence() as never, false));
      assert.equal(all(card, 'a[href="#/reserve/7"]').length, 0, 'Wijzigen is a button here: it asks first');
      await byText(card, 'button', S.edit).fire('click');
      const sheet = dom.dialogs.at(-1) as FakeElement;
      assert.equal(one(sheet, '.sheet-title').textContent, S.series.scope.title);
      assert.equal(one(sheet, '.sheet-message').textContent, S.series.scope.editIntro(ruleSentence(RULE)));
      const options = all(sheet, '.scope-option');
      assert.deepEqual(options.map((o) => one(o, '.scope-label').textContent), [S.series.scope.only, S.series.scope.following, S.series.scope.stopHere]);
      assert.equal(options[2]?.className.includes('danger'), true, 'ending the series looks like it');

      await (options[0] as FakeElement).fire('click');
      assert.deepEqual(me.navigated, ['#/reserve/7'], 'one date: the page it always was');
      assert.equal(sheet.open, false);

      await byText(card, 'button', S.edit).fire('click');
      const second = dom.dialogs.at(-1) as FakeElement;
      await (all(second, '.scope-option')[1] as FakeElement).fire('click');
      const change = dom.dialogs.at(-1) as FakeElement;
      assert.equal(one(change, '.sheet-title').textContent, S.series.editSheet.title);
      assert.equal(one(change, '.sheet-message').textContent, S.series.editSheet.from('18 jun 2026'), 'from the date of the card, not from today');
      await until(() => api.calls.some((c) => c.path === '/api/series/5'), 'the preview');
      assert.equal((api.calls.find((c) => c.path === '/api/series/5')?.body as { from: string }).from, '2026-06-18');
      await until(() => panelText(change).includes('12'), 'the answer of the preview');

      await byText(card, 'button', S.edit).fire('click');
      const third = dom.dialogs.at(-1) as FakeElement;
      await (all(third, '.scope-option')[2] as FakeElement).fire('click');
      const stop = dom.dialogs.at(-1) as FakeElement;
      assert.equal(one(stop, '.sheet-title').textContent, S.series.stopSheet.title);
      await until(() => api.calls.some((c) => c.path === '/api/series/5/stop'), 'the preview of the stop');
      assert.equal((api.calls.find((c) => c.path === '/api/series/5/stop')?.body as { from: string }).from, '2026-06-18');
      await until(() => panelText(stop).includes('12'), 'the answer of the preview');
      assert.deepEqual(api.writes().filter((c) => !(c.body as { preview?: boolean }).preview), [], 'a sheet was opened, nothing was written');
    },
  ));

test('Annuleren on a date of a series asks too: Alleen deze skips that date (the ordinary delete), and a card of somebody else offers no way to the series', () =>
  withClient({ now: NOW, routes: { 'DELETE /api/reservations/7': () => new Reply(null, 204) } }, async ({ dom, api }) => {
    const me = makeApp(ANNA);
    const card = dom.mount(reservationCard(me.app, occurrence() as never, false));
    await byText(card, 'button', S.agenda.cancelReservation).fire('click');
    const sheet = dom.dialogs.at(-1) as FakeElement;
    assert.equal(one(sheet, '.sheet-message').textContent, S.series.scope.cancelIntro(ruleSentence(RULE)));
    assert.deepEqual(all(sheet, '.scope-option').map((o) => one(o, '.scope-label').textContent), [S.series.scope.only, S.series.scope.stopHere], 'there is no "all following" for a cancel');
    assert.deepEqual(api.writes(), []);
    await (all(sheet, '.scope-option')[0] as FakeElement).fire('click');
    await until(() => me.toasts.length === 1, 'the cancel');
    assert.deepEqual(api.writes().map((c) => `${c.method} ${c.path}`), ['DELETE /api/reservations/7']);
    assert.deepEqual(me.toasts, [{ message: S.agenda.cancelled, isError: false }]);

    // Ben's card for Anna: she may see it, and the server gives her no buttons for it.
    const others = dom.mount(reservationCard(makeApp(BEN).app, occurrence({ can: { edit: false, cancel: false, approve: false, decline: false }, seriesCan: { edit: false, stop: false } }) as never, false));
    assert.equal(all(others, 'button').filter((b) => [S.edit, S.agenda.cancelReservation].includes(b.textContent)).length, 0);
    assert.equal(all(others, '.series-mark').length, 1, 'but the mark is there: it is not a one-off');
  }));

test('the scope sheet offers only what the server allows: no "all following" without seriesCan.edit, no ending without seriesCan.stop', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const me = makeApp(ANNA);
    const card = dom.mount(reservationCard(me.app, occurrence({ seriesCan: { edit: false, stop: false } }) as never, false));
    await byText(card, 'button', S.edit).fire('click');
    const sheet = dom.dialogs.at(-1) as FakeElement;
    assert.deepEqual(all(sheet, '.scope-option').map((o) => one(o, '.scope-label').textContent), [S.series.scope.only]);
  }));
