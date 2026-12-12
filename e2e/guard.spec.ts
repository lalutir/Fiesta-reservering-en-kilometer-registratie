// A test for the test suite's own safety net. app.spec.ts is only as strict as its guard
// (./fixtures.ts): if the guard silently stopped noticing console errors, failed requests or error
// responses, the journey would stay green while the app breaks. So here the guard watches a page
// that is made to misbehave in one way at a time, and each way must end up in the right list.
//
// No server is involved: the page lives on a fake origin whose answers come from page.route().
// These tests use Playwright's plain `test`, not the guarded one from ./fixtures.ts, because they
// are SUPPOSED to produce problems; they assert on what the guard collected instead.
import { expect, test, type Page } from '@playwright/test';
import { NAV_NAME, expectNoHorizontalScroll, expectNoProblems, expectTabsFit, forgiveClaimOffers, forgiveExpectedServerErrors, isLoggedOutProbe, watch, type Problems } from './fixtures.ts';

const ORIGIN = 'http://guard.test';

interface Answer {
  status: number;
  body?: string;
}
/** What the fake server says to `method pathname`, or 'abort' for a connection that fails. */
type Handler = (method: string, pathname: string) => Answer | 'abort';

/** Open the fake app (a page with a viewport tag, like the real one) with the guard attached from the start. */
async function openFakeApp(page: Page, handler: Handler = () => ({ status: 200 })): Promise<Problems> {
  const problems = watch(page);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Guard</title></head><body><p>A page that is exactly as wide as the phone.</p></body></html>',
      });
      return;
    }
    const answer = handler(request.method(), pathname);
    if (answer === 'abort') {
      await route.abort('connectionrefused');
      return;
    }
    await route.fulfill({ status: answer.status, contentType: 'application/json', body: answer.body ?? '{}' });
  });
  await page.goto(`${ORIGIN}/`);
  return problems;
}

/** Call the fake server from inside the page, the way the app does. Resolves to the status, or 'failed'. */
const callApi = (page: Page, path: string, method = 'GET'): Promise<unknown> =>
  page.evaluate(`fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)} }).then((r) => r.status, () => 'failed')`);

/** Give the browser's late events (console lines arrive after the response) time to reach the guard. */
const settle = (page: Page): Promise<unknown> => page.evaluate('new Promise((resolve) => setTimeout(resolve, 200))');

// What a page that did nothing wrong has collected: the four lists of problems, no bug report sent and no report sheet seen.
const emptyLists = { consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: [], reportRequests: [], reportSheetSeen: false };

// ------------------------------------------------------------------------ nothing wrong

test('guard: a page that behaves collects nothing, whatever it logs below error level', async ({ page }) => {
  const problems = await openFakeApp(page);
  expect(await callApi(page, '/api/ok')).toBe(200);
  expect(await callApi(page, '/api/created', 'POST')).toBe(200);
  await page.evaluate("console.log('log'); console.info('info'); console.warn('warn'); console.debug('debug')");
  await settle(page);
  expect(problems).toEqual(emptyLists);
});

test('guard: 2xx answers other than 200 are not problems', async ({ page }) => {
  const problems = await openFakeApp(page, (method) => (method === 'POST' ? { status: 201 } : { status: 204, body: '' }));
  expect(await callApi(page, '/api/things', 'POST')).toBe(201);
  expect(await callApi(page, '/api/things')).toBe(204);
  await settle(page);
  expect(problems).toEqual(emptyLists);
});

// ------------------------------------------------------- the one allowed exception

test('guard: the logged-out GET /api/auth/me 401 is allowed once, as a response and as a console line', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 401 }));
  expect(await callApi(page, '/api/auth/me')).toBe(401);
  await settle(page);
  expect(problems).toEqual(emptyLists);
});

test('guard: the same probe a second time on the same page is a problem', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 401 }));
  expect(await callApi(page, '/api/auth/me')).toBe(401);
  expect(await callApi(page, '/api/auth/me')).toBe(401);
  await expect.poll(() => problems.badResponses).toEqual([`GET ${ORIGIN}/api/auth/me -> 401`]);
  await expect.poll(() => problems.consoleErrors.length, 'the second console line is not covered by the allowance').toBe(1);
});

test('guard: the allowance is per page: a new page may probe once again', async ({ browser }) => {
  const context = await browser.newContext();
  try {
    for (let i = 0; i < 2; i++) {
      const page = await context.newPage();
      const problems = await openFakeApp(page, () => ({ status: 401 }));
      expect(await callApi(page, '/api/auth/me')).toBe(401);
      await settle(page);
      expect(problems, `page ${i + 1}`).toEqual(emptyLists);
      await page.close();
    }
  } finally {
    await context.close();
  }
});

// Every status of 400 and up that is NOT that exact probe fails the test.
const NOT_THE_PROBE: Array<[string, string, string, number]> = [
  ['a 401 on another path', 'GET', '/api/reservations', 401],
  ['a 401 on /api/auth/me from a POST', 'POST', '/api/auth/me', 401],
  ['a 500 on /api/auth/me', 'GET', '/api/auth/me', 500],
  ['a 403 on /api/auth/me', 'GET', '/api/auth/me', 403],
  ['a 404 for a file', 'GET', '/missing.js', 404],
  ['a 400', 'POST', '/api/reservations', 400],
  ['a 409', 'POST', '/api/reservations', 409],
  ['a 503', 'GET', '/api/health', 503],
];
for (const [what, method, path, status] of NOT_THE_PROBE) {
  test(`guard: ${what} is a bad response`, async ({ page }) => {
    const problems = await openFakeApp(page, () => ({ status }));
    expect(await callApi(page, path, method)).toBe(status);
    await expect.poll(() => problems.badResponses).toEqual([`${method} ${ORIGIN}${path} -> ${status}`]);
  });
}

test('guard: a console line about a 401 from another URL is not covered by the allowance', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 401 }));
  expect(await callApi(page, '/api/reservations')).toBe(401);
  await expect.poll(() => problems.consoleErrors.length).toBe(1);
  expect(problems.consoleErrors[0]).toContain('/api/reservations');
});

test('isLoggedOutProbe accepts exactly one method, one path and one status', () => {
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/me`, 401)).toBe(true);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/me?x=1`, 401)).toBe(true);
  expect(isLoggedOutProbe('POST', `${ORIGIN}/api/auth/me`, 401)).toBe(false);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/me`, 403)).toBe(false);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/me`, 500)).toBe(false);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/me/`, 401)).toBe(false);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/api/auth/login`, 401)).toBe(false);
  expect(isLoggedOutProbe('GET', `${ORIGIN}/x/api/auth/me`, 401)).toBe(false);
});

// ----------------------------------------------------------------- the other problems

test('guard: console.error is a console error', async ({ page }) => {
  const problems = await openFakeApp(page);
  await page.evaluate("console.error('something broke')");
  await expect.poll(() => problems.consoleErrors).toEqual([expect.stringContaining('something broke')]);
});

test('guard: an uncaught exception is a page error', async ({ page }) => {
  const problems = await openFakeApp(page);
  await page.evaluate("setTimeout(() => { throw new Error('uncaught boom'); }, 0)");
  await expect.poll(() => problems.pageErrors).toEqual([expect.stringContaining('uncaught boom')]);
});

test('guard: an unhandled promise rejection is a page error', async ({ page }) => {
  const problems = await openFakeApp(page);
  await page.evaluate("void Promise.reject(new Error('rejected boom'))");
  await expect.poll(() => problems.pageErrors).toEqual([expect.stringContaining('rejected boom')]);
});

test('guard: a request that never gets an answer is a failed request', async ({ page }) => {
  const problems = await openFakeApp(page, () => 'abort');
  expect(await callApi(page, '/api/slow')).toBe('failed');
  await expect.poll(() => problems.failedRequests).toEqual([expect.stringContaining('GET http://guard.test/api/slow')]);
  expect(problems.badResponses, 'an aborted request has no status').toEqual([]);
});

// ------------------------------------------------- what ends every guarded test

test('guard: expectNoProblems passes on empty lists and fails, naming the list, for each kind of problem', () => {
  expect(() => expectNoProblems({ consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: [] })).not.toThrow();
  const one = ['x'];
  expect(() => expectNoProblems({ consoleErrors: [], pageErrors: one, failedRequests: [], badResponses: [] })).toThrow(/uncaught errors in the page/);
  expect(() => expectNoProblems({ consoleErrors: one, pageErrors: [], failedRequests: [], badResponses: [] })).toThrow(/console errors/);
  expect(() => expectNoProblems({ consoleErrors: [], pageErrors: [], failedRequests: one, badResponses: [] })).toThrow(/failed requests/);
  expect(() => expectNoProblems({ consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: one })).toThrow(/responses with status 400 or higher/);
});

// ------------------------------------------------- the designed 409 of an aanvraag (default off)

const OFFER = `POST ${ORIGIN}/api/reservations -> 409`;
const OFFER_LINE = (path: string) => `Failed to load resource: the server responded with a status of 409 (Conflict) [${ORIGIN}${path}]`;
const noProblems = { consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: [] };

test('guard: the offer 409 is a problem unless the spec says it expects one, and then it is allowed exactly once', () => {
  const met = { ...noProblems, badResponses: [OFFER], consoleErrors: [OFFER_LINE('/api/reservations')] };
  expect(() => expectNoProblems(met), 'by default nothing is allowed').toThrow(/console errors|responses with status 400 or higher/);
  expect(() => expectNoProblems({ ...met, claimOffers: 0 }), 'zero is the same as unset').toThrow(/console errors|responses with status 400 or higher/);
  expect(() => expectNoProblems({ ...met, claimOffers: 1 })).not.toThrow();
  const twice = { ...noProblems, badResponses: [OFFER, OFFER], consoleErrors: [OFFER_LINE('/api/reservations'), OFFER_LINE('/api/reservations')], claimOffers: 1 };
  expect(() => expectNoProblems(twice), 'a second 409 fails').toThrow();
  const left = forgiveClaimOffers(twice);
  expect(left.badResponses).toEqual([OFFER]);
  expect(left.consoleErrors).toEqual([OFFER_LINE('/api/reservations')]);
  expect(forgiveClaimOffers({ ...noProblems, claimOffers: 2 }), 'an allowance with nothing to forgive changes nothing').toEqual({ ...noProblems, claimOffers: 2 });
});

test('guard: the allowance covers the response and its console line only, and only from POST /api/reservations', () => {
  const lonely = (over: Partial<Problems>): Problems => ({ ...noProblems, claimOffers: 1, ...over });
  const stays: Array<[string, Partial<Problems>]> = [
    ['another path', { badResponses: [`POST ${ORIGIN}/api/reservations/7/approve -> 409`] }],
    ['a query on the path', { badResponses: [`POST ${ORIGIN}/api/reservations?x=1 -> 409`] }],
    ['another method', { badResponses: [`GET ${ORIGIN}/api/reservations -> 409`] }],
    ['a PATCH of a reservation', { badResponses: [`PATCH ${ORIGIN}/api/reservations -> 409`] }],
    ['another status on the same path', { badResponses: [`POST ${ORIGIN}/api/reservations -> 500`] }],
    ['a 422 on the same path', { badResponses: [`POST ${ORIGIN}/api/reservations -> 422`] }],
    ['a series 409', { badResponses: [`POST ${ORIGIN}/api/series -> 409`] }],
    ['a console line of another path', { consoleErrors: [OFFER_LINE('/api/series')] }],
    ['a console line of another status', { consoleErrors: [`Failed to load resource: the server responded with a status of 500 (Internal Server Error) [${ORIGIN}/api/reservations]`] }],
    ['a console error of the page itself', { consoleErrors: ["TypeError: x is not a function [http://guard.test/app.js]"] }],
    ['a page error', { pageErrors: ['boom'] }],
    ['a failed request', { failedRequests: [`POST ${ORIGIN}/api/reservations (net::ERR_FAILED)`] }],
  ];
  const count = (p: Problems): number => p.badResponses.length + p.consoleErrors.length + p.pageErrors.length + p.failedRequests.length;
  for (const [what, over] of stays) {
    expect(count(forgiveClaimOffers(lonely(over))), `${what} is not forgiven`).toBe(count(lonely(over)));
    expect(() => expectNoProblems(lonely(over)), `${what} still fails the test`).toThrow();
  }
});

test('guard: a real 409 on POST /api/reservations is collected as the response and the console line the allowance expects, and a second one is not covered', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 409 }));
  expect(await callApi(page, '/api/reservations', 'POST')).toBe(409);
  await expect.poll(() => problems.consoleErrors.length, 'Chromium writes a line about it').toBe(1);
  expect(problems.badResponses).toEqual([OFFER]);
  expect(() => expectNoProblems(problems), 'without the allowance it fails').toThrow();
  problems.claimOffers = 1;
  expect(() => expectNoProblems(problems), 'with it the one designed 409 passes').not.toThrow();
  expect(await callApi(page, '/api/reservations', 'POST')).toBe(409);
  await expect.poll(() => problems.badResponses.length).toBe(2);
  await expect.poll(() => problems.consoleErrors.length).toBe(2);
  expect(() => expectNoProblems(problems), 'the second one is a problem').toThrow();
});

test('guard: a 500 from POST /api/reservations is never the designed 409', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 500 }));
  expect(await callApi(page, '/api/reservations', 'POST')).toBe(500);
  await expect.poll(() => problems.consoleErrors.length).toBe(1);
  problems.claimOffers = 1;
  expect(() => expectNoProblems(problems)).toThrow();
});

// ------------------------------------------- the designed 500 of the bug report spec, and the report itself (default off)

const BROKEN = (path: string, method = 'GET') => `${method} ${ORIGIN}${path} -> 500`;
const BROKEN_LINE = (path: string) => `Failed to load resource: the server responded with a status of 500 (Internal Server Error) [${ORIGIN}${path}]`;

test('guard: a 500 is a problem unless the spec names it, and then exactly one response and one console line of that method and path are forgiven', () => {
  const met = { ...noProblems, badResponses: [BROKEN('/api/tickets')], consoleErrors: [BROKEN_LINE('/api/tickets')] };
  expect(() => expectNoProblems(met), 'by default nothing is allowed').toThrow();
  expect(() => expectNoProblems({ ...met, serverErrors: [] }), 'an empty list is the same as unset').toThrow();
  expect(() => expectNoProblems({ ...met, serverErrors: [{ method: 'GET', path: '/api/tickets' }] })).not.toThrow();
  const twice = { ...noProblems, badResponses: [BROKEN('/api/tickets'), BROKEN('/api/tickets')], consoleErrors: [BROKEN_LINE('/api/tickets'), BROKEN_LINE('/api/tickets')], serverErrors: [{ method: 'GET', path: '/api/tickets' }] };
  expect(() => expectNoProblems(twice), 'a second 500 fails').toThrow();
  const left = forgiveExpectedServerErrors(twice);
  expect(left.badResponses).toEqual([BROKEN('/api/tickets')]);
  expect(left.consoleErrors).toEqual([BROKEN_LINE('/api/tickets')]);
  const two = { ...twice, serverErrors: [{ method: 'GET', path: '/api/tickets' }, { method: 'GET', path: '/api/tickets' }] };
  expect(() => expectNoProblems(two), 'one entry per 500: two entries forgive two').not.toThrow();
  expect(forgiveExpectedServerErrors({ ...noProblems, serverErrors: [{ method: 'GET', path: '/api/x' }] }), 'an allowance with nothing to forgive changes nothing').toEqual({ ...noProblems, serverErrors: [{ method: 'GET', path: '/api/x' }] });
});

test('guard: the 500 allowance covers its own method, path and status only', () => {
  const allowed = [{ method: 'GET', path: '/api/tickets' }];
  const lonely = (over: Partial<Problems>): Problems => ({ ...noProblems, serverErrors: allowed, ...over });
  const stays: Array<[string, Partial<Problems>]> = [
    ['another path', { badResponses: [BROKEN('/api/fuel')] }],
    ['a longer path', { badResponses: [BROKEN('/api/tickets/7')] }],
    ['another method', { badResponses: [BROKEN('/api/tickets', 'POST')] }],
    ['another status', { badResponses: [`GET ${ORIGIN}/api/tickets -> 502`] }],
    ['a 404', { badResponses: [`GET ${ORIGIN}/api/tickets -> 404`] }],
    ['a console line of another path', { consoleErrors: [BROKEN_LINE('/api/fuel')] }],
    ['a console line of another status', { consoleErrors: [`Failed to load resource: the server responded with a status of 502 (Bad Gateway) [${ORIGIN}/api/tickets]`] }],
    ['a console error of the page itself', { consoleErrors: ['TypeError: x is not a function [http://guard.test/app.js]'] }],
    ['a page error', { pageErrors: ['boom'] }],
    ['a failed request', { failedRequests: [`GET ${ORIGIN}/api/tickets (net::ERR_FAILED)`] }],
  ];
  const count = (p: Problems): number => p.badResponses.length + p.consoleErrors.length + p.pageErrors.length + p.failedRequests.length;
  for (const [what, over] of stays) {
    expect(count(forgiveExpectedServerErrors(lonely(over))), `${what} is not forgiven`).toBe(count(lonely(over)));
    expect(() => expectNoProblems(lonely(over)), `${what} still fails the test`).toThrow();
  }
});

test('guard: a real routed 500 is collected as the lines the allowance expects, and a second one is not covered', async ({ page }) => {
  const problems = await openFakeApp(page, () => ({ status: 500 }));
  expect(await callApi(page, '/api/tickets')).toBe(500);
  await expect.poll(() => problems.consoleErrors.length, 'Chromium writes a line about it').toBe(1);
  expect(problems.badResponses).toEqual([BROKEN('/api/tickets')]);
  expect(() => expectNoProblems(problems), 'without the allowance it fails').toThrow();
  problems.serverErrors = [{ method: 'GET', path: '/api/tickets' }];
  expect(() => expectNoProblems(problems), 'with it the one designed 500 passes').not.toThrow();
  expect(await callApi(page, '/api/tickets')).toBe(500);
  await expect.poll(() => problems.badResponses.length).toBe(2);
  await expect.poll(() => problems.consoleErrors.length).toBe(2);
  expect(() => expectNoProblems(problems), 'the second one is a problem').toThrow();
});

test('guard: a bug report that a journey sends without asking is a problem, and the allowance is a count', async ({ page }) => {
  const problems = await openFakeApp(page);
  expect(problems.reportRequests).toEqual([]);
  expect(() => expectNoProblems(problems)).not.toThrow();
  expect(await callApi(page, '/api/feedback/error', 'POST')).toBe(200);
  await expect.poll(() => problems.reportRequests?.length).toBe(1);
  expect(() => expectNoProblems(problems), 'a report nobody asked for').toThrow(/bug reports sent by a journey that did not ask for one/);
  problems.reports = 1;
  expect(() => expectNoProblems(problems), 'one report that the spec asked for').not.toThrow();
  expect(await callApi(page, '/api/feedback/error', 'POST')).toBe(200);
  await expect.poll(() => problems.reportRequests?.length).toBe(2);
  expect(() => expectNoProblems(problems), 'a second one is too many').toThrow(/bug reports sent/);
  const other = await callApi(page, '/api/feedback', 'POST');
  expect(other, 'the feedback form is another route').toBe(200);
  expect(problems.reportRequests?.length, 'and is not a bug report').toBe(2);
});

test('guard: the report sheet is noticed whenever it was on the page, and a spec that sends a report may show it', async ({ page }) => {
  const problems = await openFakeApp(page);
  await page.evaluate("document.body.appendChild(Object.assign(document.createElement('dialog'), { id: 'other' }))");
  await page.evaluate('new Promise((resolve) => setTimeout(resolve, 100))');
  expect(await page.evaluate('window.__reportSheetSeen === true'), 'a dialog that is not the report sheet is not noticed').toBe(false);
  await page.evaluate("(() => { const d = document.createElement('dialog'); d.setAttribute('data-trace', 'off'); document.body.appendChild(d); setTimeout(() => d.remove(), 20); })()");
  await expect.poll(() => page.evaluate('window.__reportSheetSeen === true'), 'it stays noticed after the sheet is gone').toBe(true);
  problems.reportSheetSeen = true;
  expect(() => expectNoProblems(problems), 'a sheet nobody asked for').toThrow(/bug report sheet appeared/);
  problems.reports = 1;
  expect(() => expectNoProblems(problems)).not.toThrow();
});

// ---------------------------------------------------------------- sideways scrolling

test('guard: a page that fits the phone passes the horizontal-scroll check', async ({ page }) => {
  await openFakeApp(page);
  await expectNoHorizontalScroll(page, 'a narrow page');
});

test('guard: an element wider than the phone fails the horizontal-scroll check, and the message says where', async ({ page }) => {
  await openFakeApp(page);
  await page.evaluate("document.body.append(Object.assign(document.createElement('div'), { style: 'width: 2000px; height: 10px' }))");
  await expect(expectNoHorizontalScroll(page, 'the wide page')).rejects.toThrow(/the wide page: the page is \d+px wide/);
});

// ----------------------------------------------------------------------- the tab bar

/** A main navigation (NAV_NAME) of three tabs in a grid, each tab `tabPx` wide, the middle label drawn at `fontPx`. */
async function openTabBar(page: Page, tabPx: number, fontPx: number): Promise<void> {
  await openFakeApp(page);
  const tab = (name: string, px: number) =>
    `<a href="#/${name}" style="display:flex;justify-content:center;align-items:center;min-width:0;height:40px;color:black"><span style="white-space:nowrap;font:${px}px sans-serif">${name}</span></a>`;
  const html = `<nav aria-label="${NAV_NAME}" style="display:grid;grid-template-columns:repeat(3,${tabPx}px);width:${tabPx * 3}px">${tab('Agenda', 12)}${tab('Account', fontPx)}${tab('Car', 12)}</nav>`;
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(html)})`);
}

test('guard: tabs whose words lie inside their tabs pass the tab-fit check', async ({ page }) => {
  await openTabBar(page, 100, 12);
  await expectTabsFit(page, 'a roomy bar', ['Agenda', 'Account', 'Car']);
});

test('guard: a label wider than its tab fails the tab-fit check, and the message names the tab', async ({ page }) => {
  await openTabBar(page, 100, 40);
  await expect(expectTabsFit(page, 'a cramped bar', ['Agenda', 'Account', 'Car'])).rejects.toThrow(/a cramped bar: the tab "Account" (starts at|ends at) [\d.]+px/);
});

test('guard: a tab narrower than a touch target fails the tab-fit check', async ({ page }) => {
  await openTabBar(page, 20, 8);
  await expect(expectTabsFit(page, 'a thin bar', ['Agenda', 'Account', 'Car'])).rejects.toThrow(/a thin bar: the tab "Agenda" is 20\.0px wide/);
});
