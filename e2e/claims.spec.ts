// An aanvraag between two people in a real browser at both phone widths. Bram holds a standing reservation (made in his own
// signed-in browser context: a series is for yourself only). The admin asks for the same time on Boeken, which is refused
// once by design (the one 409 this spec lets the guard pass, see problems.claimOffers in ./fixtures.ts) and then offered as
// an aanvraag; Bram answers in his Inbox through the confirm sheet; the admin then finds the time as a confirmed booking in
// the Agenda, taken over from Bram, and Bram's date is gone. Both pages carry the page guard (no console error, no failed
// request, no other response of 400 or more, no sideways scroll), and the two phone projects share one database, so
// ./household.ts removes the claim, the series and the person afterwards, also when a step failed.
// (test/claims-view.test.ts runs the same screens against the fake page; this is the browser.)
//
// Role-, label- and text-based locators only. What a person reads is in UI (public/strings.js).
import { NAV_NAME, expect, expectNoHorizontalScroll, test } from './fixtures.ts';
import { addHolder, expectHolderClean, removeHolder, type Holder } from './household.ts';
import { openScreen, signInAsAdmin } from './session.ts';

const UI = {
  newReservation: 'Nieuwe reservering',
  fromDate: 'Van: Datum',
  fromTime: 'Van: Tijd',
  untilDate: 'Tot: Datum',
  untilTime: 'Tot: Tijd',
  reserve: 'Reserveren',
  approve: 'Akkoord geven',
  yourClaims: 'Jouw aanvragen',
  claimsForYou: 'Aanvragen voor je vaste reserveringen',
  approved: 'Akkoord gegeven. De tijd is nu van de ander.',
  inbox: /^Inbox/,
  agenda: /^Agenda/,
} as const;

// Two weeks out and mid-morning: far from the slots the other specs use.
const DAYS = 18;
let holder: Holder | undefined;

test.afterEach(async ({ page }) => {
  await removeHolder(page, holder);
  holder = undefined;
});

test('asking the holder of a standing reservation for their time: refused once with an offer, asked, approved in the Inbox, taken over', async ({ page, browser, guard }, testInfo) => {
  // The one designed answer of this journey: POST /api/reservations -> 409 with an offer. Nothing else may go wrong.
  guard.claimOffers = 1;
  await signInAsAdmin(page);
  const me = (await (await page.request.get('/api/auth/me')).json()) as { user: { displayName: string } };
  holder = await addHolder(browser, page, testInfo, { days: DAYS, startTime: '09:00', endTime: '10:00' });
  const { name, date } = holder;
  const scope = page.getByRole('main');
  const theirs = holder.page;

  await test.step('Boeken: the time is held by a standing reservation, so the answer is an offer and the typed times stay', async () => {
    await openScreen(page, '#/reserve', /^Boeken/);
    await expect(page.getByRole('heading', { name: UI.newReservation })).toBeVisible();
    await page.getByLabel(UI.fromDate, { exact: true }).fill(date);
    await page.getByLabel(UI.fromTime, { exact: true }).fill('09:00');
    await page.getByLabel(UI.untilDate, { exact: true }).fill(date);
    await page.getByLabel(UI.untilTime, { exact: true }).fill('10:00');
    await page.getByRole('button', { name: UI.reserve, exact: true }).click();
    await expect(scope.getByText(`${name} heeft deze tijd vast gereserveerd`)).toBeVisible();
    await expect(scope.getByText(/Je kunt de tijd overnemen als .* akkoord gaat\./)).toBeVisible();
    const ask = scope.getByRole('button', { name: `Vraag ${name} om akkoord` });
    await expect(ask).toBeFocused();
    // One main button at a time, and the ask is not left under the fixed bar of places (focus alone scrolled it only just into the
    // window, behind the bar, on a 390 px phone).
    await expect(page.getByRole('button', { name: UI.reserve, exact: true })).toBeHidden();
    const askBox = await ask.boundingBox();
    const barBox = await page.getByRole('navigation', { name: NAV_NAME }).boundingBox();
    expect(askBox !== null && barBox !== null && askBox.y + askBox.height <= barBox.y, 'the ask is clear of the bar of places').toBe(true);
    await expect(page.getByLabel(UI.fromTime, { exact: true })).toHaveValue('09:00');
    await expectNoHorizontalScroll(page, 'Boeken with the offer');
  });

  await test.step('asking sends the request and lands in the Inbox, where it waits', async () => {
    await page.getByRole('button', { name: `Vraag ${name} om akkoord` }).click();
    await expect(page.getByText(`Aanvraag verstuurd. Je hoort het zodra ${name} antwoordt.`)).toBeVisible();
    await expect(page).toHaveTitle(UI.inbox);
    await expect(scope.getByRole('heading', { name: UI.yourClaims })).toBeVisible();
    await expect(scope.getByText(`Wacht op akkoord van ${name}`)).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page, 'the Inbox with an aanvraag waiting');
  });

  await test.step('the holder reads who asks and what falls away, and says yes after the question', async () => {
    await openScreen(theirs, '#/inbox', UI.inbox);
    const main = theirs.getByRole('main');
    await expect(main.getByRole('heading', { name: UI.claimsForYou })).toBeVisible();
    await expect(main.getByText(`Aanvraag van ${me.user.displayName}`, { exact: true })).toBeVisible();
    await expect(main.getByText(/^Als je akkoord gaat, vervalt je vaste reservering op /)).toBeVisible();
    await expectNoHorizontalScroll(theirs, 'the holder\'s Inbox');
    await main.getByRole('button', { name: UI.approve, exact: true }).click();
    const sure = theirs.getByRole('dialog');
    await expect(sure.getByText(/De tijd is dan van .*\. Dit kun je niet ongedaan maken\./)).toBeVisible();
    await expectNoHorizontalScroll(theirs, 'the question before saying yes');
    await sure.getByRole('button', { name: UI.approve, exact: true }).click();
    await expect(theirs.getByText(UI.approved, { exact: true })).toBeVisible();
    await theirs.waitForLoadState('networkidle');
  });

  await test.step('the date of the standing reservation is gone for the holder, and the time is the admin\'s in the Agenda', async () => {
    const mine = await theirs.request.get('/api/reservations');
    const { items } = (await mine.json()) as { items: Array<{ series?: { id: number } }> };
    expect(items.filter((r) => r.series?.id === holder?.seriesId), 'the released date is not booked any more').toEqual([]);
    await openScreen(page, `#/?view=day&date=${date}`, UI.agenda);
    await expect(scope.getByText(`Overgenomen van ${name}`)).toBeVisible();
    await expect(page.getByRole('navigation', { name: NAV_NAME })).toBeVisible();
    await expectNoHorizontalScroll(page, 'the Agenda with the taken-over time');
  });

  expectHolderClean(holder);
});
