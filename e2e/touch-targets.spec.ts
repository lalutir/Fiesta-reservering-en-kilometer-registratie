// What the design promises about touch and text, measured in a real browser at both phone widths: every link, button and
// field on every key screen is at least 44 by 44 CSS px (the exceptions are the ones docs/DESIGN.md lists, "Targets under
// 44 px"), no text is cut off by its own box, nothing sticks out sideways, and a long word wraps instead of widening the page.
// The unit tests can pin the CSS rules; only a browser can say what they add up to.
//
// Nothing here finds elements by markup: the screens are opened by their address and their title, the forms by their labels.
// The measuring script walks every element and reads boxes, which is what it is for; it has no CSS selectors (the suite bans
// them, see test/ci.test.ts) and tells visually hidden text from visible text by its size, not by a class. The two exceptions
// that DESIGN.md names and that no size can express are written out in EXEMPT_CLASSES: if a class is renamed the cells or the
// table wrapper are measured like everything else and this fails loudly, which is the moment to update DESIGN.md and this list.
// A failing check is a rule to fix in public/style.css, never a reason to loosen this list.
import { NAV_NAME, expect, expectNoHorizontalScroll, test } from './fixtures.ts';
import { addHolder, removeHolder, type Holder } from './household.ts';
import { openScreen, signInAsAdmin } from './session.ts';
import type { Page } from '@playwright/test';

/** The screens of the member app a person uses with a thumb. The hash is the address, the title is what the tab says. */
const SCREENS: ReadonlyArray<{ name: string; hash: string; title: RegExp }> = [
  { name: 'Start', hash: '#/home', title: /^Start/ },
  { name: 'Agenda, list', hash: '#/', title: /^Agenda/ },
  { name: 'Agenda, month', hash: '#/?view=month', title: /^Agenda/ },
  { name: 'Boeken', hash: '#/reserve', title: /^Boeken/ },
  { name: 'Boeken, Wekelijks (the weekday chips and the preview)', hash: '#/reserve?mode=weekly', title: /^Boeken/ },
  { name: 'Vaste reserveringen', hash: '#/series', title: /^Vaste reserveringen/ },
  { name: 'Ritten (the drive form and the kilometre check)', hash: '#/usage', title: /^Ritten/ },
  { name: 'Brandstof en kosten', hash: '#/fuel', title: /^Brandstof en kosten/ },
  { name: 'Verkeersboetes', hash: '#/tickets', title: /^Verkeersboetes/ },
  { name: 'Statistieken', hash: '#/stats', title: /^Statistieken/ },
  { name: 'Inbox', hash: '#/inbox', title: /^Inbox/ },
  { name: 'Historie', hash: '#/history', title: /^Historie/ },
  { name: 'Auto', hash: '#/car', title: /^Auto/ },
  { name: 'Feedback', hash: '#/feedback', title: /^Feedback/ },
  { name: 'Account', hash: '#/account', title: /^Account/ },
  { name: 'Meer', hash: '#/more', title: /^Meer/ },
];

interface Measured {
  coarse: boolean;
  small: string[];
  clipped: string[];
  sticksOut: string[];
}

/**
 * Runs in the page. A string, not a function: this project's TypeScript setup for tests has no DOM types.
 *  - EXEMPT_CLASSES: 'cal-cell' is a day of the month grid (38 by 52 px, the whole cell is the target), 'table-wrap' is the box
 *    in which an admin table scrolls sideways on purpose.
 *  - A checkbox is measured by its label (the label is the target). A link inside running text is inline. Anything that is only
 *    a pixel or two wide is visually hidden text, and anything entirely above or left of the window (the skip link, until it
 *    has focus) is not on screen.
 */
const MEASURE = `(() => {
  const EXEMPT_CLASSES = ['cal-cell', 'table-wrap'];
  const root = document.documentElement;
  const out = { coarse: window.matchMedia('(pointer: coarse)').matches, small: [], clipped: [], sticksOut: [] };
  const words = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || el.tagName).trim().split(' ').filter(Boolean).join(' ').slice(0, 40);
  const hidden = (el) => { const r = el.getBoundingClientRect(); return r.width <= 2 || r.height <= 2; };
  const onScreen = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.bottom > 0 && r.right > 0;
  };
  const within = (el, name) => { for (let p = el; p; p = p.parentElement) if (p.classList.contains(name)) return true; return false; };
  const exempt = (el) => EXEMPT_CLASSES.some((name) => within(el, name));
  const isTarget = (el) => {
    const tag = el.tagName;
    if (tag === 'INPUT') return el.getAttribute('type') !== 'hidden';
    return tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY' || (tag === 'A' && el.hasAttribute('href')) || el.getAttribute('role') === 'button';
  };
  for (const el of document.body.getElementsByTagName('*')) {
    if (!onScreen(el) || hidden(el)) continue;
    if (isTarget(el) && !exempt(el) && !(el.tagName === 'A' && getComputedStyle(el).display === 'inline')) {
      const label = (el.tagName === 'INPUT' && el.labels && el.labels[0] && (el.type === 'checkbox' || el.type === 'radio')) ? el.labels[0] : el;
      const r = label.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) out.small.push(el.tagName.toLowerCase() + ' "' + words(el) + '" ' + Math.round(r.width) + 'x' + Math.round(r.height));
    }
    const cs = getComputedStyle(el);
    const cuts = cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.textOverflow === 'ellipsis';
    if (cuts && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) out.clipped.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 30) + ' "' + words(el) + '"');
    const r = el.getBoundingClientRect();
    if (r.right > root.clientWidth + 1 && !within(el, 'table-wrap')) out.sticksOut.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 30) + ' "' + words(el) + '"');
  }
  out.small = out.small.slice(0, 30);
  out.clipped = out.clipped.slice(0, 20);
  out.sticksOut = out.sticksOut.slice(0, 20);
  return out;
})()`;

async function measure(page: Page): Promise<Measured> {
  return (await page.evaluate(MEASURE)) as Measured;
}

function expectFits(m: Measured, where: string): void {
  expect.soft(m.small, `${where}: links, buttons or fields under 44 by 44 CSS px`).toEqual([]);
  expect.soft(m.clipped, `${where}: text cut off by its own box`).toEqual([]);
  expect.soft(m.sticksOut, `${where}: something reaches past the right edge of the window`).toEqual([]);
}

test('the sign-in page: 44 px targets, nothing cut off', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Inloggen' })).toBeVisible();
  const m = await measure(page);
  expect(m.coarse, 'the browser reports a touch screen, so the compact buttons are at their touch size').toBe(true);
  expectFits(m, 'sign-in');
  await expectNoHorizontalScroll(page, 'sign-in');
});

test('every key screen of the member app keeps 44 px targets, cuts no text and sticks out nowhere', async ({ page }) => {
  await signInAsAdmin(page);
  for (const screen of SCREENS) {
    await test.step(screen.name, async () => {
      await openScreen(page, screen.hash, screen.title);
      expectFits(await measure(page), screen.name);
      await expectNoHorizontalScroll(page, screen.name);
    });
  }
});

test('the admin page keeps 44 px targets on a phone, in each of its four sections', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto('/admin/');
  await expect(page.getByRole('heading', { name: 'Admin', exact: true })).toBeVisible();
  for (const section of ['Gebruikers', 'Reserveringen', 'Ritten', 'Bewaartermijn']) {
    await test.step(section, async () => {
      await page.getByRole('button', { name: section, exact: true }).click();
      await page.waitForLoadState('networkidle');
      expectFits(await measure(page), `admin ${section}`);
      await expectNoHorizontalScroll(page, `admin ${section}`);
    });
  }
});

test('a long word in a ticket wraps inside its card instead of widening the page, and the ticket can be removed again', async ({ page }) => {
  // One unbroken word of 120 characters: longer than any phone is wide, so only wrapping can keep it on screen.
  const word = 'Snelheidsovertredingbuitenbebouwdekom'.repeat(3) + 'X'.repeat(9);
  await signInAsAdmin(page);
  await openScreen(page, '#/tickets', /^Verkeersboetes/);
  await page.getByLabel('Reden (optioneel)').fill(word);
  await page.getByRole('button', { name: 'Verkeersboete opslaan' }).click();
  await expect(page.getByText('Verkeersboete opgeslagen.')).toBeVisible();
  await expect(page.getByText(word)).toBeVisible();
  await page.waitForLoadState('networkidle');
  expectFits(await measure(page), 'a ticket with a long word');
  await expectNoHorizontalScroll(page, 'a ticket with a long word');

  // Leave the database as it was found: the other specs share it.
  await page.getByRole('article').filter({ hasText: word }).getByRole('button', { name: /^Verwijder/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Verwijderen', exact: true }).click();
  await expect(page.getByText('Verkeersboete verwijderd.')).toBeVisible();
  await expect(page.getByText(word)).toHaveCount(0);
});

test('the Account page and the admin Users tab keep 44 px targets with a calendar link, a token in the list and every sheet that goes with them', async ({ page }, testInfo) => {
  // Short on purpose: a value longer than its field scrolls inside it, which the "cut off" measurement would report.
  const name = `E2E 44px ${testInfo.project.name.slice(-3)}`;
  await signInAsAdmin(page);
  await openScreen(page, '#/account', /^Account/);

  await test.step('a calendar link is on the page', async () => {
    await page.getByRole('button', { name: 'Agendalink maken' }).click();
    await expect(page.getByLabel('Jouw agendalink')).toBeVisible();
    await page.waitForLoadState('networkidle');
    expectFits(await measure(page), 'account with a calendar link');
    await expectNoHorizontalScroll(page, 'account with a calendar link');
  });

  await test.step('the sheet that makes a token, and the sheet that shows it once', async () => {
    await page.getByRole('button', { name: 'Token maken' }).click();
    const form = page.getByRole('dialog', { name: 'Nieuw toegangstoken' });
    await expect(form).toBeVisible();
    await form.getByLabel('Naam van het token').fill(name);
    expectFits(await measure(page), 'the make-a-token sheet');
    await expectNoHorizontalScroll(page, 'the make-a-token sheet');
    await form.getByRole('button', { name: 'Token maken' }).click();
    const shown = page.getByRole('dialog', { name: 'Je nieuwe token' });
    await expect(shown).toBeVisible();
    expectFits(await measure(page), 'the sheet that shows the token');
    await expectNoHorizontalScroll(page, 'the sheet that shows the token');
    await shown.getByRole('button', { name: 'Klaar' }).click();
    await expect(shown).toBeHidden();
  });

  await test.step('the token in the list, and the question before it is revoked', async () => {
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    expectFits(await measure(page), 'account with a token in the list');
    await expectNoHorizontalScroll(page, 'account with a token in the list');
    await page.getByRole('button', { name: `Intrekken: token ${name}` }).click();
    const sure = page.getByRole('dialog');
    await expect(sure).toBeVisible();
    expectFits(await measure(page), 'the question before a token is revoked');
    await expectNoHorizontalScroll(page, 'the question before a token is revoked');
    await sure.getByRole('button', { name: 'Annuleren' }).click();
    await expect(sure).toBeHidden();
  });

  await test.step('the admin Users tab lists the token among every token of the household', async () => {
    await page.goto('/admin/');
    await expect(page.getByRole('heading', { name: 'Admin', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Gebruikers', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Toegangstokens', exact: true })).toBeVisible();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expectFits(await measure(page), 'admin Users tab with a token');
    await expectNoHorizontalScroll(page, 'admin Users tab with a token');
  });

  // Leave the database as it was found: the other specs share it. Back to the Account page of the member app.
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: NAV_NAME })).toBeVisible();
  await openScreen(page, '#/account', /^Account/);
  await page.getByRole('button', { name: `Intrekken: token ${name}` }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Intrekken', exact: true }).click();
  await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Link uitzetten' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Link uitzetten', exact: true }).click();
  await expect(page.getByText('Je hebt nog geen agendalink.', { exact: true })).toBeVisible();
});

test('the Feedback screen keeps 44 px targets, cuts no text and sticks out nowhere in the dark theme too, empty and with its errors showing', async ({ page }) => {
  // Nothing here is sent: the form is stopped on the screen, so the guard has nothing to complain about.
  const background = async (): Promise<string> => (await page.evaluate('getComputedStyle(document.body).backgroundColor')) as string;
  await page.emulateMedia({ colorScheme: 'light' });
  await signInAsAdmin(page);
  await openScreen(page, '#/feedback', /^Feedback/);
  const light = await background();
  await test.step('the page follows the phone into the dark theme', async () => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(background, 'the page is another colour in the dark').not.toBe(light);
  });
  await test.step('the empty form', async () => {
    await expect(page.getByLabel('Titel')).toBeVisible();
    expectFits(await measure(page), 'Feedback in the dark');
    await expectNoHorizontalScroll(page, 'Feedback in the dark');
  });
  await test.step('the form with both of its errors showing', async () => {
    await page.getByRole('button', { name: 'Versturen' }).click();
    await expect(page.getByText('Verplicht.')).toHaveCount(2);
    expectFits(await measure(page), 'Feedback in the dark with errors');
    await expectNoHorizontalScroll(page, 'Feedback in the dark with errors');
  });
});

test('a standing reservation keeps 44 px targets: its card, the change and stop sheets, and the question on an Agenda card', async ({ page }) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());
  const [year = 0, month = 1, day = 1] = today.split('-').map(Number);
  // Noon UTC, so the date and its weekday cannot slip over a day boundary. Two weeks out and early in the morning: far from the
  // slots the other specs use (and the series is stopped again at the end, the database is shared).
  const at = (days: number): Date => new Date(Date.UTC(year, month - 1, day + days, 12));
  const first = at(16);
  await signInAsAdmin(page);
  const made = await page.request.post('/api/series', {
    data: { weekdays: [(first.getUTCDay() + 6) % 7], intervalWeeks: 1, startTime: '07:00', endTime: '08:00', firstDate: first.toISOString().slice(0, 10), endDate: at(30).toISOString().slice(0, 10), note: '' },
  });
  expect(made.status(), 'the series for this test').toBe(201);
  const { series } = (await made.json()) as { series: { id: number } };

  try {
    await test.step('the card on the Vaste reserveringen screen', async () => {
      await openScreen(page, '#/series', /^Vaste reserveringen/);
      await expect(page.getByRole('button', { name: 'Serie stoppen', exact: true })).toBeVisible();
      expectFits(await measure(page), 'a standing reservation card');
      await expectNoHorizontalScroll(page, 'a standing reservation card');
    });

    await test.step('the sheet that changes the rule, with its weekday chips and its preview', async () => {
      await page.getByRole('button', { name: 'Wijzigen', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'Vaste reservering wijzigen' });
      await expect(sheet).toBeVisible();
      await expect(sheet.getByText('Even controleren.')).toHaveCount(0);
      // The preview has been answered, so closing the sheet aborts nothing (an aborted request counts as a failed one).
      await page.waitForLoadState('networkidle');
      expectFits(await measure(page), 'the change sheet');
      await expectNoHorizontalScroll(page, 'the change sheet');
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
    });

    await test.step('the sheet that stops it', async () => {
      await page.getByRole('button', { name: 'Serie stoppen', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'Serie stoppen' });
      await expect(sheet).toBeVisible();
      await expect(sheet.getByText('Even controleren.')).toHaveCount(0);
      await page.waitForLoadState('networkidle');
      expectFits(await measure(page), 'the stop sheet');
      await expectNoHorizontalScroll(page, 'the stop sheet');
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
    });

    await test.step('the question on a card of the Agenda, and the month with its mark', async () => {
      await openScreen(page, `#/?view=day&date=${first.toISOString().slice(0, 10)}`, /^Agenda/);
      await page.getByRole('button', { name: /^Wijzigen/ }).click();
      const question = page.getByRole('dialog', { name: 'Dit is een vaste reservering' });
      await expect(question).toBeVisible();
      expectFits(await measure(page), 'the scope question');
      await expectNoHorizontalScroll(page, 'the scope question');
      await page.keyboard.press('Escape');
      await expect(question).toBeHidden();
      await openScreen(page, `#/?view=month&date=${first.toISOString().slice(0, 10)}`, /^Agenda/);
      expectFits(await measure(page), 'the month view with a standing reservation');
      await expectNoHorizontalScroll(page, 'the month view with a standing reservation');
    });
  } finally {
    await page.request.post(`/api/series/${series.id}/stop`, { data: {} });
  }
});

// ---------------------------------------------------------------- an aanvraag (a claim on a standing reservation)

let holder: Holder | undefined;

test.afterEach(async ({ page }) => {
  await removeHolder(page, holder);
  holder = undefined;
});

test('an aanvraag keeps 44 px targets: the offer on Boeken, the waiting card, the holder\'s Inbox with its two answers, the question before saying yes and the line on the holder\'s date', async ({ page, browser, guard }, testInfo) => {
  // The offer comes with one designed 409 (see problems.claimOffers in ./fixtures.ts); nothing else may go wrong.
  guard.claimOffers = 1;
  await signInAsAdmin(page);
  // Two weeks out and late in the morning: far from the slots the other specs use (the holder is removed again at the end).
  holder = await addHolder(browser, page, testInfo, { days: 19, startTime: '10:30', endTime: '11:30' });
  const { name, date } = holder;
  const theirs = holder.page;

  await test.step('Boeken with the offer', async () => {
    await openScreen(page, '#/reserve', /^Boeken/);
    await page.getByLabel('Van: Datum', { exact: true }).fill(date);
    await page.getByLabel('Van: Tijd', { exact: true }).fill('10:30');
    await page.getByLabel('Tot: Datum', { exact: true }).fill(date);
    await page.getByLabel('Tot: Tijd', { exact: true }).fill('11:30');
    await page.getByRole('button', { name: 'Reserveren', exact: true }).click();
    await expect(page.getByRole('button', { name: `Vraag ${name} om akkoord` })).toBeFocused();
    expectFits(await measure(page), 'Boeken with the offer');
    await expectNoHorizontalScroll(page, 'Boeken with the offer');
  });

  await test.step('the Inbox of the person who asked', async () => {
    await page.getByRole('button', { name: `Vraag ${name} om akkoord` }).click();
    await expect(page.getByText(`Wacht op akkoord van ${name}`)).toBeVisible();
    await page.waitForLoadState('networkidle');
    expectFits(await measure(page), 'the Inbox with an aanvraag waiting');
    await expectNoHorizontalScroll(page, 'the Inbox with an aanvraag waiting');
  });

  await test.step('the holder\'s Inbox and the question before saying yes', async () => {
    await openScreen(theirs, '#/inbox', /^Inbox/);
    await expect(theirs.getByRole('button', { name: 'Akkoord geven', exact: true })).toBeVisible();
    expectFits(await measure(theirs), 'the holder\'s Inbox');
    await expectNoHorizontalScroll(theirs, 'the holder\'s Inbox');
    await theirs.getByRole('button', { name: 'Akkoord geven', exact: true }).click();
    const sure = theirs.getByRole('dialog');
    await expect(sure).toBeVisible();
    expectFits(await measure(theirs), 'the question before saying yes');
    await expectNoHorizontalScroll(theirs, 'the question before saying yes');
    // Nothing is answered here: the next step looks at the waiting aanvraag from the holder's own date.
    await sure.getByRole('button', { name: 'Annuleren' }).click();
    await expect(sure).toBeHidden();
  });

  await test.step('the line on the holder\'s own date, and the admin Reserveringen tab with its mark', async () => {
    await openScreen(theirs, `#/?view=day&date=${date}`, /^Agenda/);
    await expect(theirs.getByRole('link', { name: /^Aanvraag van / })).toBeVisible();
    expectFits(await measure(theirs), 'the holder\'s date with an aanvraag on it');
    await expectNoHorizontalScroll(theirs, 'the holder\'s date with an aanvraag on it');
    await page.goto('/admin/');
    await page.getByRole('button', { name: 'Reserveringen', exact: true }).click();
    await expect(page.getByText(`Aanvraag aan ${name}: wacht op akkoord`)).toBeVisible();
    await page.waitForLoadState('networkidle');
    expectFits(await measure(page), 'the admin Reserveringen tab with an aanvraag');
    await expectNoHorizontalScroll(page, 'the admin Reserveringen tab with an aanvraag');
  });
});
