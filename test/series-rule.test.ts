// The pure maths of a standing weekly reservation (src/series-rule.ts): which dates a rule asks for, what a date
// resolves to on the wall clock across both clock changes, what is booked from now on, and when two rules clash.
// The expansion is compared with a naive day-by-day model written here without any of the helpers under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERIES_LIMITS,
  clashHorizon,
  firstClash,
  firstSelfOverlap,
  isOnRule,
  planRule,
  resolveOccurrence,
  ruleDates,
  ruleIntervals,
  wallSpanMinutes,
  weekdayMask,
  weekdaysOf,
  type Interval,
  type SeriesRule,
} from '../src/series-rule.ts';
import { localInputToUtc } from '../shared/time.js';

const AMS = 'Europe/Amsterdam';
const NYC = 'America/New_York';
const DAY = 86_400_000;

function rule(over: Partial<SeriesRule> = {}): SeriesRule {
  const firstDate = over.firstDate ?? '2026-06-15';
  return { weekdays: weekdayMask([0]), intervalWeeks: 1, startTime: '10:00', endTime: '12:00', firstDate, anchorDate: over.anchorDate ?? firstDate, endDate: null, ...over };
}

// ------------------------------------------------------------------------------------- the naive model

/** Milliseconds of midnight UTC on a 'YYYY-MM-DD' date, by the Date constructor only. */
const msOf = (key: string): number => Date.parse(`${key}T00:00:00.000Z`);
const keyOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The definition of the rule written out day by day: a date counts when it is inside the bounds, its weekday (Monday = bit 0)
 * is chosen, and the week it is in lies a multiple of `interval` weeks after the week of the anchor date.
 */
function naiveDates(r: SeriesRule, from: string, to: string): string[] {
  const out: string[] = [];
  const anchorWeekday = (new Date(msOf(r.anchorDate)).getUTCDay() + 6) % 7;
  const anchorMonday = msOf(r.anchorDate) - anchorWeekday * DAY;
  for (let t = msOf(from); t <= msOf(to); t += DAY) {
    const key = keyOf(t);
    if (key < r.firstDate) continue;
    if (r.endDate !== null && key > r.endDate) continue;
    const weekday = (new Date(t).getUTCDay() + 6) % 7;
    if (((r.weekdays >> weekday) & 1) === 0) continue;
    const weeks = Math.round((t - weekday * DAY - anchorMonday) / (7 * DAY));
    if (weeks % r.intervalWeeks !== 0) continue;
    out.push(key);
  }
  return out;
}

/** mulberry32: a small seeded generator, so a failing case can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function randomRule(next: () => number): SeriesRule {
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const weekdays = int(1, 127);
  const first = keyOf(msOf('2026-01-01') + int(0, 700) * DAY);
  // The anchor lies on or before the first date: a rule that was edited from a later date keeps its older anchor.
  const anchor = keyOf(msOf(first) - int(0, 3) * 7 * DAY - int(0, 6) * DAY);
  const endDate = next() < 0.5 ? null : keyOf(msOf(first) + int(0, 400) * DAY);
  let startTime = `${pad2(int(0, 23))}:${pad2(int(0, 59))}`;
  let endTime = `${pad2(int(0, 23))}:${pad2(int(0, 59))}`;
  if (startTime === endTime) endTime = `${pad2((Number(endTime.slice(0, 2)) + 1) % 24)}:${endTime.slice(3)}`;
  startTime = startTime.length === 5 ? startTime : '10:00';
  return { weekdays, intervalWeeks: int(1, 4), startTime, endTime, firstDate: first, anchorDate: anchor, endDate };
}

test('property: the dates of a rule equal the naive day-by-day model for 600 seeded random rules and windows', () => {
  const next = rng(20261206);
  for (let i = 0; i < 600; i++) {
    const r = randomRule(next);
    const from = keyOf(msOf('2026-01-01') + Math.floor(next() * 600) * DAY);
    const to = keyOf(msOf(from) + Math.floor(next() * 500) * DAY);
    assert.deepEqual(ruleDates(r, from, to), naiveDates(r, from, to), `case ${i}: ${JSON.stringify(r)} from ${from} to ${to}`);
    for (const d of ruleDates(r, from, to).slice(0, 3)) assert.equal(isOnRule(r, d), true, `${d} is on the rule`);
    if (r.endDate !== null) assert.equal(isOnRule(r, keyOf(msOf(r.endDate) + DAY)), false, 'the day after the end date is never on the rule');
  }
});

test('property: planRule books exactly the naive dates whose start is after now and at or before the far edge, in two zones', () => {
  const next = rng(77);
  for (const tz of [AMS, NYC]) {
    for (let i = 0; i < 150; i++) {
      const r = randomRule(next);
      const nowMs = Date.parse('2026-01-01T00:00:00Z') + Math.floor(next() * 600) * DAY + Math.floor(next() * DAY);
      const now = new Date(nowMs).toISOString();
      const upTo = new Date(nowMs + (1 + Math.floor(next() * 400)) * DAY + Math.floor(next() * DAY)).toISOString();
      const expected: string[] = [];
      const expectedInvalid: string[] = [];
      // The naive model asks every date of a generous range, the resolution of the time goes through the same shared helper
      // the application uses, and the filter on start is written out here.
      for (const d of naiveDates(r, keyOf(msOf(now.slice(0, 10)) - 2 * DAY), keyOf(msOf(upTo.slice(0, 10)) + 2 * DAY))) {
        const start = localInputToUtc(d, r.startTime, tz) as string;
        if (!(start > now && start <= upTo)) continue;
        const endDate = r.endTime < r.startTime ? keyOf(msOf(d) + DAY) : d;
        const end = localInputToUtc(endDate, r.endTime, tz) as string;
        if (end > start) expected.push(d);
        else expectedInvalid.push(d);
      }
      const plan = planRule(r, now, upTo, tz);
      assert.deepEqual(plan.occurrences.map((o) => o.date), expected, `case ${i} in ${tz}: ${JSON.stringify(r)} now ${now} up to ${upTo}`);
      assert.deepEqual(plan.invalid, expectedInvalid, `case ${i} in ${tz}: the dates that cannot be booked`);
      for (const o of plan.occurrences) assert.ok(o.start > now && o.start <= upTo && o.start < o.end, 'every occurrence starts inside the range and ends after it starts');
    }
  }
});

test('property: planRule with `known` dates is the plain plan without those dates, in both lists and in order, in two zones', () => {
  const next = rng(4242);
  for (const tz of [AMS, NYC]) {
    for (let i = 0; i < 120; i++) {
      const r = randomRule(next);
      const nowMs = Date.parse('2026-01-01T00:00:00Z') + Math.floor(next() * 600) * DAY + Math.floor(next() * DAY);
      const now = new Date(nowMs).toISOString();
      const upTo = new Date(nowMs + (1 + Math.floor(next() * 400)) * DAY + Math.floor(next() * DAY)).toISOString();
      const plain = planRule(r, now, upTo, tz);
      // About a third of the dates it would book or list are known, and a few dates it never asks for are known too.
      const known = new Set<string>();
      for (const d of [...plain.occurrences.map((o) => o.date), ...plain.invalid]) if (next() < 0.35) known.add(d);
      known.add('1999-01-01');
      const filtered = planRule(r, now, upTo, tz, known);
      assert.deepEqual(filtered.occurrences, plain.occurrences.filter((o) => !known.has(o.date)), `case ${i} in ${tz}: ${JSON.stringify(r)}`);
      assert.deepEqual(filtered.invalid, plain.invalid.filter((d) => !known.has(d)), `case ${i} in ${tz}: the dates that cannot be booked`);
    }
  }
  // Everything known: nothing to book and nothing to list.
  const all = planRule(rule({ weekdays: weekdayMask([0, 1, 2, 3, 4, 5, 6]) }), '2026-06-15T10:00:00.000Z', '2026-07-15T10:00:00.000Z', AMS);
  const every = new Set([...all.occurrences.map((o) => o.date), ...all.invalid]);
  assert.ok(every.size > 20);
  assert.deepEqual(planRule(rule({ weekdays: weekdayMask([0, 1, 2, 3, 4, 5, 6]) }), '2026-06-15T10:00:00.000Z', '2026-07-15T10:00:00.000Z', AMS, every), { occurrences: [], invalid: [] });
});

// ------------------------------------------------------------------------------- weeks and the anchor

test('every 2 weeks counts from the Monday-first week of the anchor date, whatever weekday the anchor is', () => {
  // 17 June 2026 is a Wednesday; its week starts on Monday 15 June. Mondays: 15 June (week 0), 22 June (1), 29 June (2).
  const r = rule({ weekdays: weekdayMask([0]), intervalWeeks: 2, firstDate: '2026-06-17' });
  assert.deepEqual(ruleDates(r, '2026-06-01', '2026-08-31'), ['2026-06-29', '2026-07-13', '2026-07-27', '2026-08-10', '2026-08-24'], 'the first Monday in an "on" week after the first date');
  // The first date itself counts when its weekday is chosen and its week is on.
  const wed = rule({ weekdays: weekdayMask([2]), intervalWeeks: 2, firstDate: '2026-06-17' });
  assert.deepEqual(ruleDates(wed, '2026-06-01', '2026-07-31'), ['2026-06-17', '2026-07-01', '2026-07-15', '2026-07-29']);
});

test('every 3 and every 4 weeks, a Sunday anchor belongs to the week that started on the Monday before it', () => {
  const sunday = rule({ weekdays: weekdayMask([6]), intervalWeeks: 3, firstDate: '2026-06-21' });
  assert.deepEqual(ruleDates(sunday, '2026-06-01', '2026-09-30'), ['2026-06-21', '2026-07-12', '2026-08-02', '2026-08-23', '2026-09-13']);
  // A Monday that follows the Sunday anchor is in the next week (week 1), so with interval 4 it is off until week 4.
  const monday = rule({ weekdays: weekdayMask([0]), intervalWeeks: 4, firstDate: '2026-06-21', anchorDate: '2026-06-21' });
  assert.deepEqual(ruleDates(monday, '2026-06-01', '2026-09-30'), ['2026-07-13', '2026-08-10', '2026-09-07']);
  // Weekly with several weekdays: Monday and Friday.
  const two = rule({ weekdays: weekdayMask([0, 4]), firstDate: '2026-06-17' });
  assert.deepEqual(ruleDates(two, '2026-06-15', '2026-06-30'), ['2026-06-19', '2026-06-22', '2026-06-26', '2026-06-29']);
});

test('a rule that was cut at a later date keeps counting weeks from its older anchor', () => {
  // Every 2 weeks from the week of 1 June; the rule now starts on 22 June, so 22 June is week 3 (off) and 29 June week 4 (on).
  const r = rule({ weekdays: weekdayMask([0]), intervalWeeks: 2, firstDate: '2026-06-22', anchorDate: '2026-06-01' });
  assert.deepEqual(ruleDates(r, '2026-06-01', '2026-07-31'), ['2026-06-29', '2026-07-13', '2026-07-27']);
});

test('the first and the last date are inclusive, nothing before the first date or after the end date is on the rule', () => {
  const r = rule({ weekdays: weekdayMask([0]), firstDate: '2026-06-15', endDate: '2026-06-29' });
  assert.deepEqual(ruleDates(r, '2026-01-01', '2026-12-31'), ['2026-06-15', '2026-06-22', '2026-06-29']);
  assert.equal(isOnRule(r, '2026-06-08'), false);
  assert.equal(isOnRule(r, '2026-07-06'), false);
  assert.deepEqual(ruleDates(r, '2026-06-22', '2026-06-22'), ['2026-06-22'], 'a one-day range');
  assert.deepEqual(ruleDates(r, '2026-06-23', '2026-06-28'), [], 'a range with no Monday');
});

test('weekday masks round-trip and Monday is bit 0', () => {
  assert.equal(weekdayMask([0]), 1);
  assert.equal(weekdayMask([6]), 64);
  assert.equal(weekdayMask([0, 2, 6]), 69);
  assert.equal(weekdayMask([0, 1, 2, 3, 4, 5, 6]), 127);
  assert.deepEqual(weekdaysOf(69), [0, 2, 6]);
  for (let mask = 1; mask <= 127; mask++) assert.equal(weekdayMask(weekdaysOf(mask)), mask);
});

// ----------------------------------------------------------------------------------------- the wall clock

test('10:00 stays 10:00 on the wall clock across both clock changes (Europe/Amsterdam)', () => {
  const r = rule({ startTime: '10:00', endTime: '12:00' });
  const at = (d: string): { start: string; end: string } => resolveOccurrence(r, d, AMS) as { start: string; end: string };
  // Before the spring change CET is UTC+1, after it CEST is UTC+2.
  assert.equal(at('2026-03-28').start, '2026-03-28T09:00:00.000Z');
  assert.equal(at('2026-03-29').start, '2026-03-29T08:00:00.000Z', 'the day of the change: 10:00 CEST');
  assert.equal(at('2026-03-30').start, '2026-03-30T08:00:00.000Z');
  assert.equal(at('2026-10-24').start, '2026-10-24T08:00:00.000Z');
  assert.equal(at('2026-10-25').start, '2026-10-25T09:00:00.000Z', 'the day of the autumn change: 10:00 CET');
  assert.equal(at('2026-10-26').start, '2026-10-26T09:00:00.000Z');
  assert.equal(at('2026-10-25').end, '2026-10-25T11:00:00.000Z');
});

test('an end time before the start time ends on the next day, also across a clock change, and the real span may be 23 or 25 hours', () => {
  const night = rule({ startTime: '23:00', endTime: '01:00' });
  const a = resolveOccurrence(night, '2026-03-28', AMS) as { start: string; end: string };
  assert.deepEqual(a, { date: '2026-03-28', start: '2026-03-28T22:00:00.000Z', end: '2026-03-29T00:00:00.000Z' }, '23:00 CET to 01:00 CET');
  const b = resolveOccurrence(night, '2026-10-24', AMS) as { start: string; end: string };
  assert.deepEqual(b, { date: '2026-10-24', start: '2026-10-24T21:00:00.000Z', end: '2026-10-24T23:00:00.000Z' }, '23:00 CEST to 01:00 CEST');
  // Almost a whole day on the wall clock: 23 hours 30 minutes, which is 22.5 hours on the spring day and 24.5 on the autumn day.
  const long = rule({ startTime: '23:30', endTime: '23:00' });
  const spring = resolveOccurrence(long, '2026-03-28', AMS) as { start: string; end: string };
  assert.equal((Date.parse(spring.end) - Date.parse(spring.start)) / 3_600_000, 22.5);
  const autumn = resolveOccurrence(long, '2026-10-24', AMS) as { start: string; end: string };
  assert.equal((Date.parse(autumn.end) - Date.parse(autumn.start)) / 3_600_000, 24.5);
});

test('a start inside the spring gap resolves forward, and an occurrence whose end is not after its start is invalid_time', () => {
  // 29 March 2026: 02:00 jumps to 03:00 in Amsterdam, so 02:30 does not exist and resolves forward with the old offset to 03:30 CEST.
  const alone = rule({ startTime: '02:30', endTime: '04:30' });
  assert.deepEqual(resolveOccurrence(alone, '2026-03-29', AMS), { date: '2026-03-29', start: '2026-03-29T01:30:00.000Z', end: '2026-03-29T02:30:00.000Z' }, 'a one hour reservation on the 23 hour day');
  const impossible = rule({ startTime: '02:30', endTime: '03:15' });
  assert.equal(resolveOccurrence(impossible, '2026-03-29', AMS), 'invalid_time', '03:30 CEST is after 03:15 CEST: no reservation');
  assert.ok(resolveOccurrence(impossible, '2026-03-28', AMS) !== 'invalid_time', 'the day before is fine');
  assert.ok(resolveOccurrence(impossible, '2026-03-30', AMS) !== 'invalid_time', 'and the day after');
});

test('a time that happens twice in autumn resolves to the earlier instant, for the start and for the end', () => {
  // 25 October 2026: 03:00 CEST falls back to 02:00 CET, so 02:30 happens twice (00:30Z and 01:30Z).
  const r = rule({ startTime: '02:30', endTime: '03:30' });
  assert.deepEqual(resolveOccurrence(r, '2026-10-25', AMS), { date: '2026-10-25', start: '2026-10-25T00:30:00.000Z', end: '2026-10-25T02:30:00.000Z' }, 'starts at the first 02:30, ends at 03:30 CET');
  const both = rule({ startTime: '02:10', endTime: '02:50' });
  assert.deepEqual(resolveOccurrence(both, '2026-10-25', AMS), { date: '2026-10-25', start: '2026-10-25T00:10:00.000Z', end: '2026-10-25T00:50:00.000Z' }, 'both ends take the earlier of the two hours');
});

test('America/New_York has its own change days, and the same rule resolves there too', () => {
  const r = rule({ startTime: '10:00', endTime: '12:00' });
  assert.equal((resolveOccurrence(r, '2026-03-07', NYC) as { start: string }).start, '2026-03-07T15:00:00.000Z', 'EST is UTC-5');
  assert.equal((resolveOccurrence(r, '2026-03-09', NYC) as { start: string }).start, '2026-03-09T14:00:00.000Z', 'EDT is UTC-4 after 8 March');
  assert.equal(resolveOccurrence(rule({ startTime: '02:30', endTime: '03:15' }), '2026-03-08', NYC), 'invalid_time', '02:30 does not exist on 8 March: it resolves to 03:30 EDT, after the 03:15 end');
  assert.deepEqual(resolveOccurrence(rule({ startTime: '02:30', endTime: '02:45' }), '2026-03-08', NYC), { date: '2026-03-08', start: '2026-03-08T07:30:00.000Z', end: '2026-03-08T07:45:00.000Z' }, 'both inside the gap: both move forward by the same hour');
});

test('equal start and end time have no span (they are refused), every other pair is under 24 hours on the wall clock', () => {
  assert.equal(wallSpanMinutes('10:00', '10:00'), null);
  assert.equal(wallSpanMinutes('00:00', '00:00'), null);
  assert.equal(wallSpanMinutes('10:00', '12:00'), 120);
  assert.equal(wallSpanMinutes('23:00', '01:00'), 120);
  assert.equal(wallSpanMinutes('23:30', '23:00'), 23 * 60 + 30);
  assert.equal(wallSpanMinutes('10:00', '09:59'), 24 * 60 - 1, 'the longest one: a minute short of a day');
  for (let m = 1; m < 1440; m += 37) {
    const end = `${pad2(Math.floor(m / 60) % 24)}:${pad2(m % 60)}`;
    const span = wallSpanMinutes('00:00', end);
    assert.ok(span !== null && span > 0 && span < SERIES_LIMITS.maxSpanHours * 60, end);
  }
});

// ----------------------------------------------------------------------------------- what is booked now

test('planRule books only a start that is after now and at or before the far edge: both edges are decided here', () => {
  const r = rule({ weekdays: weekdayMask([0]), startTime: '12:00', endTime: '14:00', firstDate: '2026-06-01' }); // Mondays 12:00 local = 10:00Z
  // The Monday of 15 June starts at exactly now: it has started, so it is history and is not booked.
  const exactly = planRule(r, '2026-06-15T10:00:00.000Z', '2026-06-30T00:00:00.000Z', AMS);
  assert.deepEqual(exactly.occurrences.map((o) => o.date), ['2026-06-22', '2026-06-29']);
  // One millisecond earlier, the 15th is still to come.
  assert.deepEqual(planRule(r, '2026-06-15T09:59:59.999Z', '2026-06-30T00:00:00.000Z', AMS).occurrences.map((o) => o.date), ['2026-06-15', '2026-06-22', '2026-06-29']);
  // The far edge is inclusive: a start exactly at it counts, one millisecond later does not.
  assert.deepEqual(planRule(r, '2026-06-15T10:00:00.000Z', '2026-06-29T10:00:00.000Z', AMS).occurrences.map((o) => o.date), ['2026-06-22', '2026-06-29']);
  assert.deepEqual(planRule(r, '2026-06-15T10:00:00.000Z', '2026-06-29T09:59:59.999Z', AMS).occurrences.map((o) => o.date), ['2026-06-22']);
});

test('planRule never walks into the past, however old the first date is', () => {
  const r = rule({ weekdays: weekdayMask([0, 1, 2, 3, 4, 5, 6]), firstDate: '2020-01-01', anchorDate: '2020-01-01' });
  const plan = planRule(r, '2026-06-15T10:00:00.000Z', '2026-06-17T10:00:00.000Z', AMS);
  // 10:00 local is 08:00Z in June: the 15th started two hours before now, so the first date to book is the 16th.
  assert.deepEqual(plan.occurrences.map((o) => o.date), ['2026-06-16', '2026-06-17']);
  assert.ok(plan.occurrences.every((o) => o.start > '2026-06-15T10:00:00.000Z'), 'only what is still to come');
});

test('planRule lists the dates that cannot be booked at all, and a rule that is over books nothing', () => {
  const impossible = rule({ weekdays: weekdayMask([6]), startTime: '02:30', endTime: '03:15', firstDate: '2026-03-01' });
  const plan = planRule(impossible, '2026-03-01T00:00:00.000Z', '2026-04-30T00:00:00.000Z', AMS);
  assert.deepEqual(plan.invalid, ['2026-03-29'], 'the only Sunday that is a clock-change day');
  assert.ok(!plan.occurrences.some((o) => o.date === '2026-03-29'));
  assert.ok(plan.occurrences.length > 0, 'the other Sundays are fine');
  const over = rule({ firstDate: '2026-01-05', endDate: '2026-01-26' });
  assert.deepEqual(planRule(over, '2026-06-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z', AMS), { occurrences: [], invalid: [] });
});

// ------------------------------------------------------------------------------------------- clashes

const iv = (date: string, start: string, end: string): Interval => ({ date, start, end });

test('two lists clash when an interval of one overlaps one of the other; touching ends do not clash', () => {
  const a = [iv('1', '2026-06-01T10:00:00.000Z', '2026-06-01T12:00:00.000Z'), iv('2', '2026-06-08T10:00:00.000Z', '2026-06-08T12:00:00.000Z')];
  const touching = [iv('x', '2026-06-01T12:00:00.000Z', '2026-06-01T14:00:00.000Z'), iv('y', '2026-06-08T08:00:00.000Z', '2026-06-08T10:00:00.000Z')];
  assert.equal(firstClash(a, touching), undefined, 'one starts where the other ends');
  const overlapping = [...touching, iv('z', '2026-06-08T11:59:59.999Z', '2026-06-08T13:00:00.000Z')];
  assert.deepEqual(firstClash(a, overlapping), { a: a[1], b: overlapping[2] });
  assert.equal(firstClash([], a), undefined);
  assert.equal(firstClash(a, []), undefined);
  // The earliest clash is the one reported, whatever the order of the lists.
  const both = [iv('late', '2026-07-01T10:00:00.000Z', '2026-07-01T11:00:00.000Z'), iv('early', '2026-06-01T11:00:00.000Z', '2026-06-01T11:30:00.000Z')];
  assert.equal(firstClash(a, both)?.b.date, 'early');
  // One long interval swallowing several short ones.
  const long = [iv('L', '2026-06-01T00:00:00.000Z', '2026-06-30T00:00:00.000Z')];
  assert.equal(firstClash(long, a)?.b.date, '1');
});

test('firstClash agrees with a brute-force check on 300 seeded pairs of random lists', () => {
  const next = rng(5150);
  const make = (n: number): Interval[] =>
    Array.from({ length: n }, (_, i) => {
      const s = Math.floor(next() * 200) * 3_600_000;
      return iv(String(i), new Date(Date.UTC(2026, 5, 1) + s).toISOString(), new Date(Date.UTC(2026, 5, 1) + s + (1 + Math.floor(next() * 30)) * 3_600_000).toISOString());
    });
  for (let i = 0; i < 300; i++) {
    const a = make(Math.floor(next() * 8));
    const b = make(Math.floor(next() * 8));
    const brute = a.some((x) => b.some((y) => x.start < y.end && y.start < x.end));
    assert.equal(firstClash(a, b) !== undefined, brute, `case ${i}`);
  }
});

test('a list overlaps itself only when two of its intervals overlap', () => {
  const ok = [iv('1', '2026-06-01T10:00:00.000Z', '2026-06-01T12:00:00.000Z'), iv('2', '2026-06-01T12:00:00.000Z', '2026-06-01T13:00:00.000Z')];
  assert.equal(firstSelfOverlap(ok), undefined);
  assert.deepEqual(firstSelfOverlap([...ok, iv('3', '2026-06-01T12:30:00.000Z', '2026-06-01T14:00:00.000Z')])?.b.date, '3');
  assert.equal(firstSelfOverlap([]), undefined);
});

test('a rule never overlaps itself, even with every weekday, every week and a reservation of almost 24 hours, across both clock changes', () => {
  for (const tz of [AMS, NYC]) {
    const r = rule({ weekdays: 127, startTime: '23:30', endTime: '23:00', firstDate: '2026-01-01' });
    assert.equal(firstSelfOverlap(ruleIntervals(r, '2026-01-01', '2026-12-31', tz)), undefined, tz);
    const gap = rule({ weekdays: 127, startTime: '02:30', endTime: '02:15', firstDate: '2026-01-01' });
    assert.equal(firstSelfOverlap(ruleIntervals(gap, '2026-01-01', '2026-12-31', tz)), undefined, `${tz}: start and end both in a gap or a repeated hour`);
  }
});

test('two rules that take the car at the same time clash within the horizon, and two that alternate weeks do not', () => {
  const every = rule({ weekdays: weekdayMask([6]), startTime: '10:00', endTime: '12:00', firstDate: '2026-06-21' });
  const sameTime = rule({ weekdays: weekdayMask([6]), startTime: '11:00', endTime: '13:00', firstDate: '2026-06-21', intervalWeeks: 3 });
  const horizon = clashHorizon('2026-06-15T10:00:00.000Z', AMS);
  assert.deepEqual(horizon, { from: '2026-06-15', to: '2027-06-15' }, 'twelve calendar months on');
  const a = ruleIntervals(every, horizon.from, horizon.to, AMS);
  const b = ruleIntervals(sameTime, horizon.from, horizon.to, AMS);
  assert.equal(firstClash(a, b)?.a.date, '2026-06-21', 'the first Sunday they share');
  const even = rule({ weekdays: weekdayMask([6]), intervalWeeks: 2, firstDate: '2026-06-21', anchorDate: '2026-06-21' });
  const odd = rule({ weekdays: weekdayMask([6]), intervalWeeks: 2, firstDate: '2026-06-28', anchorDate: '2026-06-28' });
  assert.equal(firstClash(ruleIntervals(even, horizon.from, horizon.to, AMS), ruleIntervals(odd, horizon.from, horizon.to, AMS)), undefined, 'every other Sunday each');
  // Skips are not looked at: the rule decides, so a cancelled date still counts as taken by the rule.
  assert.ok(ruleIntervals(every, horizon.from, horizon.to, AMS).length >= 52);
});

test('the limits are written once, and they say what the documentation says', () => {
  assert.deepEqual({ ...SERIES_LIMITS }, { maxActivePerPerson: 3, minIntervalWeeks: 1, maxIntervalWeeks: 4, maxSpanHours: 24, clashHorizonMonths: 12 });
});
