// The Feedback screen in a real browser at both phone widths: it is one tap beyond Meer, a form that is wrong is stopped
// on the screen (nothing is sent), and a good one sends exactly one issue to the stand-in for GitHub
// (scripts/github-stand-in.mjs, started by playwright.config.ts) and thanks the person with a link. Nothing here ever
// reaches the real GitHub: the app under test is pointed at the stand-in with a fake token.
//
// The two phone projects share one server and one admin, and the server keeps the same text for ten minutes to catch a
// double tap. Each project therefore types its own words (its name is in them), and the stand-in's list of calls is
// cleared first. Failure paths (401, 403, 429, 5xx, a timeout) are covered by the API and view tests: this suite's guard
// fails on any 4xx or 5xx, so it must not provoke one. Role-, label- and text-based locators only.
import { NAV_NAME, expect, expectNoHorizontalScroll, test, viaMore } from './fixtures.ts';
import { signInAsAdmin } from './session.ts';

/** What a person reads on screen (see public/strings.js). When the wording changes, change it here only. */
const UI = {
  title: 'Feedback',
  type: 'Soort',
  titleLabel: 'Titel',
  description: 'Beschrijving',
  send: 'Versturen',
  required: 'Verplicht.',
  sent: 'Bedankt, je feedback is verstuurd.',
  view: 'Bekijk op GitHub',
  notice: 'Je tekst en je naam komen op GitHub te staan',
} as const;

interface StandInCall {
  method: string;
  path: string;
  authorized: boolean;
  body: { title: string; body: string; labels: string[] } | null;
}

test('Feedback: one tap beyond Meer, a wrong form is stopped on screen, a good one sends one issue and thanks the person with a link', async ({ page, request }, testInfo) => {
  const standIn = process.env['E2E_GITHUB_URL'] ?? '';
  expect(standIn, 'the config exports the address of the GitHub stand-in').not.toBe('');
  const calls = async (): Promise<StandInCall[]> => (await (await request.get(`${standIn}/__calls`)).json()) as StandInCall[];
  await request.post(`${standIn}/__reset`);

  const who = testInfo.project.name;
  const title = `E2E titel ${who}`;
  const description = `E2E beschrijving ${who}: het formulier werkt op deze breedte.`;
  const width = testInfo.project.name.replace('mobile-', '');

  await signInAsAdmin(page);
  await viaMore(page, UI.title);
  await expect(page.getByRole('heading', { name: UI.title, exact: true })).toBeVisible();
  await expect(page).toHaveTitle(/^Feedback/);
  await expectNoHorizontalScroll(page, `Feedback at ${width}`);

  await test.step('the form says what it is for and warns before anything is sent that the text can be public', async () => {
    await expect(page.getByLabel(UI.type)).toBeVisible();
    await expect(page.getByLabel(UI.titleLabel)).toBeVisible();
    await expect(page.getByLabel(UI.description)).toBeVisible();
    await expect(page.getByText(UI.notice)).toBeVisible();
    await expect(page.getByText('0 van 120 tekens')).toBeVisible();
    await expect(page.getByText('0 van 5000 tekens')).toBeVisible();
  });

  await test.step('an empty form is stopped by the screen: both fields say so, nothing is sent', async () => {
    await page.getByRole('button', { name: UI.send }).click();
    await expect(page.getByText(UI.required)).toHaveCount(2);
    await expect(page.getByLabel(UI.titleLabel)).toBeFocused();
    await page.getByLabel(UI.titleLabel).fill('Zie #12');
    await page.getByLabel(UI.description).fill(description);
    await page.getByRole('button', { name: UI.send }).click();
    await expect(page.getByText('@naam of #nummer', { exact: false }).first()).toBeVisible();
    expect(await calls(), 'nothing reached GitHub').toEqual([]);
    await expectNoHorizontalScroll(page, `Feedback with errors at ${width}`);
  });

  await test.step('a good form sends one issue, thanks the person with a link and empties the form', async () => {
    await page.getByLabel(UI.type).selectOption({ label: 'Idee' });
    await page.getByLabel(UI.titleLabel).fill(title);
    await expect(page.getByText(`${title.length} van 120 tekens`)).toBeVisible();
    await page.getByRole('button', { name: UI.send }).click();
    await expect(page.getByText(UI.sent).first()).toBeVisible();
    const link = page.getByRole('link', { name: UI.view });
    await expect(link).toHaveAttribute('href', 'https://github.com/e2e/car-app/issues/1');
    await expect(page.getByLabel(UI.titleLabel)).toHaveValue('');
    await expect(page.getByLabel(UI.description)).toHaveValue('');
    await expect(page.getByLabel(UI.type)).toHaveValue('bug');
    await expectNoHorizontalScroll(page, `Feedback after sending at ${width}`);

    const received = await calls();
    expect(received).toHaveLength(1);
    const [call] = received as [StandInCall];
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/repos/e2e/car-app/issues');
    expect(call.authorized, 'the stand-in saw the fake token').toBe(true);
    expect(call.body?.title).toBe(`${process.env['E2E_ADMIN_USERNAME']} - ${title}`);
    expect(call.body?.labels).toEqual(['enhancement', 'via-app']);
    expect(call.body?.body).toContain(description);
  });

  await test.step('the bar of places is still there, and Meer is the place that is lit', async () => {
    const nav = page.getByRole('navigation', { name: NAV_NAME });
    await expect(nav.getByRole('link', { name: /^Meer/ })).toHaveAttribute('aria-current', 'page');
  });
});
