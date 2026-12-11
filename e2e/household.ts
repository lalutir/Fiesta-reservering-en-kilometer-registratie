// A second person for the specs that need two: a member who holds a standing reservation, signed in in a SECOND browser
// context (its own cookies, its own page with its own guard), made through the admin API and removed again afterwards.
// Series creation is for yourself only, so the holder has to be signed in to make the series; the admin cannot do it for them.
//
// The two phone projects share one database, so the holder gets a name that is unique per run, and removeHolder leaves
// nothing behind that another spec could trip over: the claim or booking at the slot, the series, and the person (deactivated).
// Role-, label- and text-based locators only, like the rest of the suite; the API calls here are set-up and clean-up.
import { randomBytes } from 'node:crypto';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { expect, expectNoProblems, watch, type Problems } from './fixtures.ts';
import { signIn } from './session.ts';

const HOUSEHOLD_TZ = 'Europe/Amsterdam';

export interface Holder {
  id: number;
  /** What the others read: "Bram 390". */
  name: string;
  username: string;
  password: string;
  context: BrowserContext;
  page: Page;
  /** The holder's own guard: console errors, failed requests and responses of 400 or more fail the test like the admin's. */
  problems: Problems;
  seriesId: number;
  /** The one date of the standing reservation (YYYY-MM-DD, household zone) and its UTC start and end. */
  date: string;
  start: string;
  end: string;
}

/** A calendar day `days` from today in the household's zone (YYYY-MM-DD). */
export function dayFromToday(days: number): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: HOUSEHOLD_TZ }).format(new Date());
  const [year = 0, month = 1, day = 1] = today.split('-').map(Number);
  // Noon UTC, so the date and its weekday cannot slip over a day boundary.
  return new Date(Date.UTC(year, month - 1, day + days, 12)).toISOString().slice(0, 10);
}

/**
 * Make the holder: a member with one standing reservation, on one date `days` from today between `startTime` and `endTime`
 * (HH:MM, household time). `admin` is the page of the signed-in admin.
 */
export async function addHolder(browser: Browser, admin: Page, info: TestInfo, o: { days: number; startTime: string; endTime: string }): Promise<Holder> {
  const suffix = info.project.name.slice(-3);
  const username = `claim-holder-${suffix}-${randomBytes(4).toString('hex')}`;
  const password = `claim-e2e-${randomBytes(12).toString('base64url')}`;
  const name = `Bram ${suffix}`;
  const made = await admin.request.post('/api/admin/users', { data: { username, displayName: name, password } });
  expect(made.status(), 'the admin makes the holder').toBe(201);
  const id = ((await made.json()) as { user: { id: number } }).user.id;

  // The second context looks like the first: the same phone, language, zone and service worker setting as the project.
  const use = info.project.use;
  const context = await browser.newContext({
    ...(use.baseURL !== undefined ? { baseURL: use.baseURL } : {}),
    ...(use.viewport !== undefined ? { viewport: use.viewport } : {}),
    ...(use.locale !== undefined ? { locale: use.locale } : {}),
    ...(use.timezoneId !== undefined ? { timezoneId: use.timezoneId } : {}),
    ...(use.isMobile !== undefined ? { isMobile: use.isMobile } : {}),
    ...(use.hasTouch !== undefined ? { hasTouch: use.hasTouch } : {}),
    ...(use.userAgent !== undefined ? { userAgent: use.userAgent } : {}),
    ...(use.deviceScaleFactor !== undefined ? { deviceScaleFactor: use.deviceScaleFactor } : {}),
    ...(use.serviceWorkers !== undefined ? { serviceWorkers: use.serviceWorkers } : {}),
  });
  const page = await context.newPage();
  const problems = watch(page);
  await signIn(page, username, password);

  const date = dayFromToday(o.days);
  const weekday = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
  const rule = { weekdays: [weekday], intervalWeeks: 1, startTime: o.startTime, endTime: o.endTime, firstDate: date, endDate: date, note: '' };
  const series = await page.request.post('/api/series', { data: rule });
  expect(series.status(), 'the holder makes the standing reservation').toBe(201);
  const created = (await series.json()) as { series: { id: number }; result: unknown };
  const seriesId = created.series.id;
  const listed = await page.request.get('/api/reservations');
  const { items } = (await listed.json()) as { items: Array<{ start: string; end: string; series?: { id: number } }> };
  const occurrence = items.find((r) => r.series?.id === seriesId);
  expect(occurrence, `the date of the standing reservation is booked: ${JSON.stringify(created.result)}`).toBeTruthy();
  return { id, name, username, password, context, page, problems, seriesId, date, start: occurrence?.start ?? '', end: occurrence?.end ?? '' };
}

/** What the admin reads for the holder's own page to be clean: nothing the guard collected is left over. */
export function expectHolderClean(holder: Holder): void {
  expectNoProblems(holder.problems);
}

/**
 * Remove what addHolder and the journey made, even when a step failed. The order matters: the claim or booking of the admin
 * at the slot goes first (deactivating the holder would confirm a claim that is still waiting), then the series, then the
 * person. Every step runs; a step that failed is reported at the end.
 */
export async function removeHolder(admin: Page, holder: Holder | undefined): Promise<void> {
  if (!holder) return;
  const failed: string[] = [];
  const attempt = async (what: string, step: () => Promise<{ ok(): boolean; status(): number }>, accept: number[] = []): Promise<void> => {
    try {
      const res = await step();
      if (!res.ok() && !accept.includes(res.status())) failed.push(`${what}: ${res.status()}`);
    } catch (err) {
      failed.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  try {
    const listed = await admin.request.get('/api/reservations');
    if (listed.ok()) {
      const { items } = (await listed.json()) as { items: Array<{ id: number; start: string; end: string; series?: { id: number } }> };
      for (const r of items) {
        if (r.start === holder.start && r.end === holder.end && r.series?.id !== holder.seriesId) await attempt(`remove reservation ${r.id}`, () => admin.request.delete(`/api/reservations/${r.id}`, { data: {} }), [404]);
      }
    }
  } catch (err) {
    failed.push(`list: ${err instanceof Error ? err.message : String(err)}`);
  }
  await attempt('stop the series', () => holder.page.request.post(`/api/series/${holder.seriesId}/stop`, { data: {} }), [404, 409]);
  await attempt('deactivate the holder', () => admin.request.patch(`/api/admin/users/${holder.id}`, { data: { active: false } }), [401, 403]);
  await holder.context.close();
  expect(failed, 'the clean-up of the second person').toEqual([]);
}
