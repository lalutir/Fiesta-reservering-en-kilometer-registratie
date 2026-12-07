// A standing weekly reservation in a real browser at both phone widths: choose Wekelijks on Boeken, read the live preview,
// make the series, find its dates in the Agenda, and stop it from the Vaste reserveringen screen after a preview. The page
// guard (no console error, no failed request, no response of 400 or more, no sideways scroll) is on for the whole journey,
// and the previews all answer 200 (a refused preview is data), so nothing here may trip it.
// (test/series-view.test.ts runs the same screens against the fake page; this is the browser.)
//
// The two phone projects share one database, so each journey stops its series at the end, and afterEach stops what is left
// of it when a step failed: the other specs expect a car without standing reservations. The dates are two weeks out and
// early in the morning, far from the slots the other specs use. Role-, label- and text-based locators only.
import { NAV_NAME, expect, expectNoHorizontalScroll, test } from './fixtures.ts';
import { openScreen, signInAsAdmin } from './session.ts';

/** What a person reads on screen (see public/strings.js). When the wording changes, change it here only. */
const UI = {
  weekly: 'Wekelijks',
  once: 'Eenmalig',
  first: 'Eerste dag',
  from: 'Van',
  until: 'Tot',
  openEnded: 'Tot nader order',
  last: 'Laatste dag',
  create: 'Vaste reservering maken',
  created: 'Vaste reservering gemaakt: 3 reserveringen geboekt.',
  threeBooked: '3 reserveringen worden geboekt',
  threeRemoved: '3 reserveringen worden geannuleerd',
  through: /^Geboekt t\/m .*\.$/,
  stop: 'Serie stoppen',
  stopped: 'Vaste reservering gestopt.',
  none: 'Er zijn geen vaste reserveringen.',
  standing: 'Vaste reservering',
  agenda: 'Agenda',
} as const;

const HOUSEHOLD_TZ = 'Europe/Amsterdam';

/** A calendar day `days` from today in the household's zone, as the date field takes it, and its Dutch weekday name. */
function dayFromToday(days: number): { date: string; weekday: string } {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: HOUSEHOLD_TZ }).format(new Date());
  const [year = 0, month = 1, day = 1] = today.split('-').map(Number);
  // Noon UTC, so the date and its name cannot slip over a day boundary.
  const moment = new Date(Date.UTC(year, month - 1, day + days, 12));
  return {
    date: moment.toISOString().slice(0, 10),
    weekday: new Intl.DateTimeFormat('nl-NL', { timeZone: 'UTC', weekday: 'long' }).format(moment),
  };
}

test.afterEach(async ({ page }) => {
  // The page is signed in when a step got far enough; when it did not, there is nothing to clean up.
  const listed = await page.request.get('/api/series');
  if (!listed.ok()) return;
  const { items } = (await listed.json()) as { items: Array<{ id: number }> };
  for (const item of items) await page.request.post(`/api/series/${item.id}/stop`, { data: {} });
});

test('a standing reservation: choose Wekelijks, read the preview, make it, see it in the Agenda and stop it after a preview', async ({ page }) => {
  const first = dayFromToday(14);
  const last = dayFromToday(28);
  const scope = page.getByRole('main');
  const sentence = new RegExp(`Elke week op ${first.weekday}, 05:00 – 06:00`);

  await signInAsAdmin(page);
  await openScreen(page, '#/reserve', /^Boeken/);

  await test.step('the control starts on Eenmalig, and Wekelijks shows the rule and nothing is asked yet', async () => {
    const control = page.getByRole('group', { name: 'Herhalen' });
    await expect(control.getByRole('button', { name: UI.once })).toHaveAttribute('aria-pressed', 'true');
    await control.getByRole('button', { name: UI.weekly }).click();
    await expect(control.getByRole('button', { name: UI.weekly })).toHaveAttribute('aria-pressed', 'true');
    await expect(scope.getByRole('group', { name: 'Op welke dagen?' })).toBeVisible();
    await expect(scope.getByText('Kies minstens één dag om te zien wat er wordt geboekt.')).toBeVisible();
    await expectNoHorizontalScroll(page, 'Boeken, Wekelijks');
  });

  await test.step('the rule: one weekday, early morning, three weeks, with a last day', async () => {
    await scope.getByLabel(first.weekday, { exact: true }).check();
    await scope.getByLabel(UI.first, { exact: true }).fill(first.date);
    await scope.getByLabel(UI.from, { exact: true }).fill('05:00');
    await scope.getByLabel(UI.until, { exact: true }).fill('06:00');
    await scope.getByLabel(UI.openEnded, { exact: true }).uncheck();
    await scope.getByLabel(UI.last, { exact: true }).fill(last.date);
  });

  await test.step('the preview says what will be booked, and the days are not booked yet', async () => {
    await expect(scope.getByText(UI.threeBooked)).toBeVisible();
    await expect(scope.getByText(UI.through)).toBeVisible();
    await expectNoHorizontalScroll(page, 'Boeken, preview');
    const listed = await page.request.get('/api/series');
    expect(((await listed.json()) as { items: unknown[] }).items, 'a preview creates nothing').toEqual([]);
  });

  await test.step('make it: the screen of the vaste reserveringen shows the rule', async () => {
    await page.getByRole('button', { name: UI.create }).click();
    await expect(page.getByText(UI.created, { exact: true })).toBeVisible();
    await expect(page).toHaveTitle(/^Vaste reserveringen/);
    await expect(scope.getByText(sentence)).toBeVisible();
    await expectNoHorizontalScroll(page, 'Vaste reserveringen');
  });

  await test.step('the first date is in the Agenda, marked as a vaste reservering', async () => {
    await openScreen(page, `#/?view=day&date=${first.date}`, /^Agenda/);
    await expect(scope.getByText(UI.standing, { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page, 'Agenda, day with a standing reservation');
  });

  await test.step('stopping shows a preview first and then ends the series', async () => {
    await openScreen(page, '#/series', /^Vaste reserveringen/);
    await page.getByRole('button', { name: UI.stop, exact: true }).click();
    const sheet = page.getByRole('dialog', { name: UI.stop });
    await expect(sheet.getByText(UI.threeRemoved)).toBeVisible();
    const kept = await page.request.get('/api/series');
    expect(((await kept.json()) as { items: unknown[] }).items, 'the preview stopped nothing').toHaveLength(1);
    await sheet.getByRole('button', { name: UI.stop, exact: true }).click();
    await expect(page.getByText(UI.stopped, { exact: true })).toBeVisible();
    await expect(scope.getByText(UI.none, { exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: NAV_NAME })).toBeVisible();
    await page.waitForLoadState('networkidle');
  });

  await test.step('the Agenda has no standing reservation left', async () => {
    await openScreen(page, `#/?view=day&date=${first.date}`, /^Agenda/);
    await expect(scope.getByText(UI.standing, { exact: true })).toHaveCount(0);
  });
});
