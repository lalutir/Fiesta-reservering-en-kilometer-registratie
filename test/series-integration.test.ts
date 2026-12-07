// What the other series tests leave open, where the clock or the whole app is involved: the two clock changes through the API
// and the top-up, the window rolling for a whole year against a model written here, the clash check looking past the window,
// dates that are under way or over, a date with a drive linked to it, the reminders and the drive log of a date, and the
// cancel of one date as one transaction. The pure rule maths is in test/series-rule.test.ts, the main routes in
// test/series.test.ts, the start-up and the backup in test/maintenance.test.ts.
//
// The default clock is 12:00 on Monday 15 June 2026 in Amsterdam (10:00 UTC, summer time); the window then runs to 15 December.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { many, one } from '../src/db.ts';
import { extendSeries, type ConflictNote } from '../src/series.ts';
import { windowBounds } from '../src/validate.ts';
import { ODO, createHousehold, insertDraft, makeSubscriber, stubFetch, type Household, type Json } from './helpers.ts';

const TZ = 'Europe/Amsterdam';

const MON = 0;
const TUE = 1;
const WED = 2;
const THU = 3;
const SAT = 5;
const SUN = 6;

const valid = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ weekdays: [MON, THU], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', ...over });

interface Occ {
  id: number;
  series_date: string;
  start_utc: string;
  end_utc: string;
  series_edited: number;
  note: string;
}
const OCC_COLUMNS = 'id, series_date, start_utc, end_utc, series_edited, note';
const occurrences = (h: Household, seriesId: number): Occ[] => many<Occ>(h.t.db, `SELECT ${OCC_COLUMNS} FROM reservations WHERE series_id = ? ORDER BY series_date`, seriesId);
const occurrence = (h: Household, id: number): Occ => one<Occ>(h.t.db, `SELECT ${OCC_COLUMNS} FROM reservations WHERE id = ?`, id) as Occ;
const skips = (h: Household, seriesId: number): Array<{ series_date: string; reason: string; by_user_id: number | null }> =>
  many(h.t.db, 'SELECT series_date, reason, by_user_id FROM reservation_series_skips WHERE series_id = ? ORDER BY series_date', seriesId);
const countOf = (h: Household, table: string): number => one<{ n: number }>(h.t.db, `SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;

async function make(h: Household, who = h.anna, over: Record<string, unknown> = {}): Promise<{ id: number; body: Json }> {
  const res = await who.post('/api/series', valid(over));
  assert.equal(res.status, 201, res.text);
  return { id: res.body.series.id, body: res.body };
}

// ------------------------------------------------------------------ the two clock changes, through the API and the top-up

test('the spring change: a date whose wall clock does not exist is recorded as a skip and never booked, and the preview says so before anything is made', async () => {
  // Monday 1 March 2027, 11:00 in Amsterdam. The window runs to 1 September; the clocks go forward on Sunday 28 March.
  const h = await createHousehold({ now: '2027-03-01T10:00:00.000Z' });
  try {
    // 02:30 does not exist that night (02:00 jumps to 03:00): it resolves to 03:30 CEST, which is after the 03:15 end, so there is no reservation.
    const rule = { weekdays: [SUN], intervalWeeks: 1, startTime: '02:30', endTime: '03:15', firstDate: '2027-03-14' };
    const preview = await h.anna.post('/api/series', { ...rule, preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.ok, true);
    assert.deepEqual(preview.body.result.skipped, [{ date: '2027-03-28', reason: 'invalid_time' }], 'no one holds it: the date has no such time');
    assert.equal(countOf(h, 'reservation_series') + countOf(h, 'reservations') + countOf(h, 'reservation_series_skips'), 0, 'a preview writes nothing');

    const real = await h.anna.post('/api/series', rule);
    assert.equal(real.status, 201, real.text);
    assert.deepEqual(real.body.result, preview.body.result, 'the preview told the truth');
    const id = real.body.series.id as number;
    const rows = occurrences(h, id);
    assert.equal(real.body.result.booked, rows.length);
    assert.equal(rows.some((r) => r.series_date === '2027-03-28'), false, 'nothing is booked for the date that has no such time');
    assert.deepEqual([rows[0]?.series_date, rows[0]?.start_utc, rows[0]?.end_utc], ['2027-03-14', '2027-03-14T01:30:00.000Z', '2027-03-14T02:15:00.000Z'], '02:30 to 03:15 on winter time');
    const after = rows.find((r) => r.series_date === '2027-04-04');
    assert.deepEqual([after?.start_utc, after?.end_utc], ['2027-04-04T00:30:00.000Z', '2027-04-04T01:15:00.000Z'], 'and the same wall clock on summer time');
    assert.deepEqual(skips(h, id), [{ series_date: '2027-03-28', reason: 'invalid_time', by_user_id: null }]);

    // It is not tried again, however often the top-up runs.
    extendSeries(h.t.ctx);
    extendSeries(h.t.ctx);
    assert.equal(occurrences(h, id).length, rows.length);
    assert.equal(skips(h, id).length, 1);
  } finally {
    await h.t.close();
  }
});

test('the top-up meets both clock changes: the repeated autumn hour books the first 02:30, and a spring date with no such time is skipped without telling the holder', async () => {
  // Sunday 20 September 2026, 12:00 in Amsterdam: the window runs to 20 March 2027, so the autumn change (25 October) is in it and the spring change is not.
  const h = await createHousehold({ now: '2026-09-20T10:00:00.000Z' });
  try {
    const { id } = await make(h, h.anna, { weekdays: [SUN], startTime: '02:30', endTime: '03:15', firstDate: '2026-09-27' });
    const autumn = occurrences(h, id).find((r) => r.series_date === '2026-10-25');
    assert.equal(autumn?.start_utc, '2026-10-25T00:30:00.000Z', 'the first 02:30, which is still summer time');
    assert.equal(autumn?.end_utc, '2026-10-25T02:15:00.000Z', '03:15 is winter time: an hour and three quarters in all');
    assert.equal(occurrences(h, id).at(-1)?.series_date, '2027-03-14');

    // The far edge moves past the night of 28 March 2027: the date before it is booked, that night is skipped for good.
    h.t.clock.set('2026-10-01T10:00:00.000Z');
    const told: ConflictNote[] = [];
    const summary = extendSeries(h.t.ctx, (note) => told.push(note));
    assert.deepEqual({ ...summary }, { series: 1, booked: 1, conflicts: 0, failed: 0 });
    assert.deepEqual(told, [], 'a time that does not exist is nobody\'s conflict: the holder is not told');
    assert.equal(occurrences(h, id).at(-1)?.series_date, '2027-03-21');
    assert.equal(occurrences(h, id).some((r) => r.series_date === '2027-03-28'), false);
    assert.deepEqual(skips(h, id), [{ series_date: '2027-03-28', reason: 'invalid_time', by_user_id: null }]);
    h.t.clock.set('2026-10-02T10:00:00.000Z');
    assert.deepEqual({ ...extendSeries(h.t.ctx) }, { series: 1, booked: 0, conflicts: 0, failed: 0 }, 'and it is not tried again');
    assert.equal(skips(h, id).length, 1);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the window rolls for a year

const DAY = 86_400_000;
const msOf = (key: string): number => Date.parse(`${key}T00:00:00.000Z`);
const keyOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const weekdayOf = (ms: number): number => (new Date(ms).getUTCDay() + 6) % 7;

/**
 * Amsterdam is on summer time (UTC+2) on these dates, written from the calendar and not from the code under test: the clocks
 * went forward on 29 March 2026 and 28 March 2027 and back on 25 October 2026 and 31 October 2027, at 01:00 UTC. None of the
 * times used below is near a change, so the date alone decides.
 */
const offsetHours = (date: string): number => ((date >= '2026-03-29' && date <= '2026-10-24') || (date >= '2027-03-28' && date <= '2027-10-30') ? 2 : 1);
const utcOf = (date: string, hhmm: string): string => new Date(Date.parse(`${date}T${hhmm}:00.000Z`) - offsetHours(date) * 3_600_000).toISOString();

interface Model {
  weekdays: number[];
  intervalWeeks: number;
  startTime: string;
  endTime: string;
  firstDate: string;
}

/** Every date of the rule up to the end of 2027 with its start and end, day by day: the week of the first date is week 0. */
function naive(rule: Model): Array<{ date: string; start: string; end: string }> {
  const out: Array<{ date: string; start: string; end: string }> = [];
  const firstMonday = msOf(rule.firstDate) - weekdayOf(msOf(rule.firstDate)) * DAY;
  for (let t = msOf(rule.firstDate); t < msOf('2028-01-01'); t += DAY) {
    if (!rule.weekdays.includes(weekdayOf(t))) continue;
    const weeks = Math.round((t - weekdayOf(t) * DAY - firstMonday) / (7 * DAY));
    if (weeks % rule.intervalWeeks !== 0) continue;
    const date = keyOf(t);
    out.push({ date, start: utcOf(date, rule.startTime), end: utcOf(date, rule.endTime) });
  }
  return out;
}

test('the window rolls for a year: every week the booked dates are exactly those of the rule that start after it was made and at or before the far edge, none twice, none renumbered, both clock changes included', async () => {
  const h = await createHousehold();
  try {
    const made = h.t.clock.now().getTime();
    const madeIso = new Date(made).toISOString();
    const rules: Array<{ who: Household['anna']; model: Model }> = [
      { who: h.anna, model: { weekdays: [MON, THU], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15' } },
      { who: h.ben, model: { weekdays: [TUE], intervalWeeks: 3, startTime: '14:00', endTime: '15:00', firstDate: '2026-06-16' } },
      { who: h.carla, model: { weekdays: [WED, SAT], intervalWeeks: 2, startTime: '07:00', endTime: '08:00', firstDate: '2026-06-17' } },
    ];
    const seriesIds: number[] = [];
    for (const { who, model } of rules) seriesIds.push((await make(h, who, { ...model })).id);
    const dates = rules.map((r) => naive(r.model));
    const ids = new Map<string, number>();

    for (let week = 0; week <= 52; week += 1) {
      h.t.clock.set(new Date(made + week * 7 * DAY).toISOString());
      if (week > 0) assert.equal(extendSeries(h.t.ctx).failed, 0, `week ${week}`);
      const edge = windowBounds(h.t.clock.now(), TZ, 6).to;
      for (const [i, id] of seriesIds.entries()) {
        const expected = (dates[i] ?? []).filter((o) => o.start > madeIso && o.start <= edge).map((o) => ({ date: o.date, start: o.start, end: o.end }));
        const rows = occurrences(h, id);
        assert.deepEqual(
          rows.map((r) => ({ date: r.series_date, start: r.start_utc, end: r.end_utc })),
          expected,
          `series ${i}, week ${week} (edge ${edge})`,
        );
        for (const r of rows) {
          const key = `${id}:${r.series_date}`;
          assert.equal(ids.get(key) ?? r.id, r.id, `${key} keeps its reservation id`);
          ids.set(key, r.id);
        }
      }
    }
    // A year on, the far edge is 14 December 2027, so both clock changes of the year (autumn 2026, spring and autumn 2027) were crossed.
    assert.equal(occurrences(h, seriesIds[0] as number).at(-1)?.series_date, '2027-12-13');
    const autumn = occurrences(h, seriesIds[0] as number).find((r) => r.series_date === '2027-11-01');
    assert.equal(autumn?.start_utc, '2027-11-01T08:00:00.000Z', '09:00 is 09:00 again, on winter time');
    assert.equal(skips(h, seriesIds[0] as number).length, 0, 'nothing was skipped on the way');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ a clash is looked for past the window

/** Anna: Monday 09:00 to 11:00 every 3 weeks from 15 June (weeks 0, 3, 6 ...; 21 December is week 27 and 11 January 2027 week 30). */
async function householdWithAnnasSeries(): Promise<Household> {
  const h = await createHousehold();
  await make(h, h.anna, { weekdays: [MON], intervalWeeks: 3, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15' });
  return h;
}

test('two rules are compared for twelve months, not only inside the window: a clash that first happens after the far edge refuses the new rule, and ending it before that date does not', async () => {
  const h = await householdWithAnnasSeries();
  try {
    // 14 December (week 26, the last Monday inside the window) is not hers; every 4 weeks the next ones are weeks 30, 34 ...: 11 January 2027 is week 30, hers too.
    const rule = { weekdays: [MON], intervalWeeks: 4, startTime: '10:00', endTime: '12:00', firstDate: '2026-12-14' };
    const clash = await h.ben.post('/api/series', rule);
    assert.equal(clash.status, 409, clash.text);
    assert.equal(clash.body.error.code, 'series_clash');
    assert.equal(clash.body.error.conflict.date, '2027-01-11', 'a date beyond the edge of the window, 15 December');
    assert.equal(clash.body.error.conflict.userName, 'Anna');
    assert.equal(countOf(h, 'reservation_series'), 1, 'nothing was made');
    // The preview says the same, as data.
    const preview = await h.ben.post('/api/series', { ...rule, preview: true });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.refusal.code, 'series_clash');
    // Ended before that Monday there is nothing to clash with.
    const ended = await h.ben.post('/api/series', { ...rule, endDate: '2027-01-10' });
    assert.equal(ended.status, 201, ended.text);
    assert.equal(ended.body.result.booked, 1, 'the 14th only');
  } finally {
    await h.t.close();
  }
});

test('two rules on the same weekday and hour that take turns never clash, however long they run', async () => {
  const h = await householdWithAnnasSeries();
  try {
    // Every 3 weeks as well, but from week 26, which is 2 modulo 3: her Mondays are 0 modulo 3.
    const turns = await h.ben.post('/api/series', { weekdays: [MON], intervalWeeks: 3, startTime: '10:00', endTime: '12:00', firstDate: '2026-12-14' });
    assert.equal(turns.status, 201, turns.text);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ dates that are under way or over

test('"this and all following" and "stop the series" leave a date alone that is under way or over, also when it is the chosen date itself', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [MON, THU], startTime: '09:00', endTime: '13:00' });
    const today = occurrences(h, id)[0] as Occ;
    assert.equal(today.series_date, '2026-06-18', 'the Monday had started when the series was made');

    // Thursday 18 June, 11:30 local: the date of the day is under way (09:00 to 13:00), and it is the chosen date.
    h.t.clock.set('2026-06-18T09:30:00.000Z');
    const edit = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-18', startTime: '14:00', endTime: '16:00' });
    assert.equal(edit.status, 200, edit.text);
    assert.deepEqual(occurrence(h, today.id), today, 'the date that is under way is not touched');
    const later = occurrences(h, id).filter((r) => r.series_date > '2026-06-18');
    assert.ok(later.length > 40, `the dates after it moved: ${later.length}`);
    for (const r of later) assert.equal(r.start_utc.slice(11, 16), r.series_date < '2026-10-25' ? '12:00' : '13:00', `${r.series_date} is at 14:00 local`);

    // The preview of stopping from the same date: everything after it, and not the date that is under way.
    const preview = await h.anna.post(`/api/series/${id}/stop`, { preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.result.removed, later.length);
    assert.deepEqual(occurrence(h, today.id), today);

    // Two hours later the date is over: stopping from today (the default) leaves it in the series too.
    h.t.clock.set('2026-06-18T12:30:00.000Z');
    const stop = await h.anna.post(`/api/series/${id}/stop`, {});
    assert.equal(stop.status, 200, stop.text);
    assert.equal(stop.body.result.removed, later.length);
    assert.deepEqual(occurrences(h, id), [today], 'only the date that is over is left, still part of the series');
    assert.equal(one<{ end_date: string }>(h.t.db, 'SELECT end_date FROM reservation_series WHERE id = ?', id)?.end_date, '2026-06-17', 'the series ends the day before the chosen date');
  } finally {
    await h.t.close();
  }
});

test('"this and all following" keeps a date that has a drive linked to it exactly as it is, and says so; the link survives', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [THU] });
    const rows = occurrences(h, id);
    const linked = rows[2] as Occ;
    const draft = insertDraft(h.t, { userId: h.anna.id, start: linked.start_utc, reservationId: linked.id });
    const edit = { from: '2026-06-18', startTime: '14:00', endTime: '16:00' };

    const preview = await h.anna.patch(`/api/series/${id}`, { ...edit, preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(occurrences(h, id), rows, 'a preview changes nothing');
    const real = await h.anna.patch(`/api/series/${id}`, edit);
    assert.equal(real.status, 200, real.text);
    assert.deepEqual(real.body.result, preview.body.result, 'the preview told the truth');
    assert.deepEqual(real.body.result.kept.map((k: Json) => [k.date, k.reason]), [[linked.series_date, 'linked']]);
    assert.deepEqual(occurrence(h, linked.id), linked, 'the date with the drive is as it was');
    assert.equal(one<{ reservation_id: number }>(h.t.db, 'SELECT reservation_id FROM usage WHERE id = ?', draft)?.reservation_id, linked.id, 'and the drive is still linked to it');
    const moved = occurrences(h, id).filter((r) => r.id !== linked.id);
    assert.equal(moved.length, rows.length - 1);
    assert.ok(moved.every((r) => r.start_utc.slice(11, 16) === (r.series_date < '2026-10-25' ? '12:00' : '13:00')), 'every other date moved, in place');
    assert.deepEqual(moved.map((r) => r.id), rows.filter((r) => r.id !== linked.id).map((r) => r.id), 'with the same reservation ids');
  } finally {
    await h.t.close();
  }
});

test('a change of the times keeps the weeks an every-2-weeks series runs in; a change of the step or the days counts again from the chosen date', async () => {
  const h = await createHousehold();
  try {
    // Mondays every 2 weeks from 15 June: weeks 0, 2, 4 ... The first one that is still to come is 29 June.
    const { id } = await make(h, h.anna, { weekdays: [MON], intervalWeeks: 2, firstDate: '2026-06-15' });
    const dates = (): string[] => occurrences(h, id).map((r) => r.series_date);
    const row = (): { first_date: string; anchor_date: string } => one(h.t.db, 'SELECT first_date, anchor_date FROM reservation_series WHERE id = ?', id) as { first_date: string; anchor_date: string };
    assert.deepEqual(dates().slice(0, 3), ['2026-06-29', '2026-07-13', '2026-07-27']);

    // From Monday 22 June, a week the series does not run in: only the time changes, so the weeks stay as they were.
    const times = await h.anna.patch(`/api/series/${id}`, { from: '2026-06-22', startTime: '10:00', endTime: '12:00' });
    assert.equal(times.status, 200, times.text);
    assert.deepEqual(dates().slice(0, 3), ['2026-06-29', '2026-07-13', '2026-07-27'], 'the same weeks, not the ones that start counting at 22 June');
    assert.equal(occurrences(h, id)[0]?.start_utc, '2026-06-29T08:00:00.000Z', 'at the new time');
    assert.deepEqual(row(), { first_date: '2026-06-22', anchor_date: '2026-06-15' }, 'the first date moved forward, the week count did not');

    // The step changes from Monday 13 July (a week it runs in): counting starts at that date, and what came before is as it was.
    const step = await h.anna.patch(`/api/series/${id}`, { from: '2026-07-13', intervalWeeks: 3 });
    assert.equal(step.status, 200, step.text);
    assert.deepEqual(dates().slice(0, 5), ['2026-06-29', '2026-07-13', '2026-08-03', '2026-08-24', '2026-09-14']);
    assert.equal(row().anchor_date, '2026-07-13');

    // The days change from Tuesday 1 September: every 3 weeks again from that date, Mondays from before it stay as they are.
    const days = await h.anna.patch(`/api/series/${id}`, { from: '2026-09-01', weekdays: [TUE] });
    assert.equal(days.status, 200, days.text);
    assert.deepEqual(dates().slice(0, 7), ['2026-06-29', '2026-07-13', '2026-08-03', '2026-08-24', '2026-09-01', '2026-09-22', '2026-10-13']);
    assert.equal(row().anchor_date, '2026-09-01');
  } finally {
    await h.t.close();
  }
});

test('a change from a date far ahead first books what the old rule still owes before that date, so no date between now and the chosen date is lost', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    assert.equal(occurrences(h, id).at(-1)?.series_date, '2026-12-14', 'booked to the edge of the window');
    // A month on nothing has topped it up yet (the window now runs to 14 January 2027), and the change starts at the far end of it.
    h.t.clock.set('2026-07-14T10:00:00.000Z');
    const res = await h.anna.patch(`/api/series/${id}`, { from: '2027-01-11', startTime: '11:00', endTime: '13:00' });
    assert.equal(res.status, 200, res.text);
    const rows = occurrences(h, id);
    const owed = rows.filter((r) => r.series_date > '2026-12-14' && r.series_date < '2027-01-11');
    assert.deepEqual(owed.map((r) => r.series_date), ['2026-12-17', '2026-12-21', '2026-12-24', '2026-12-28', '2026-12-31', '2027-01-04', '2027-01-07'], 'nothing between the old edge and the chosen date is missing');
    assert.ok(owed.every((r) => r.start_utc.endsWith('T08:00:00.000Z')), 'and those were booked with the old time, 09:00 local');
    const changed = rows.filter((r) => r.series_date >= '2027-01-11');
    assert.deepEqual(changed.map((r) => [r.series_date, r.start_utc]), [['2027-01-11', '2027-01-11T10:00:00.000Z'], ['2027-01-14', '2027-01-14T10:00:00.000Z']], 'and the chosen date on is at 11:00 local, up to the new edge');
    assert.equal(rows.filter((r) => r.series_date < '2026-12-15').every((r) => r.start_utc.slice(11, 16) === (r.series_date < '2026-10-25' ? '07:00' : '08:00')), true, 'the dates before are as they were');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ a date is a reservation like any other

test('every date of a series has its own reminders, once each: at the end and an hour after it, and the next date starts again', async () => {
  const stub = stubFetch();
  const h = await createHousehold({ env: { PUSH_CONTACT: 'https://car.example.test' }, fetch: stub.fetch });
  try {
    const phone = makeSubscriber();
    assert.equal((await h.anna.post('/api/push/subscribe', phone.subscription)).status, 201);
    const { id } = await make(h, h.anna, { weekdays: [THU], startTime: '09:00', endTime: '11:00' });
    const [first, second] = occurrences(h, id) as [Occ, Occ];
    assert.deepEqual([first.series_date, second.series_date], ['2026-06-18', '2026-06-25']);
    const reached = (): number => stub.calls.filter((c) => c.url === phone.endpoint).length;

    // 11:00 local: the date is over, nothing was registered.
    h.t.clock.set('2026-06-18T09:00:00.000Z');
    assert.equal((await h.t.app.reminders.tick()).sent, 1);
    assert.equal((await h.t.app.reminders.tick()).claimed, 0, 'a second tick at the same moment sends nothing');
    // An hour later: the one that asks again.
    h.t.clock.set('2026-06-18T10:00:00.000Z');
    assert.equal((await h.t.app.reminders.tick()).sent, 1);
    assert.equal((await h.t.app.reminders.tick()).claimed, 0);
    // The next Thursday, half an hour before 09:00: the next date is a reservation of its own, and starts from the beginning.
    h.t.clock.set('2026-06-25T06:30:00.000Z');
    assert.equal((await h.t.app.reminders.tick()).sent, 1);
    assert.equal((await h.t.app.reminders.tick()).claimed, 0);

    assert.deepEqual(
      many(h.t.db, 'SELECT reservation_id, kind FROM reminders_sent ORDER BY sent_at, reservation_id'),
      [
        { reservation_id: first.id, kind: 'end' },
        { reservation_id: first.id, kind: 'repeat' },
        { reservation_id: second.id, kind: 'start' },
      ],
    );
    assert.equal(reached(), 3, 'one push to the one device each time');
  } finally {
    await h.t.close();
  }
});

test('a drive logged for a date of a series registers it like any reservation: the card, the detail, the history and the km list agree, and the next date still has to be registered', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h, h.anna, { weekdays: [THU], startTime: '09:00', endTime: '11:00' });
    const [first, second] = occurrences(h, id) as [Occ, Occ];
    // 12:00 local on the day, an hour after the end: the date is over and nothing is registered yet.
    h.t.clock.set('2026-06-18T10:00:00.000Z');
    assert.equal(((await h.anna.get(`/api/reservations/${first.id}`)).body.reservation as Json).kmState, 'missing');
    assert.equal((await h.anna.get('/api/usage/pending')).body.count, 1);

    const drive = await h.anna.post('/api/usage', { start: '2026-06-18T07:05:00.000Z', end: '2026-06-18T08:55:00.000Z', ...ODO, reservationId: first.id });
    assert.equal(drive.status, 201, drive.text);

    const detail = (await h.ben.get(`/api/reservations/${first.id}`)).body.reservation as Json;
    assert.equal(detail.kmState, 'registered');
    assert.equal(detail.drive.id, drive.body.usage.id);
    assert.equal(detail.drive.linked, true);
    assert.equal(detail.series.id, id, 'and it is still a date of the series');
    const listed = ((await h.ben.get('/api/reservations')).body.items as Json[]).find((r) => r.id === first.id) as Json;
    assert.equal(listed.kmState, 'registered');
    const history = (await h.ben.get('/api/history')).body;
    assert.equal((history.reservations as Json[]).find((r) => r.id === first.id)?.drive.id, drive.body.usage.id, 'reserved versus actual: the drive is on the reservation');
    assert.equal(history.usage[0].reservation.id, first.id, 'and the reservation is on the drive');
    assert.equal((await h.anna.get('/api/usage/pending')).body.count, 0, 'nothing is left to register');
    assert.equal(((await h.ben.get(`/api/reservations/${second.id}`)).body.reservation as Json).kmState, 'missing', 'the next date is not registered by it');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ one date is one transaction

test('cancelling a date is one transaction: when the skip cannot be written, the reservation is not deleted either, and it can be cancelled once the fault is gone', async () => {
  const h = await createHousehold();
  try {
    const { id } = await make(h);
    const rows = occurrences(h, id);
    const target = rows[1] as Occ;
    h.t.db.exec(`CREATE TRIGGER no_skips BEFORE INSERT ON reservation_series_skips BEGIN SELECT RAISE(ABORT, 'no'); END`);
    const failed = await h.anna.del(`/api/reservations/${target.id}`);
    assert.equal(failed.status, 500, failed.text);
    assert.deepEqual(occurrences(h, id), rows, 'the reservation is still there, untouched');
    assert.deepEqual(skips(h, id), [], 'and no skip was written');
    h.t.db.exec('DROP TRIGGER no_skips');
    assert.equal((await h.anna.del(`/api/reservations/${target.id}`)).status, 204);
    assert.deepEqual(skips(h, id), [{ series_date: target.series_date, reason: 'cancelled', by_user_id: h.anna.id }]);
    assert.equal(occurrences(h, id).length, rows.length - 1);
  } finally {
    await h.t.close();
  }
});
