// Standing (repeating) weekly reservations over the API (src/series.ts): making a series, the preview that shares its code
// path, the limits and the clash check, what cancelling or editing one date does, changing and stopping a series from a
// date on, and the top-up that keeps the window full. The pure rule maths is in test/series-rule.test.ts; the retention,
// the deactivation and the push are in the tests of those subjects (retention.test.ts, users, notify.test.ts).
//
// The clock is 12:00 on Monday 15 June 2026 in Amsterdam (10:00 UTC, summer time). The window runs to 15 December.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { many, one, openDb, run } from '../src/db.ts';
import { purge } from '../src/retention.ts';
import { extendSeries } from '../src/series.ts';
import { SERIES_LIMITS } from '../src/series-rule.ts';
import { windowStartDate } from '../src/validate.ts';
import { addDateKeyDays } from '../shared/time.js';
import { createHousehold, insertDraft, insertReservation, insertSeries, makeSubscriber, stubFetch, type Household, type Json, type Reply } from './helpers.ts';
import { parseIcs, valueOf } from './ics-strict.ts';

const TZ = 'Europe/Amsterdam';

const MON = 0;
const TUE = 1;
const THU = 3;

const valid = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ weekdays: [MON, THU], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', ...over });

interface Occ {
  id: number;
  series_date: string;
  start_utc: string;
  end_utc: string;
  series_edited: number;
  note: string;
}
const occurrences = (h: Household, seriesId: number): Occ[] =>
  many<Occ>(h.t.db, 'SELECT id, series_date, start_utc, end_utc, series_edited, note FROM reservations WHERE series_id = ? ORDER BY series_date', seriesId);
const skips = (h: Household, seriesId: number): Array<{ series_date: string; reason: string; by_user_id: number | null }> =>
  many(h.t.db, 'SELECT series_date, reason, by_user_id FROM reservation_series_skips WHERE series_id = ? ORDER BY series_date', seriesId);
const count = (h: Household, table: string): number => one<{ n: number }>(h.t.db, `SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
const sequences = (h: Household): unknown => many(h.t.db, 'SELECT name, seq FROM sqlite_sequence ORDER BY name');
const fieldsOf = (res: Reply): Record<string, string> => res.body.error.fields;

async function make(h: Household, who = h.anna, over: Record<string, unknown> = {}): Promise<{ id: number; body: Json }> {
  const res = await who.post('/api/series', valid(over));
  assert.equal(res.status, 201, res.text);
  return { id: res.body.series.id, body: res.body };
}

// ------------------------------------------------------------------ making a series

test('every route of the standing reservations needs a login, and the router table says the same', async () => {
  const h = await createHousehold();
  try {
    const anonymous = h.t.client();
    for (const [method, url] of [['GET', '/api/series'], ['GET', '/api/series/1'], ['POST', '/api/series'], ['PATCH', '/api/series/1'], ['POST', '/api/series/1/stop']] as const) {
      assert.equal((await anonymous.request(method, url, method === 'GET' ? undefined : {})).status, 401, `${method} ${url}`);
    }
    const mine = h.t.app.router.routes.filter((r) => r.pattern.startsWith('/api/series'));
    assert.equal(mine.length, 5);
    assert.ok(mine.every((r) => r.auth === 'user'), 'any signed-in member; the holder-or-admin rule is checked in the handler');
  } finally {
    await h.t.close();
  }
});

test('a series books confirmed reservations for the caller, from the next date on, up to the edge of the window and not past it', async () => {
  const h = await createHousehold();
  try {
    const { id, body } = await make(h);
    const rows = occurrences(h, id);
    assert.equal(rows[0]?.series_date, '2026-06-18', 'Monday 15 June 09:00 has already started: the first booked date is the Thursday');
    assert.equal(rows[0]?.start_utc, '2026-06-18T07:00:00.000Z', '09:00 summer time is 07:00 UTC');
    assert.equal(rows[0]?.end_utc, '2026-06-18T09:00:00.000Z');
    const dates = rows.map((r) => r.series_date);
    assert.ok(dates.every((d) => { const day = new Date(`${d}T12:00:00Z`).getUTCDay(); return day === 1 || day === 4; }), 'only Mondays and Thursdays');
    assert.equal(new Set(dates).size, dates.length, 'one reservation per date');
    assert.equal(dates.at(-1), '2026-12-14', 'the last Monday whose 09:00 is not after the edge of the window (15 December 12:00 local)');
    assert.equal(body.result.booked, rows.length);
    assert.equal(body.result.first, '2026-06-18');
    assert.equal(body.result.last, '2026-12-14');
    assert.equal(body.result.bookedThrough, '2026-12-14');
    const all = many<{ user_id: number; created_by: number; status: string; note: string }>(h.t.db, 'SELECT user_id, created_by, status, note FROM reservations WHERE series_id = ?', id);
    assert.ok(all.every((r) => r.user_id === h.anna.id && r.created_by === h.anna.id && r.status === 'confirmed'), 'for the caller, confirmed at once');
    // 10:00 stays 10:00 across the autumn change: 26 October 09:00 is 08:00 UTC (winter time).
    assert.equal(rows.find((r) => r.series_date === '2026-10-26')?.start_utc, '2026-10-26T08:00:00.000Z');
    assert.equal(rows.find((r) => r.series_date === '2026-10-22')?.start_utc, '2026-10-22T07:00:00.000Z', 'and before the change it was 07:00 UTC');
    assert.equal(body.series.rule.weekdays.join(), '0,3');
    assert.equal(body.series.can.edit, true);
  } finally {
    await h.t.close();
  }
});

test('the series is only ever for yourself, also for an admin, and a fourth active series is refused', async () => {
  const h = await createHousehold();
  try {
    for (const who of [h.anna, h.admin]) {
      const res = await who.post('/api/series', valid({ userId: h.ben.id }));
      assert.equal(res.status, 422, res.text);
      assert.equal(fieldsOf(res)['userId'], 'only_self');
    }
    assert.equal((await h.anna.post('/api/series', valid({ userId: h.anna.id, weekdays: [TUE] }))).status, 201, 'naming yourself is fine');
    assert.equal(count(h, 'reservation_series'), 1, 'the refused ones wrote nothing');
    // Three active series, on days that do not clash with each other.
    await make(h, h.anna, { weekdays: [0], startTime: '06:00', endTime: '07:00' });
    await make(h, h.anna, { weekdays: [2], startTime: '06:00', endTime: '07:00' });
    assert.equal(SERIES_LIMITS.maxActivePerPerson, 3);
    const fourth = await h.anna.post('/api/series', valid({ weekdays: [4], startTime: '06:00', endTime: '07:00' }));
    assert.equal(fourth.status, 409);
    assert.equal(fourth.body.error.code, 'series_limit');
    // Somebody else has their own three.
    assert.equal((await h.ben.post('/api/series', valid({ weekdays: [4], startTime: '06:00', endTime: '07:00' }))).status, 201);
  } finally {
    await h.t.close();
  }
});

test('the body is validated strictly: every field has its own code', async () => {
  const h = await createHousehold();
  try {
    const refuse = async (over: Record<string, unknown>, field: string, code: string): Promise<void> => {
      const res = await h.anna.post('/api/series', valid(over));
      assert.equal(res.status, 422, `${JSON.stringify(over)}: ${res.text}`);
      assert.equal(fieldsOf(res)[field], code, JSON.stringify(over));
    };
    await refuse({ weekdays: [] }, 'weekdays', 'required');
    await refuse({ weekdays: [7] }, 'weekdays', 'invalid_value');
    await refuse({ weekdays: [1, 1] }, 'weekdays', 'invalid_value');
    await refuse({ weekdays: undefined }, 'weekdays', 'required');
    await refuse({ intervalWeeks: 0 }, 'intervalWeeks', 'too_small');
    await refuse({ intervalWeeks: 5 }, 'intervalWeeks', 'too_large');
    await refuse({ intervalWeeks: 1.5 }, 'intervalWeeks', 'must_be_integer');
    await refuse({ startTime: '9:00' }, 'startTime', 'invalid_time');
    await refuse({ endTime: '24:00' }, 'endTime', 'invalid_time');
    await refuse({ endTime: '09:00' }, 'endTime', 'must_differ_from_start');
    await refuse({ firstDate: '2026-02-30' }, 'firstDate', 'invalid_date');
    await refuse({ firstDate: undefined }, 'firstDate', 'required');
    await refuse({ firstDate: '2026-06-14' }, 'firstDate', 'in_past');
    await refuse({ firstDate: '2027-01-04' }, 'firstDate', 'outside_window');
    await refuse({ endDate: '2026-06-14' }, 'endDate', 'before_first');
    await refuse({ note: 'x'.repeat(501) }, 'note', 'too_long');
    await refuse({ endDate: '2026-06-16', weekdays: [TUE], firstDate: '2026-06-17' }, 'endDate', 'before_first');
    // A rule that never gives a date inside the window: Tuesdays, from the 16th to the 16th is Tuesday: fine; Wednesday only on that day: nothing.
    await refuse({ weekdays: [2], firstDate: '2026-06-15', endDate: '2026-06-16' }, 'firstDate', 'empty_series');
    // (A rule can never overlap itself: its span is under 24 hours, and the wall clock keeps the order of the times; see series-rule.test.ts.)
    assert.equal(count(h, 'reservation_series'), 0);
    assert.equal(count(h, 'reservations'), 0);
    // A body that is not an object is a plain 400.
    assert.equal((await h.anna.request('POST', '/api/series', [1])).status, 400);
  } finally {
    await h.t.close();
  }
});

test('a rule that overlaps another active series is refused with the other series named, own ones too, and one-off reservations are only skipped over', async () => {
  const h = await createHousehold();
  try {
    await make(h, h.anna);
    const clash = await h.ben.post('/api/series', valid({ weekdays: [MON], startTime: '10:00', endTime: '12:00' }));
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error.code, 'series_clash');
    assert.equal(clash.body.error.conflict.userName, 'Anna');
    assert.match(clash.body.error.conflict.date, /^2026-06-/);
    const own = await h.anna.post('/api/series', valid({ weekdays: [THU], startTime: '08:00', endTime: '09:30' }));
    assert.equal(own.status, 409, 'own other series count');
    assert.equal(own.body.error.conflict.own, true);
    // Touching ends are no overlap.
    assert.equal((await h.ben.post('/api/series', valid({ weekdays: [MON], startTime: '11:00', endTime: '12:00' }))).status, 201);
    // A one-off reservation is not part of the rule check: the date is skipped, not the series refused.
    insertReservation(h.t, { userId: h.carla.id, start: '2026-06-23T07:00:00.000Z', end: '2026-06-23T09:00:00.000Z' });
    const carla = await h.carla.post('/api/series', valid({ weekdays: [TUE], startTime: '09:00', endTime: '11:00' }));
    assert.equal(carla.status, 201, carla.text);
    assert.deepEqual(carla.body.result.skipped.map((s: Json) => [s.date, s.reason]), [['2026-06-23', 'conflict']]);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the preview

test('a preview answers 200, tells what the real call would do, and writes, logs and pushes nothing', async () => {
  const h = await createHousehold();
  try {
    insertReservation(h.t, { userId: h.ben.id, start: '2026-06-22T07:00:00.000Z', end: '2026-06-22T09:00:00.000Z' });
    const before = { reservations: count(h, 'reservations'), series: count(h, 'reservation_series'), skips: count(h, 'reservation_series_skips'), seq: sequences(h) };
    const seriesLogs = (): number => h.t.logs.filter((l) => String(l['event'] ?? '').startsWith('series.')).length;
    const logs = seriesLogs();
    const preview = await h.anna.post('/api/series', valid({ preview: true }));
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.series, undefined, 'nothing exists to show');
    assert.deepEqual({ reservations: count(h, 'reservations'), series: count(h, 'reservation_series'), skips: count(h, 'reservation_series_skips'), seq: sequences(h) }, before, 'row counts and the id counters are unchanged');
    assert.equal(seriesLogs(), logs, 'no log line of the series');
    // The same call for real gives the same numbers.
    const real = await h.anna.post('/api/series', valid());
    assert.equal(real.status, 201, real.text);
    assert.deepEqual(real.body.result, preview.body.result);
    assert.equal(preview.body.result.first, '2026-06-18');
    assert.deepEqual(preview.body.result.skipped.map((s: Json) => [s.date, s.reason, s.with]), [['2026-06-22', 'conflict', 'Ben']], 'the skipped date with who holds it');
  } finally {
    await h.t.close();
  }
});

test('a preview that would be refused is still answered 200, with the reason as data: validation, the limit and a clash', async () => {
  const h = await createHousehold();
  try {
    const invalid = await h.anna.post('/api/series', valid({ preview: true, startTime: 'soon', weekdays: [] }));
    assert.equal(invalid.status, 200);
    assert.equal(invalid.body.ok, false);
    assert.equal(invalid.body.refusal.status, 422);
    assert.deepEqual(invalid.body.refusal.fields, { weekdays: 'required', startTime: 'invalid_time' });
    await make(h, h.anna);
    const clash = await h.ben.post('/api/series', valid({ preview: true, weekdays: [MON] }));
    assert.equal(clash.status, 200);
    assert.equal(clash.body.refusal.code, 'series_clash');
    assert.equal(clash.body.refusal.extra.conflict.userName, 'Anna');
    await make(h, h.anna, { weekdays: [0], startTime: '06:00', endTime: '07:00' });
    await make(h, h.anna, { weekdays: [2], startTime: '06:00', endTime: '07:00' });
    const full = await h.anna.post('/api/series', valid({ preview: true, weekdays: [4], startTime: '06:00', endTime: '07:00' }));
    assert.equal(full.status, 200);
    assert.equal(full.body.refusal.code, 'series_limit');
    assert.equal(count(h, 'reservation_series'), 3);
    // Not a preview, the same refusal is the real 409.
    assert.equal((await h.anna.post('/api/series', valid({ weekdays: [4], startTime: '06:00', endTime: '07:00' }))).status, 409);
    // 404 and 403 are never softened (and come before the body).
    assert.equal((await h.anna.patch('/api/series/9999', { preview: true })).status, 404);
    const id = one<{ id: number }>(h.t.db, 'SELECT MIN(id) AS id FROM reservation_series')?.id as number;
    assert.equal((await h.ben.patch(`/api/series/${id}`, { preview: true })).status, 403);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ one date

test('cancelling one date deletes the reservation and skips the date for good, in one go', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const target = occurrences(h, id)[2] as Occ;
    const before = occurrences(h, id).length;
    assert.equal((await h.anna.del(`/api/reservations/${target.id}`)).status, 204);
    assert.equal(occurrences(h, id).length, before - 1);
    assert.deepEqual(skips(h, id), [{ series_date: target.series_date, reason: 'cancelled', by_user_id: h.anna.id }]);
    // The top-up never books it again, however often it runs.
    extendSeries(h.t.ctx);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).length, before - 1);
    assert.equal(occurrences(h, id).some((r) => r.series_date === target.series_date), false);
    // An admin cancelling it is the same.
    const other = occurrences(h, id)[3] as Occ;
    assert.equal((await h.admin.del(`/api/reservations/${other.id}`)).status, 204);
    assert.equal(skips(h, id).find((s) => s.series_date === other.series_date)?.by_user_id, h.admin.id);
  } finally {
    await h.t.close();
  }
});

test('changing one date marks it changed for good and keeps its place in the series, even when it is moved to another day', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const [first, second, third] = occurrences(h, id) as [Occ, Occ, Occ];
    // Saving it again as it is changes nothing.
    const same = await h.anna.patch(`/api/reservations/${first.id}`, { start: first.start_utc, end: first.end_utc, note: first.note });
    assert.equal(same.status, 200, same.text);
    assert.equal(same.body.reservation.series.edited, false);
    // A new note marks it.
    const noted = await h.anna.patch(`/api/reservations/${second.id}`, { note: 'Dentist' });
    assert.equal(noted.body.reservation.series.edited, true);
    // Saving it again afterwards keeps the mark (it was changed once; setting the values back does not undo it).
    const again = await h.anna.patch(`/api/reservations/${second.id}`, { note: second.note });
    assert.equal(again.body.reservation.series.edited, true);
    // Moved to another day: still the same occurrence.
    const moved = await h.anna.patch(`/api/reservations/${third.id}`, { start: '2026-06-27T07:00:00.000Z', end: '2026-06-27T09:00:00.000Z' });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(moved.body.reservation.series.date, third.series_date, 'the rule date names it, wherever it is');
    assert.equal(moved.body.reservation.series.edited, true);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).filter((r) => r.series_date === third.series_date).length, 1, 'the original date is not booked again');
    // A one-off reservation never gets the flag.
    const oneOff = insertReservation(h.t, { userId: h.anna.id, start: '2026-06-30T10:00:00.000Z', end: '2026-06-30T11:00:00.000Z' });
    const patched = await h.anna.patch(`/api/reservations/${oneOff}`, { note: 'x' });
    assert.equal(patched.body.reservation.series, undefined);
    assert.equal(many<{ series_edited: number }>(h.t.db, 'SELECT series_edited FROM reservations WHERE id = ?', oneOff)[0]?.series_edited, 0);
  } finally {
    await h.t.close();
  }
});

test('the reservation DTO gains series info only on an occurrence: a one-off keeps exactly the keys it had, and `can` is untouched', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const oneOff = insertReservation(h.t, { userId: h.anna.id, start: '2026-06-30T10:00:00.000Z', end: '2026-06-30T11:00:00.000Z' });
    const list = (await h.ben.get('/api/reservations')).body.items as Json[];
    const occ = list.find((r) => r.series?.id === id) as Json;
    const plain = list.find((r) => r.id === oneOff) as Json;
    assert.deepEqual(Object.keys(plain).sort(), ['can', 'createdAt', 'createdBy', 'createdByName', 'drive', 'end', 'id', 'kmState', 'note', 'start', 'status', 'suggestion', 'updatedAt', 'userId', 'userName']);
    assert.deepEqual(Object.keys(occ).sort(), [...Object.keys(plain), 'series', 'seriesCan'].sort());
    assert.deepEqual(Object.keys(occ.can).sort(), ['approve', 'cancel', 'decline', 'edit'], 'the existing flags are the same four');
    assert.deepEqual(occ.series.rule, { weekdays: [0, 3], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', endDate: null, note: '' });
    assert.deepEqual(occ.seriesCan, { edit: false, stop: false }, 'Ben may read it, not manage it');
    assert.equal(((await h.anna.get(`/api/reservations/${occ.id}`)).body.reservation as Json).seriesCan.stop, true, 'the holder may');
    assert.equal(((await h.admin.get(`/api/reservations/${occ.id}`)).body.reservation as Json).seriesCan.edit, true, 'and an admin');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ change from a date on

test('"this and all following" changes only dates from the chosen one on, in place: ids survive, history is untouched, a taken time keeps its booking', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    insertReservation(h.t, { userId: h.ben.id, start: '2026-07-06T12:30:00.000Z', end: '2026-07-06T13:30:00.000Z' }); // 14:30 local: in the way of the new time
    const before = occurrences(h, id);
    const edit = { from: '2026-06-29', startTime: '14:00', endTime: '16:00' };

    const rowsBefore = count(h, 'reservations');
    const preview = await h.anna.patch(`/api/series/${id}`, { ...edit, preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.ok, true);
    assert.deepEqual(occurrences(h, id), before, 'a preview changes nothing');
    assert.equal(count(h, 'reservations'), rowsBefore);

    const real = await h.anna.patch(`/api/series/${id}`, edit);
    assert.equal(real.status, 200, real.text);
    assert.deepEqual(real.body.result, preview.body.result, 'the preview told the truth');
    const after = occurrences(h, id);
    assert.deepEqual(after.map((r) => r.id), before.map((r) => r.id), 'updated in place: every id survives');
    for (const row of after) {
      const old = before.find((r) => r.id === row.id) as Occ;
      if (row.series_date < '2026-06-29') assert.deepEqual(row, old, `${row.series_date} is history: untouched`);
      else if (row.series_date === '2026-07-06') assert.deepEqual(row, old, 'its new time is taken by Ben: it keeps its current booking');
      else assert.equal(row.start_utc.slice(11, 16), row.start_utc < '2026-10-25' ? '12:00' : '13:00', `${row.series_date} is at 14:00 local`);
    }
    assert.deepEqual(real.body.result.kept.map((k: Json) => [k.date, k.reason, k.with]), [['2026-07-06', 'conflict', 'Ben']]);
    assert.equal(real.body.result.updated, after.filter((r) => r.series_date >= '2026-06-29').length - 1);
    assert.equal(real.body.series.rule.startTime, '14:00');
    assert.equal(real.body.series.rule.firstDate, '2026-06-29', 'the first date only moves forward');
  } finally {
    await h.t.close();
  }
});

test('an individually changed date is kept unless the change says to overwrite it; a changed weekday removes and books dates', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const rows = occurrences(h, id);
    const changed = rows.find((r) => r.series_date === '2026-07-02') as Occ;
    await h.anna.patch(`/api/reservations/${changed.id}`, { note: 'Doctor' });
    const kept = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-29', startTime: '13:00', endTime: '14:00' });
    assert.deepEqual(kept.body.result.kept.map((k: Json) => [k.date, k.reason]), [['2026-07-02', 'edited']]);
    const still = one<Occ>(h.t.db, 'SELECT id, series_date, start_utc, end_utc, series_edited, note FROM reservations WHERE id = ?', changed.id) as Occ;
    assert.equal(still.start_utc, changed.start_utc);
    assert.equal(still.note, 'Doctor');
    const overwritten = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-29', startTime: '15:00', endTime: '16:00', overwriteEdited: true, note: 'Gym' });
    assert.deepEqual(overwritten.body.result.kept, []);
    const now = one<Occ>(h.t.db, 'SELECT id, series_date, start_utc, end_utc, series_edited, note FROM reservations WHERE id = ?', changed.id) as Occ;
    assert.equal(now.start_utc, '2026-07-02T13:00:00.000Z');
    assert.equal(now.series_edited, 0, 'it follows the rule again');
    assert.equal(now.note, 'Gym');

    // From 6 July on: Tuesdays instead of Mondays and Thursdays.
    const days = await h.anna.patch(`/api/series/${id}`, { from: '2026-07-06', weekdays: [TUE] });
    assert.equal(days.status, 200, days.text);
    const dates = occurrences(h, id).map((r) => r.series_date);
    assert.ok(dates.includes('2026-07-02'), 'before the chosen date nothing changes');
    assert.ok(!dates.includes('2026-07-06') && !dates.includes('2026-07-09'), 'Monday and Thursday are gone from then on');
    assert.ok(dates.includes('2026-07-07') && dates.includes('2026-07-14'), 'Tuesdays are in');
    assert.ok(days.body.result.removed > 0 && days.body.result.booked > 0);
  } finally {
    await h.t.close();
  }
});

test('a change moves reservations that sit against each other without them blocking one another', async () => {
  const h = await createHousehold();
  try {
    // 23 hours 59 minutes every day: a shift of two hours makes each new end pass the old start of the next one.
    const { id } = await make(h, h.anna, { weekdays: [0, 1, 2, 3, 4, 5, 6], startTime: '08:00', endTime: '07:59', firstDate: '2026-06-16' });
    const before = occurrences(h, id).length;
    const res = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-20', startTime: '10:00', endTime: '09:59' });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.result.kept, [], 'no reservation blocks its neighbour');
    assert.equal(occurrences(h, id).length, before);
    assert.equal(res.body.result.removed, 0);
  } finally {
    await h.t.close();
  }
});

test('a reservation that cannot move stays where it is, and nothing is moved on top of it: no two confirmed reservations ever overlap', async () => {
  const h = await createHousehold();
  try {
    // A morning slot every day becomes a night slot that ends at 07:00. The new night of one day runs into the next morning's old
    // slot, which is only free to be passed while that reservation really leaves. Ben holds the evening of Wednesday 17 June, so
    // Wednesday cannot move: it stays at 06:00 to 08:00, and the Tuesday night before it must stay put as well.
    const { id } = await make(h, h.anna, { weekdays: [0, 1, 2, 3, 4, 5, 6], startTime: '06:00', endTime: '08:00', firstDate: '2026-06-16' });
    insertReservation(h.t, { userId: h.ben.id, start: '2026-06-17T19:00:00.000Z', end: '2026-06-17T20:00:00.000Z' }); // 21:00 to 22:00 local
    const edit = { from: '2026-06-16', startTime: '20:00', endTime: '07:00' };

    const preview = await h.anna.patch(`/api/series/${id}`, { ...edit, preview: true });
    assert.equal(preview.status, 200, preview.text);
    const real = await h.anna.patch(`/api/series/${id}`, edit);
    assert.equal(real.status, 200, real.text);
    assert.deepEqual(real.body.result, preview.body.result, 'the preview told the truth');

    const kept = real.body.result.kept.map((k: Json) => [k.date, k.reason]);
    assert.deepEqual(kept, [['2026-06-16', 'conflict'], ['2026-06-17', 'conflict']], 'Wednesday is blocked by Ben, Tuesday by Wednesday that stays');
    const rows = many<{ start_utc: string; end_utc: string }>(h.t.db, "SELECT start_utc, end_utc FROM reservations WHERE status = 'confirmed' ORDER BY start_utc, id");
    for (let i = 1; i < rows.length; i += 1) {
      assert.ok((rows[i] as { start_utc: string }).start_utc >= (rows[i - 1] as { end_utc: string }).end_utc, `${JSON.stringify(rows[i - 1])} overlaps ${JSON.stringify(rows[i])}`);
    }
    const byDate = new Map(occurrences(h, id).map((r) => [r.series_date, r]));
    assert.equal(byDate.get('2026-06-16')?.start_utc, '2026-06-16T04:00:00.000Z', 'Tuesday kept its old morning');
    assert.equal(byDate.get('2026-06-18')?.start_utc, '2026-06-18T18:00:00.000Z', 'Thursday moved to 20:00 local');
  } finally {
    await h.t.close();
  }
});

test('a change cannot start beyond the window, where the dates before it would never be booked; the last day of the window is fine', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const before = occurrences(h, id);
    for (const preview of [true, false]) {
      const res = await h.anna.patch(`/api/series/${id}`, { from: '2027-01-04', startTime: '14:00', endTime: '16:00', preview });
      if (preview) {
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body.ok, false);
        assert.equal(res.body.refusal.fields.from, 'outside_window');
      } else {
        assert.equal(res.status, 422, res.text);
        assert.equal(fieldsOf(res)['from'], 'outside_window');
      }
    }
    assert.deepEqual(occurrences(h, id), before, 'a refused change writes nothing');
    assert.equal(one<{ start_time: string }>(h.t.db, 'SELECT start_time FROM reservation_series WHERE id = ?', id)?.start_time, '09:00', 'the rule is as it was');
    // The day the window ends is still inside it (the clock is 12:00 on 15 June, so the edge is 12:00 on 15 December).
    assert.equal((await h.anna.patch(`/api/series/${id}`, { from: '2026-12-15', startTime: '14:00', endTime: '16:00' })).status, 200);
  } finally {
    await h.t.close();
  }
});

test('a change that would clash with another series is refused; a past date and an ended series are refused too', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [MON], startTime: '09:00', endTime: '11:00' });
    await make(h, h.ben, { weekdays: [MON], startTime: '12:00', endTime: '13:00' });
    const clash = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-22', endTime: '12:30' });
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error.code, 'series_clash');
    assert.equal(clash.body.error.conflict.userName, 'Ben');
    const past = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-14', note: 'x' });
    assert.equal(past.status, 422);
    assert.equal(fieldsOf(past)['from'], 'in_past');
    assert.equal((await h.anna.patch(`/api/series/${id}`, { from: '2026-06-22', startTime: '25:00' })).status, 422);
    assert.equal((await h.anna.post(`/api/series/${id}/stop`, { from: '2026-06-22' })).status, 200);
    const ended = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-29', note: 'x' });
    assert.equal(ended.status, 409);
    assert.equal(ended.body.error.code, 'series_ended');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ stop

test('"stop the series" cancels the future from a date on, keeps changed dates as ordinary reservations unless told to cancel them, and never touches what has started', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const rows = occurrences(h, id);
    const changed = rows.find((r) => r.series_date === '2026-07-09') as Occ;
    await h.anna.patch(`/api/reservations/${changed.id}`, { note: 'Keep me' });
    const history = rows.filter((r) => r.series_date < '2026-07-06');

    const before = count(h, 'reservations');
    const preview = await h.anna.post(`/api/series/${id}/stop`, { from: '2026-07-06', preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(count(h, 'reservations'), before, 'a preview writes nothing');
    const real = await h.anna.post(`/api/series/${id}/stop`, { from: '2026-07-06' });
    assert.equal(real.status, 200, real.text);
    assert.deepEqual(real.body.result, preview.body.result);
    assert.equal(real.body.result.detached, 1);
    assert.equal(real.body.series.rule.endDate, '2026-07-05', 'it ends the day before the chosen date');
    assert.equal(real.body.series.active, true, 'and is still running until then');
    assert.deepEqual(occurrences(h, id).map((r) => r.series_date), history.map((r) => r.series_date), 'only what came before the chosen date is still part of the series');
    const kept = one<{ series_id: number | null; series_date: string | null; series_edited: number; note: string }>(h.t.db, 'SELECT series_id, series_date, series_edited, note FROM reservations WHERE id = ?', changed.id);
    assert.deepEqual(kept, { series_id: null, series_date: null, series_edited: 0, note: 'Keep me' }, 'an ordinary reservation now');
    assert.equal(one<{ end_date: string }>(h.t.db, 'SELECT end_date FROM reservation_series WHERE id = ?', id)?.end_date, '2026-07-05');
    // Never revived or extended.
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).length, history.length);
    assert.equal((await h.anna.post(`/api/series/${id}/stop`, { from: '2026-07-06' })).body.error.code, 'series_ended');
  } finally {
    await h.t.close();
  }
});

test('stopping can cancel the changed dates too, defaults to today, and leaves a date that has a drive linked to it alone', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [THU] });
    const rows = occurrences(h, id);
    const changed = rows[1] as Occ;
    await h.anna.patch(`/api/reservations/${changed.id}`, { note: 'Changed' });
    const linked = rows[2] as Occ;
    insertDraft(h.t, { userId: h.anna.id, start: linked.start_utc, reservationId: linked.id });
    const res = await h.anna.post(`/api/series/${id}/stop`, { cancelEdited: true });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.result.detached, 0);
    assert.deepEqual(res.body.result.kept.map((k: Json) => [k.date, k.reason]), [[linked.series_date, 'linked']]);
    assert.deepEqual(occurrences(h, id).map((r) => r.id), [linked.id], 'the one with a drive is the only one left');
    assert.equal(one<{ end_date: string }>(h.t.db, 'SELECT end_date FROM reservation_series WHERE id = ?', id)?.end_date, '2026-06-14', 'from today on: it ends yesterday');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ who may manage it

test('only the holder or an admin may change or stop a series: 403 comes before the body is read, other members still see the reservations', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    for (const [method, url] of [['PATCH', `/api/series/${id}`], ['POST', `/api/series/${id}/stop`]] as const) {
      const bad = await h.ben.request(method, url, { startTime: 'nonsense', from: 'never' });
      assert.equal(bad.status, 403, `${method} ${url} with an invalid body is still 403`);
      assert.equal(bad.body.error.code, 'forbidden');
    }
    assert.equal(many(h.t.db, 'SELECT id FROM reservations WHERE series_id = ?', id).length > 0, true);
    assert.equal(((await h.ben.get('/api/reservations')).body.items as Json[]).filter((r) => r.series?.id === id).length > 0, true, 'Ben sees them');
    assert.equal((await h.admin.patch(`/api/series/${id}`, { note: 'By the admin' })).status, 200);
    assert.equal((await h.admin.post(`/api/series/${id}/stop`, { from: '2026-09-01' })).status, 200);
    assert.equal((await h.anna.patch('/api/series/abc', {})).status, 404);
    assert.equal((await h.anna.patch('/api/series/9999', {})).status, 404);
  } finally {
    await h.t.close();
  }
});

test('the list shows your own active series with the next dates, an admin sees everybody\'s, and a stopped one is gone', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna);
    await make(h, h.ben, { weekdays: [TUE] });
    const mine = (await h.anna.get('/api/series')).body;
    assert.deepEqual(mine.items.map((s: Json) => s.id), [id]);
    assert.equal(mine.items[0].next.length, 3);
    assert.equal(mine.items[0].next[0].date, '2026-06-18');
    assert.equal(mine.items[0].upcoming, occurrences(h, id).length);
    assert.equal(mine.items[0].edited, 0);
    assert.equal(mine.items[0].bookedThrough, '2026-12-14');
    assert.deepEqual(mine.limits, SERIES_LIMITS);
    assert.equal((await h.admin.get('/api/series')).body.items.length, 2, 'the admin sees both');
    assert.equal((await h.ben.get(`/api/series/${id}`)).status, 200, 'any member may read one');
    await h.anna.post(`/api/series/${id}/stop`, {});
    assert.equal((await h.anna.get('/api/series')).body.items.length, 0);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the top-up

test('the top-up is idempotent, and a second connection on the same file creates no duplicate', async () => {
  const h = await createHousehold();
  const second = openDb(path.join(h.t.dir, 'car.db'));
  try {
    const { id } = await make(h);
    const rows = occurrences(h, id).length;
    assert.deepEqual({ ...extendSeries(h.t.ctx) }, { series: 1, booked: 0, conflicts: 0, failed: 0 });
    assert.deepEqual({ ...extendSeries({ ...h.t.ctx, db: second }) }, { series: 1, booked: 0, conflicts: 0, failed: 0 });
    assert.equal(occurrences(h, id).length, rows);
    // A raw second insert of an occurrence is stopped by the index, and the insert the top-up uses does nothing then.
    const first = occurrences(h, id)[0] as Occ;
    const dup = run(second, `INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, series_id, series_date, created_at, updated_at)
      VALUES (?, ?, 'confirmed', '2030-01-01T10:00:00.000Z', '2030-01-01T11:00:00.000Z', ?, ?, 'x', 'x') ON CONFLICT DO NOTHING`.replace(/'x'/g, "'2026-06-15T10:00:00.000Z'"), h.anna.id, h.anna.id, id, first.series_date);
    assert.equal(dup.changes, 0);
  } finally {
    second.close();
    await h.t.close();
  }
});

test('a date that starts exactly at the far edge of the window is booked, and the next week is not', async () => {
  const h = await createHousehold();
  try {
    // The clock is 15 June 12:00 local; the edge is 15 December 12:00 local, a Tuesday.
    const { id } = await make(h, h.anna, { weekdays: [TUE], startTime: '12:00', endTime: '13:00', firstDate: '2026-06-16' });
    assert.equal(occurrences(h, id).at(-1)?.series_date, '2026-12-15', 'the date that starts at the edge itself is in');
    assert.equal(one<{ start_utc: string }>(h.t.db, 'SELECT start_utc FROM reservations WHERE series_id = ? AND series_date = ?', id, '2026-12-15')?.start_utc, '2026-12-15T11:00:00.000Z');
    assert.equal(occurrences(h, id).some((r) => r.series_date === '2026-12-22'), false, 'and the next week is past it');
  } finally {
    await h.t.close();
  }
});

test('the window rolls: a month later new dates appear at the far edge, the past is never recreated, and a purged date stays gone', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const first = occurrences(h, id);
    h.t.clock.set('2026-07-15T10:00:00.000Z');
    const summary = extendSeries(h.t.ctx);
    assert.equal(summary.failed, 0);
    const second = occurrences(h, id);
    const added = second.filter((r) => !first.some((f) => f.id === r.id));
    assert.ok(added.length >= 8 && added.length <= 10, `about a month of a twice-weekly rule: ${added.length}`);
    assert.ok(added.every((r) => r.series_date > '2026-12-14' && r.series_date <= '2027-01-14'), 'only dates between the old and the new edge');
    assert.equal(second.at(-1)?.series_date, '2027-01-14');
    assert.deepEqual(second.slice(0, first.length).map((r) => r.id), first.map((r) => r.id));
    // The oldest reservations are purged (one transaction, as at night): nothing brings them back.
    run(h.t.db, 'DELETE FROM reservations WHERE series_id = ? AND series_date < ?', id, '2026-07-01');
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).some((r) => r.series_date < '2026-07-01'), false);
    // A year on, the window is a whole new one.
    h.t.clock.set('2027-06-15T10:00:00.000Z');
    extendSeries(h.t.ctx);
    const later = occurrences(h, id);
    assert.equal(later.filter((r) => r.series_date > '2027-06-15').length > 40, true);
    assert.equal(later.some((r) => r.series_date > '2027-06-14' && r.series_date < '2027-06-15'), false);
  } finally {
    await h.t.close();
  }
});

test('a date that is taken when the top-up gets to it is skipped for good and recorded, once, and the holder is the one the app tells', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    // Somebody books 14 December 09:00 after the series was made, and the clock moves so that it is in the window... it is already: use the window edge.
    h.t.clock.set('2026-07-15T10:00:00.000Z');
    insertReservation(h.t, { userId: h.ben.id, start: '2027-01-11T08:00:00.000Z', end: '2027-01-11T10:00:00.000Z' }); // Monday 11 January 09:00 local
    const told: Array<{ holder: number; dates: string[] }> = [];
    const summary = extendSeries(h.t.ctx, (note) => told.push({ holder: note.holder.id, dates: note.dates }));
    assert.equal(summary.conflicts, 1);
    assert.deepEqual(told, [{ holder: h.anna.id, dates: ['2027-01-11'] }]);
    assert.deepEqual(skips(h, id), [{ series_date: '2027-01-11', reason: 'conflict', by_user_id: null }]);
    // A second run finds nothing new and tells nobody; cancelling Ben's reservation does not bring the date back.
    told.length = 0;
    extendSeries(h.t.ctx, (note) => told.push({ holder: note.holder.id, dates: note.dates }));
    assert.deepEqual(told, []);
    run(h.t.db, "DELETE FROM reservations WHERE user_id = ? AND series_id IS NULL", h.ben.id);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).some((r) => r.series_date === '2027-01-11'), false);
  } finally {
    await h.t.close();
  }
});

test('a failing series is logged by name and does not stop the others', async () => {
  const h = await createHousehold();
  try {
    const a = insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-06-15', weekdays: 1 });
    const b = insertSeries(h.t, { userId: h.ben.id, firstDate: '2026-06-15', weekdays: 2 });
    // Make the first one fail: a trigger that refuses its bookings.
    h.t.db.exec(`CREATE TRIGGER boom BEFORE INSERT ON reservations WHEN NEW.series_id = ${a} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const summary = extendSeries(h.t.ctx);
    assert.equal(summary.failed, 1);
    assert.equal(summary.series, 1);
    assert.equal(occurrences(h, a).length, 0);
    assert.ok(occurrences(h, b).length > 20, 'the other series was topped up');
    const failure = h.t.logs.find((l) => l['event'] === 'series.extend_failed');
    assert.deepEqual({ ...failure }, { event: 'series.extend_failed', id: a, error: 'Error' });
  } finally {
    await h.t.close();
  }
});

test('the top-up runs at start-up and at every tick, also on a day that is already done, and a failure never blocks the backup', async () => {
  const h = await createHousehold();
  try {
    insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-06-15', weekdays: 8 });
    h.t.app.maintenance.tick();
    const id = one<{ id: number }>(h.t.db, 'SELECT id FROM reservation_series')?.id as number;
    const booked = occurrences(h, id).length;
    assert.ok(booked > 20, 'the first tick books the series');
    assert.ok(h.t.logs.some((l) => l['event'] === 'series.extended'), 'and says so');
    // The daily work is done for today; the top-up still runs. A month on a few more dates come in without a new day... a new day here.
    h.t.clock.set('2026-06-15T18:00:00.000Z');
    const logs = h.t.logs.length;
    h.t.app.maintenance.tick();
    assert.equal(occurrences(h, id).length, booked, 'nothing new the same evening');
    assert.equal(h.t.logs.slice(logs).some((l) => l['event'] === 'series.extended'), false, 'and nothing logged when nothing happened');
    // Break the top-up: the tick goes on to the purge and the backup.
    h.t.db.exec('ALTER TABLE reservation_series RENAME TO reservation_series_gone');
    h.t.clock.set('2026-06-17T10:00:00.000Z');
    assert.doesNotThrow(() => h.t.app.maintenance.tick());
    assert.ok(h.t.logs.some((l) => l['event'] === 'maintenance.error' && l['step'] === 'series'), 'logged, by step');
    h.t.db.exec('ALTER TABLE reservation_series_gone RENAME TO reservation_series');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ retention

test('retention: dates go by their end like any reservation, skip records once the date is before the window, and a series only when nothing refers to it and it is over', async () => {
  const h = await createHousehold();
  try {
    const windowStart = windowStartDate(h.t.clock.now(), TZ, 6);
    const dayBefore = addDateKeyDays(windowStart, -1);
    const skip = (seriesId: number, date: string): void => {
      run(h.t.db, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, ?, 'cancelled', ?, ?)", seriesId, date, h.anna.id, h.t.clock.now().toISOString());
    };
    const old = (seriesId: number, date: string): number =>
      insertReservation(h.t, { userId: h.anna.id, start: `${date}T08:00:00.000Z`, end: `${date}T10:00:00.000Z`, seriesId, seriesDate: date });
    // An open-ended series with an old date and an old skip: both go, the series never does.
    const open = insertSeries(h.t, { userId: h.anna.id, firstDate: '2025-01-06', weekdays: 1 });
    old(open, '2025-01-06');
    skip(open, '2025-01-13');
    // A series that ended long ago and has only old records: it goes with them, in the same run.
    const over = insertSeries(h.t, { userId: h.anna.id, firstDate: '2025-01-07', weekdays: 2, endDate: '2025-03-31' });
    old(over, '2025-01-07');
    skip(over, '2025-01-14');
    // Over, but a date that is still inside the window is left: the series stays.
    const left = insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-01-05', weekdays: 1, endDate: '2026-03-02' });
    insertReservation(h.t, { userId: h.anna.id, start: '2026-03-02T08:00:00.000Z', end: '2026-03-02T10:00:00.000Z', seriesId: left, seriesDate: '2026-03-02' });
    // Over, nothing booked, but a skip record that is still inside the window: the series stays.
    const marked = insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-01-06', weekdays: 2, endDate: '2026-03-03' });
    skip(marked, '2026-02-03');
    // The boundary: a skip on the day before the window starts goes, one on the first day of the window stays.
    const edge = insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-01-07', weekdays: 4 });
    skip(edge, dayBefore);
    skip(edge, windowStart);
    // Ending today or later is not "over": a series that ends next week keeps its row.
    const ending = insertSeries(h.t, { userId: h.anna.id, firstDate: '2026-06-01', weekdays: 8, endDate: '2026-06-20' });

    const result = purge(h.t.db, h.t.clock.now(), TZ, h.t.ctx.log);
    assert.equal(result.reservations, 2, 'the two old dates');
    assert.equal(result.seriesSkips, 3, 'the two old skips and the one on the day before the window');
    assert.equal(result.reservationSeries, 1, 'only the series that is over and has nothing left');
    const kept = many<{ id: number }>(h.t.db, 'SELECT id FROM reservation_series ORDER BY id').map((r) => r.id);
    assert.deepEqual(kept, [open, left, marked, edge, ending]);
    assert.deepEqual(skips(h, edge).map((s) => s.series_date), [windowStart]);
    assert.equal(skips(h, marked).length, 1);
    assert.equal(occurrences(h, left).length, 1);
    const second = purge(h.t.db, h.t.clock.now(), TZ, h.t.ctx.log);
    assert.equal(second.reservations + second.seriesSkips + second.reservationSeries, 0, 'a second run finds nothing more');
    // The admin page counts them.
    const status = (await h.admin.get('/api/admin/retention')).body;
    assert.equal(status.counts.reservationSeries, 5);
    assert.equal(status.counts.seriesSkips, 2);
  } finally {
    await h.t.close();
  }
});

test('retention: the purge is one transaction, so a failing delete of a series leaves everything it deleted before it in place', async () => {
  const h = await createHousehold();
  try {
    const id = insertSeries(h.t, { userId: h.anna.id, firstDate: '2025-01-06', weekdays: 1, endDate: '2025-02-28' });
    run(h.t.db, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, '2025-01-13', 'cancelled', NULL, ?)", id, h.t.clock.now().toISOString());
    h.t.db.exec(`CREATE TRIGGER no_series_delete BEFORE DELETE ON reservation_series BEGIN SELECT RAISE(ABORT, 'no'); END`);
    assert.throws(() => purge(h.t.db, h.t.clock.now(), TZ, h.t.ctx.log));
    assert.equal(count(h, 'reservation_series'), 1, 'rolled back');
    assert.equal(skips(h, id).length, 1, 'and so is the skip delete that came before it');
    h.t.db.exec('DROP TRIGGER no_series_delete');
    purge(h.t.db, h.t.clock.now(), TZ, h.t.ctx.log);
    assert.equal(count(h, 'reservation_series'), 0);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ deactivating the holder

test('deactivating the holder ends their series yesterday and cancels what has not started, edited dates too but not one with a drive; others are untouched; reactivating revives nothing', async () => {
  const h = await createHousehold();
  try {
    const mine = await make(h, h.anna, { weekdays: [THU] });
    const bens = await make(h, h.ben, { weekdays: [TUE] });
    const rows = occurrences(h, mine.id);
    await h.anna.patch(`/api/reservations/${(rows[1] as Occ).id}`, { note: 'Changed' });
    const linked = rows[2] as Occ;
    insertDraft(h.t, { userId: h.anna.id, start: linked.start_utc, reservationId: linked.id });
    // A one-off future reservation of Anna's stays as it is today (documented).
    const oneOff = insertReservation(h.t, { userId: h.anna.id, start: '2026-06-23T08:00:00.000Z', end: '2026-06-23T09:00:00.000Z' });
    // A date of the series that is already over (a past row, by hand) is history and stays.
    const past = insertReservation(h.t, { userId: h.anna.id, start: '2026-06-11T07:00:00.000Z', end: '2026-06-11T09:00:00.000Z', seriesId: mine.id, seriesDate: '2026-06-11' });
    h.t.logs.length = 0;

    const off = await h.admin.patch(`/api/admin/users/${h.anna.id}`, { active: false });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(occurrences(h, mine.id).map((r) => r.id).sort((a, b) => a - b), [past, linked.id].sort((a, b) => a - b), 'the past date and the one with a drive');
    assert.equal(one<{ end_date: string }>(h.t.db, 'SELECT end_date FROM reservation_series WHERE id = ?', mine.id)?.end_date, '2026-06-14', 'ended yesterday');
    assert.equal(one<{ n: number }>(h.t.db, 'SELECT COUNT(*) AS n FROM reservations WHERE id = ?', oneOff)?.n, 1);
    assert.ok(occurrences(h, bens.id).length > 20, 'Ben\'s series is untouched');
    const line = h.t.logs.find((l) => l['event'] === 'user.updated');
    assert.equal(line?.['seriesStopped'], 1);
    assert.ok(Number(line?.['seriesDatesCancelled']) > 20);

    // Reactivating does not bring it back, and the top-up never books for the stopped series.
    assert.equal((await h.admin.patch(`/api/admin/users/${h.anna.id}`, { active: true })).status, 200);
    h.t.clock.set('2026-07-20T10:00:00.000Z');
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, mine.id).length, 2, 'still only the two');
    // An inactive holder is skipped even by a series that was left active (a restored backup, say).
    // (An hour of its own, so a collision cannot be the reason that nothing was booked: with the holder active it books.)
    const ghost = insertSeries(h.t, { userId: h.carla.id, firstDate: '2026-07-20', weekdays: 1, startTime: '03:00', endTime: '04:00' });
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.carla.id);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, ghost).length, 0, 'nothing is booked for an inactive holder');
    run(h.t.db, 'UPDATE users SET active = 1 WHERE id = ?', h.carla.id);
    extendSeries(h.t.ctx);
    assert.ok(occurrences(h, ghost).length > 20, 'the same series books as soon as its holder is active');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ a date is a reservation like any other

test('the overlap rule and the km list treat a date of a series like a one-off, and cancelling it skips that date', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [THU] });
    const first = occurrences(h, id)[0] as Occ;
    // The overlap rule: nobody else can book the time of a date.
    const clash = await h.ben.post('/api/reservations', { start: first.start_utc, end: first.end_utc });
    assert.equal(clash.status, 409);
    // The km list: a date that has ended without a drive is listed for its holder, exactly like a one-off that ended the same day.
    const oneOff = insertReservation(h.t, { userId: h.anna.id, start: '2026-06-17T07:00:00.000Z', end: '2026-06-17T09:00:00.000Z' });
    h.t.clock.set(new Date(Date.parse(first.end_utc) + 3_600_000).toISOString());
    const pending = (await h.anna.get('/api/usage/pending')).body;
    const listed = pending.items[0].reservations as Json[];
    assert.deepEqual(listed.map((r) => r.id).sort((a, b) => a - b), [oneOff, first.id].sort((a, b) => a - b));
    const mine = listed.find((r) => r.id === first.id) as Json;
    const plain = listed.find((r) => r.id === oneOff) as Json;
    assert.equal(mine.kmState, 'missing');
    assert.equal(mine.kmState, plain.kmState);
    assert.equal(mine.series.id, id, 'the date says which series it is from');
    assert.equal(plain.series, undefined, 'a one-off has no series key at all');
    // "Cancel unused" is the ordinary cancel: it skips that date for good.
    const gone = await h.admin.del(`/api/reservations/${first.id}`);
    assert.equal(gone.status, 204);
    assert.deepEqual(skips(h, id).map((s) => [s.series_date, s.reason, s.by_user_id]), [[first.series_date, 'cancelled', h.admin.id]]);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).some((r) => r.series_date === first.series_date), false, 'not booked again');
    assert.equal((await h.anna.get('/api/usage/pending')).body.count, 1, 'only the one-off is left on the list');
  } finally {
    await h.t.close();
  }
});

test('the reminders, a traffic ticket and the calendar feed see a date of a series as a reservation', async () => {
  const stub = stubFetch();
  const h = await createHousehold({ env: { PUSH_CONTACT: 'https://car.example.test' }, fetch: stub.fetch });
  try {
    const phone = makeSubscriber();
    assert.equal((await h.anna.post('/api/push/subscribe', phone.subscription)).status, 201);
    const { id } = await make(h, h.anna, { weekdays: [THU], startTime: '09:00', endTime: '11:00' });
    const first = occurrences(h, id)[0] as Occ;
    assert.equal(first.start_utc, '2026-06-18T07:00:00.000Z');

    // The feed lists it with a stable UID (the reservation id), summary and times only.
    const feed = await h.ben.post('/api/calendar-feed', {});
    const feedPath = feed.body.feed.path as string;
    const uids = parseIcs((await h.t.client().get(feedPath)).text).events.map((e) => valueOf(e, 'UID'));
    assert.ok(uids.includes(`reservation-${first.id}@gedeelde-auto`));
    assert.equal(uids.length, occurrences(h, id).length);

    // Reminders: half an hour before the start, once; a second tick sends nothing more.
    h.t.clock.set('2026-06-18T06:30:00.000Z');
    assert.equal((await h.t.app.reminders.tick()).sent, 1);
    assert.equal((await h.t.app.reminders.tick()).claimed, 0);
    assert.equal(stub.calls.filter((c) => c.url === phone.endpoint).length, 1);
    assert.deepEqual(many(h.t.db, 'SELECT kind FROM reminders_sent WHERE reservation_id = ?', first.id), [{ kind: 'start' }]);

    // A ticket during the date names its holder, by the confirmed reservation.
    h.t.clock.set('2026-06-18T12:00:00.000Z');
    const ticket = await h.ben.post('/api/tickets', { at: '2026-06-18T08:15:00.000Z' });
    assert.equal(ticket.status, 201, ticket.text);
    assert.equal(ticket.body.ticket.driver.id, h.anna.id);
    assert.equal(ticket.body.ticket.basis, 'reservation');

    // The same UIDs on the next fetch.
    const again = parseIcs((await h.t.client().get(feedPath)).text).events.map((e) => valueOf(e, 'UID'));
    assert.ok(again.includes(`reservation-${first.id}@gedeelde-auto`));
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ cost

test('30 series over the window with a clash check against all of them, and a top-up when everything is booked, stay far inside the budget', async () => {
  const h = await createHousehold();
  try {
    const started = performance.now();
    // 30 rules that do not overlap: one weekday and one half hour each, spread over the week.
    const owners = [h.anna, h.ben, h.carla];
    for (let i = 0; i < 30; i += 1) {
      const hourStart = 6 + Math.floor(i / 7);
      insertSeries(h.t, { userId: (owners[i % 3] as Household['anna']).id, firstDate: '2026-06-15', weekdays: 1 << (i % 7), startTime: `${String(hourStart).padStart(2, '0')}:00`, endTime: `${String(hourStart).padStart(2, '0')}:30` });
    }
    const first = extendSeries(h.t.ctx);
    assert.equal(first.failed, 0);
    assert.equal(first.series, 30);
    const total = count(h, 'reservations');
    assert.ok(total > 600, `about 30 series x 26 weeks: ${total}`);
    // A request that has to compare a new rule with all of them.
    const res = await h.admin.post('/api/series', valid({ weekdays: [MON], startTime: '20:00', endTime: '21:00', preview: true }));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.ok, true, res.text);
    assert.ok(performance.now() - started < 8_000, 'a few hundred milliseconds in practice; the budget is generous so a slow machine does not flake');
    // A top-up when everything is booked is a look, not a write.
    const t1 = performance.now();
    assert.deepEqual({ ...extendSeries(h.t.ctx) }, { series: 30, booked: 0, conflicts: 0, failed: 0 });
    assert.ok(performance.now() - t1 < 3_000);
  } finally {
    await h.t.close();
  }
});
