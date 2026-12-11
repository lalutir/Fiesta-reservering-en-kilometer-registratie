// The admin page and the standing reservations: a date of a series is marked in the Reservations table, and an admin can stop
// the series of anybody from there (after a preview, like everywhere). Kept apart from test/admin.test.ts because the admin
// page is one script that starts itself when it is imported: one test per process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S } from '../public/strings.js';
import { ADMIN, ANNA, BEN, NOW, TZ, all, at, byText, one, reservation, until, withClient, type FakeElement } from './fake-dom.ts';
import type { Json } from './helpers.ts';

const A = S.admin;
const RULE = { weekdays: [0, 3], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', endDate: null, note: '' };

test('admin page: a date of a series is marked in the driver cell, and "Serie stoppen" previews and stops the series from that date', async () => {
  const session = { user: ADMIN, timeZone: TZ, windowMonths: 6, serverTime: NOW };
  const standing = reservation({
    id: 7,
    userId: 2,
    userName: 'Ben',
    start: at(60 * 24 * 3),
    end: at(60 * 24 * 3 + 120),
    series: { id: 5, date: '2026-06-18', edited: false, rule: RULE },
    seriesCan: { edit: true, stop: true },
  });
  const changed = reservation({ id: 8, start: at(60 * 24 * 10), end: at(60 * 24 * 10 + 120), series: { id: 6, date: '2026-06-25', edited: true, rule: RULE }, seriesCan: { edit: true, stop: true } });
  const oneOff = reservation({ id: 9, userId: 2, userName: 'Ben', start: at(60 * 24 * 5), end: at(60 * 24 * 5 + 120) });
  const stops: Json[] = [];

  const routes = {
    'GET /api/auth/me': () => session,
    'GET /api/admin/users': () => ({ users: [ANNA, BEN, ADMIN] }),
    'GET /api/reservations': () => ({ items: [standing, oneOff, changed] }),
    'GET /api/admin/released': () => ({ items: [] }),
    'POST /api/series/5/stop': (call: { body: Json }) => {
      stops.push(call.body);
      return call.body.preview
        ? { preview: true, ok: true, result: { booked: 0, updated: 0, removed: 20, detached: 0, kept: [], skipped: [], first: null, last: null, bookedThrough: null } }
        : { series: {}, result: { booked: 0, updated: 0, removed: 20, detached: 0, kept: [], skipped: [], first: null, last: null, bookedThrough: null } };
    },
  };

  await withClient({ now: NOW, routes }, async ({ dom, api }) => {
    const page = (id: string): FakeElement => {
      const el = (globalThis as Json)['document'].createElement('div') as FakeElement;
      el.id = id;
      return dom.mount(el);
    };
    const root = page('admin');
    const toastEl = page('toast');
    Object.defineProperty(globalThis, 'location', { value: { replace: () => undefined }, configurable: true, writable: true });
    await import('../public/admin/admin.js');
    await until(() => all(root, '.admin-tabs button').length === 4 && all(root, 'table').length > 0, 'the admin page');
    await one(root, 'button[data-tab="reservations"]').fire('click');
    await until(() => all(root, '.table-wrap').some((w) => w.getAttribute('aria-label') === A.tabs.reservations), 'the reservations tab');

    const rows = all(root, 'tbody tr');
    const rowOf = (id: number): FakeElement => rows.find((tr) => all(tr, 'td')[0]?.textContent === String(id)) as FakeElement;
    const driver = (id: number): FakeElement => all(rowOf(id), 'td')[1] as FakeElement;

    assert.equal(all(driver(7), '.series-mark').length, 1, 'a date of a series is marked');
    assert.equal(driver(7).textContent.includes(A.reservations.standing), true, 'with the word, not only the icon');
    assert.equal(driver(7).textContent.startsWith('Ben'), true, 'and the name is still there');
    assert.equal(one(driver(7), '.series-mark').getAttribute('title'), A.reservations.standingLabel);
    assert.equal(all(driver(9), '.series-mark').length, 0, 'a one-off is not');
    assert.equal(all(driver(8), '.series-mark').length, 1);
    assert.equal(driver(8).textContent.includes(S.agenda.standingEditedShort), true, 'and says when it was changed on its own');

    assert.equal(all(rowOf(9), 'button').some((b) => b.textContent === A.reservations.stopSeries), false, 'no button on a one-off');
    await byText(rowOf(7), 'button', A.reservations.stopSeries).fire('click');
    const sheet = dom.dialogs.at(-1) as FakeElement;
    assert.equal(one(sheet, '.sheet-title').textContent, S.series.stopSheet.title);
    await until(() => stops.length === 1, 'the preview');
    assert.deepEqual(stops[0], { from: '2026-06-18', cancelEdited: false, preview: true }, 'from the date of that row, as a question');
    await until(() => one(sheet, '.series-preview').textContent.includes('20'), 'the answer');
    assert.equal(api.writes().filter((c) => !(c.body as { preview?: boolean }).preview).length, 0, 'nothing real yet');

    await byText(sheet, 'button', S.series.stopSheet.confirm).fire('click');
    await until(() => stops.length === 2, 'the stop');
    assert.deepEqual(stops[1], { from: '2026-06-18', cancelEdited: false });
    await until(() => toastEl.textContent === S.series.stopSheet.stopped, 'the toast');
    await until(() => api.calls.filter((c) => c.path === '/api/reservations').length >= 2, 'the table to be drawn again');
  });
});
