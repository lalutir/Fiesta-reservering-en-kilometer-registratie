// The bug report of an error, in a real browser at both phone widths. A screen whose request the SERVER answers with a 500 (made
// with page.route(), carrying a request id like the real server's) offers the sheet "Er ging iets mis"; the sheet shows the steps
// that will be sent, one can be left out, Melden posts exactly what is shown and the stand-in for GitHub
// (scripts/github-stand-in.mjs, started by playwright.config.ts) ends up with exactly one issue with the expected title, labels
// and marker. In "Nooit" nothing is offered. Nothing here reaches the real GitHub: the app is pointed at the stand-in with a
// fake token.
//
// The guard in ./fixtures.ts fails on any 5xx and on any bug report, so this spec says what it provokes: the one routed 500
// (guard.serverErrors, forgiven once, by method and path) and the one report (guard.reports). Every other spec of the suite
// asks for neither, so a false positive of the reporter anywhere else fails that spec. Role-, label- and text-based locators.
import type { Page } from '@playwright/test';
import { expect, expectNoHorizontalScroll, test, viaMore } from './fixtures.ts';
import { signInAsAdmin } from './session.ts';

/** What a person reads on screen (public/strings.js). When the wording changes, change it here only. */
const UI = {
  title: 'Er ging iets mis',
  api: 'De server gaf een foutmelding.',
  steps: 'Je laatste stappen',
  omit: /^Laat deze stap weg/,
  omitted: 'Weggelaten',
  note: 'Wil je er zelf iets bij zetten?',
  notice: 'Let op: de foutmelding komt op GitHub te staan',
  send: 'Melden',
  notNow: 'Niet nu',
  sent: 'Bedankt, de foutmelding is verstuurd.',
  view: 'Bekijk op GitHub',
  cardTitle: 'Fouten melden',
  choice: 'Wat doet de app bij een fout?',
  never: 'Nooit',
  saved: 'Keuze bewaard.',
} as const;

/** The 500 the spec makes, per phone: a different request on each, so the two phones are two different bugs. */
const TARGETS: Record<string, { hash: string; path: string; screen: string }> = {
  'mobile-390': { hash: '#/tickets', path: '/api/tickets', screen: 'Verkeersboetes' },
  'mobile-320': { hash: '#/fuel', path: '/api/fuel', screen: 'Brandstof en kosten' },
};
const REQUEST_ID = '0123456789ab';

/** The server breaks on a GET of this path (a 500 with a request id like the real server's); any other request goes on as usual. */
async function breakGet(page: Page, path: string): Promise<void> {
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 500, headers: { 'x-request-id': REQUEST_ID }, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'internal' } }) })
        : route.fallback(),
  );
}

interface Issue {
  number: number;
  state: string;
  title: string;
  body: string;
  labels: string[];
  comments: string[];
}

test('a server error that carries the server\'s request id is offered, shown as it will be sent, and becomes exactly one issue', async ({ page, request, guard }, testInfo) => {
  const target = TARGETS[testInfo.project.name];
  expect(target, 'a target for this phone').toBeTruthy();
  if (!target) return;
  const standIn = process.env['E2E_GITHUB_URL'] ?? '';
  expect(standIn, 'the config exports the address of the GitHub stand-in').not.toBe('');
  const width = testInfo.project.name.replace('mobile-', '');
  guard.serverErrors = [{ method: 'GET', path: target.path }];
  guard.reports = 1;
  await request.post(`${standIn}/__reset`);

  await signInAsAdmin(page);
  await page.waitForLoadState('networkidle');
  await breakGet(page, target.path);
  await page.evaluate(`window.location.hash = ${JSON.stringify(target.hash)}`);

  const sheet = page.getByRole('dialog', { name: UI.title });
  await expect(sheet, 'the server broke, so the sheet is offered').toBeVisible({ timeout: 10_000 });
  await expectNoHorizontalScroll(page, `the report sheet at ${width}`);

  await test.step('the sheet says what happened, shows the steps and the public line, and its buttons can be hit', async () => {
    await expect(sheet.getByText(UI.api)).toBeVisible();
    await expect(sheet.getByRole('heading', { name: UI.steps })).toBeVisible();
    await expect(sheet.getByText(UI.notice)).toBeVisible();
    await expect(sheet.getByText(`GET ${target.path}`).first()).toBeVisible();
    await expect(sheet.getByText(REQUEST_ID).first()).toBeVisible();
    for (const button of [sheet.getByRole('button', { name: UI.send }), sheet.getByRole('button', { name: UI.notNow }), sheet.getByRole('button', { name: UI.omit }).first()]) {
      await button.scrollIntoViewIfNeeded();
      const box = await button.boundingBox();
      expect(box?.height ?? 0, `a button of the sheet at ${width}`).toBeGreaterThanOrEqual(44);
    }
  });

  const count = await sheet.getByRole('button', { name: UI.omit }).count();
  expect(count, 'there are steps to show').toBeGreaterThanOrEqual(2);

  await test.step('a step that is left out says so in words and is absent from the request', async () => {
    await sheet.getByRole('button', { name: UI.omit }).first().click();
    // Every step has the word, hidden until it is left out: exactly one of them is on screen now.
    await expect(sheet.getByText(UI.omitted, { exact: true }).filter({ visible: true })).toHaveCount(1);
    await expect(sheet.getByText(`${count - 1} stappen worden meegestuurd.`)).toBeVisible();
    await sheet.getByLabel(UI.note).fill(`E2E notitie ${testInfo.project.name}`);
  });

  const posted = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/feedback/error');
  await sheet.getByRole('button', { name: UI.send }).click();
  const body = (await posted).postDataJSON() as {
    kind: string;
    screen: string;
    api: { method: string; path: string; status: number; requestId: string };
    steps: Array<{ kind: string; text?: string }>;
    note: string;
  };

  await test.step('what was posted is what was shown', async () => {
    expect(body.kind).toBe('api');
    expect(body.api).toMatchObject({ method: 'GET', path: target.path, status: 500, requestId: REQUEST_ID });
    expect(body.steps, 'one step was left out').toHaveLength(count - 1);
    expect(body.note).toBe(`E2E notitie ${testInfo.project.name}`);
    expect(JSON.stringify(body), 'no typed value, no secret').not.toMatch(/password|wachtwoord|pat_|Bearer/i);
  });

  await expect(page.getByText(UI.sent), 'the person is thanked').toBeVisible();
  await expect(page.getByRole('button', { name: UI.view }), 'with a way to the issue').toBeVisible();
  await expect(sheet).toHaveCount(0);

  await test.step('the stand-in for GitHub holds exactly the expected issue', async () => {
    const issues = (await (await request.get(`${standIn}/__issues`)).json()) as Issue[];
    expect(issues, 'one issue').toHaveLength(1);
    const issue = issues[0] as Issue;
    expect(issue.title).toMatch(new RegExp(` - Fout op ${target.screen}: GET ${target.path} gaf 500$`));
    expect(issue.labels).toEqual(['bug', 'via-app', 'auto-report']);
    expect(issue.body.split('\n')[0]).toMatch(/^<!-- error-fingerprint: [0-9a-f]{16} -->$/);
    expect(issue.body).toContain('## Steps before the error');
    expect(issue.body.match(/^\d+\. \[-\d+ s\] /gm) ?? [], 'the steps in the issue are the steps that were sent').toHaveLength(count - 1);
    expect(issue.body).toContain(`E2E notitie ${testInfo.project.name}`);
    expect(issue.comments).toEqual([]);
    const calls = (await (await request.get(`${standIn}/__calls`)).json()) as Array<{ method: string; path: string; authorized: boolean }>;
    expect(calls.every((c) => c.authorized), 'every call carried the right token').toBe(true);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(JSON.stringify(calls), 'the token is never kept').not.toContain('ghtest-');
  });
});

test('with the choice "Nooit" a server error offers nothing and sends nothing', async ({ page, request, guard }, testInfo) => {
  const target = TARGETS[testInfo.project.name];
  expect(target, 'a target for this phone').toBeTruthy();
  if (!target) return;
  const standIn = process.env['E2E_GITHUB_URL'] ?? '';
  // The spec makes one 500 on purpose and no report: any report or sheet fails it.
  guard.serverErrors = [{ method: 'GET', path: target.path }];
  await request.post(`${standIn}/__reset`);

  await signInAsAdmin(page);
  await viaMore(page, 'Account');
  await expect(page.getByRole('heading', { name: UI.cardTitle }), 'the card is on the Account page').toBeVisible();
  await expectNoHorizontalScroll(page, `the error report card at ${testInfo.project.name}`);
  const choice = page.getByRole('group', { name: UI.choice });
  await choice.getByRole('button', { name: UI.never }).click();
  await expect(choice.getByRole('button', { name: UI.never })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(UI.saved).first()).toBeVisible();

  await breakGet(page, target.path);
  await page.evaluate(`window.location.hash = ${JSON.stringify(target.hash)}`);
  await expect(page.getByRole('alert').filter({ hasText: 'Er ging iets mis op de server.' }), 'the screen says what failed, in its usual way').toBeVisible();
  await expect(page.getByRole('button', { name: 'Meld dit probleem' }), 'and has no report button').toHaveCount(0);
  // The offer would come 1.5 seconds after the failure: wait it out.
  await page.waitForTimeout(3000);
  await expect(page.getByRole('dialog', { name: UI.title })).toHaveCount(0);
  const issues = (await (await request.get(`${standIn}/__issues`)).json()) as Issue[];
  expect(issues, 'nothing reached GitHub').toEqual([]);
});
