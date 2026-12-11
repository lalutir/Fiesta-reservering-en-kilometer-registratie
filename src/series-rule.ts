// The maths of a standing (repeating) weekly reservation, and nothing else: no database, no clock, no routes.
// series.ts holds the SQL and the routes and calls these pure functions, so every rule below can be tested on its
// own against a naive day-by-day model (test/series-rule.test.ts).
//
// A rule is: some weekdays, every 1 to 4 weeks, a start and an end time on the household's wall clock, a first
// date, an optional last date, and an anchor date that says which weeks count.
//
// A date `d` is ON the rule when ALL of these hold (the naive model in the test uses exactly this definition):
//   * d >= firstDate, and d <= endDate when there is one;
//   * the weekday of d is one of the chosen ones (bit 0 of the mask is Monday, like the Agenda's week);
//   * the number of whole weeks from the Monday of anchorDate's week to the Monday of d's week is a multiple of
//     intervalWeeks. So "every 2 weeks" counts from the Monday-first week that holds the anchor date; a first date
//     on a weekday that is not chosen simply starts at the next chosen weekday of an "on" week.
//
// Times are the wall clock of the household zone, read through shared/time.js like every other local time in the
// app: a time inside the spring-forward gap resolves FORWARD, a time that happens twice in autumn resolves to the
// EARLIER instant. An end time that is earlier than the start time means the next day. An end time equal to the
// start time is refused (it could mean nothing or a whole day), so the span on the wall clock is always more than
// zero and less than 24 hours; on a clock-change day the real duration is 23 or 25 hours. The one thing the wall clock
// can still do is produce an end that is not after its start (a start of 02:30 and an end of 03:15 on the day the
// clock jumps from 02:00 to 03:00: the start resolves to 03:30): that date cannot be booked and is called
// 'invalid_time' (series.ts records it as a skip and never inserts it).
import { addCalendarMonths, addDateKeyDays, daysBetween, localDateKey, localInputToUtc, mondayOf, weekdayIndex } from '../shared/time.js';

/**
 * Every guard rail of the standing reservations in ONE place. public/seriesform.js has the interval list as its own
 * constant (the browser cannot import this file) and test/series-view.test.ts compares the two.
 */
export const SERIES_LIMITS = {
  /** How many series a person may have that are not stopped and not over. */
  maxActivePerPerson: 3,
  /** "Every N weeks": N from this to that, both inclusive. */
  minIntervalWeeks: 1,
  maxIntervalWeeks: 4,
  /** A reservation of a series lasts less than this on the wall clock (equal start and end times are refused). */
  maxSpanHours: 24,
  /** A new or changed rule must not overlap another active series' rule within this many months from today. */
  clashHorizonMonths: 12,
} as const;

/**
 * The guard rails of a claim on a slot held by a standing reservation (claims.ts), next to the ones of the series they ask
 * about. public/strings.js names the number in a sentence and test/claims-docs.test.ts ties that sentence to this constant.
 */
export const CLAIM_LIMITS = {
  /** How many claims a person may have open (waiting for an answer, not started) at the same time. */
  maxOpenPerRequester: 5,
} as const;

export interface SeriesRule {
  /** Bit 0 = Monday ... bit 6 = Sunday; 1 to 127. */
  weekdays: number;
  intervalWeeks: number;
  /** 'HH:MM' on the household's wall clock. */
  startTime: string;
  endTime: string;
  /** The first date a reservation may be made on. */
  firstDate: string;
  /** Interval weeks are counted from the Monday-first week that holds this date. */
  anchorDate: string;
  /** The last date a reservation may be made on; null = until further notice. */
  endDate: string | null;
}

/** The columns of a series row that make up its rule (SeriesRow has them under these names). */
export interface RuleColumns {
  weekdays: number;
  interval_weeks: number;
  start_time: string;
  end_time: string;
  first_date: string;
  anchor_date: string;
  end_date: string | null;
}

/** What the API and the screens show of a rule: the weekdays as a list (0 = Monday) and no anchor, which is a detail of the counting. */
export interface RuleDto {
  weekdays: number[];
  intervalWeeks: number;
  startTime: string;
  endTime: string;
  firstDate: string;
  endDate: string | null;
  note: string;
}

/** A series row's columns as a rule. */
export function ruleOf(row: RuleColumns): SeriesRule {
  return {
    weekdays: row.weekdays,
    intervalWeeks: row.interval_weeks,
    startTime: row.start_time,
    endTime: row.end_time,
    firstDate: row.first_date,
    anchorDate: row.anchor_date,
    endDate: row.end_date,
  };
}

/** A series row's columns as the rule the API shows. */
export function ruleDtoOf(row: Omit<RuleColumns, 'anchor_date'> & { note: string }): RuleDto {
  return {
    weekdays: weekdaysOf(row.weekdays),
    intervalWeeks: row.interval_weeks,
    startTime: row.start_time,
    endTime: row.end_time,
    firstDate: row.first_date,
    endDate: row.end_date,
    note: row.note,
  };
}

/** One reservation of a series, before it is written: the rule date that names it and its real times. */
export interface Occurrence {
  date: string;
  start: string;
  end: string;
}

/** A moment of the car being taken, with the date of the rule that made it: an occurrence, seen as a stretch of time (the clash checks). */
export type Interval = Occurrence;

// ---------------------------------------------------------------------------------------------- weekdays

/** [0, 2, 6] (Monday, Wednesday, Sunday) to the bit mask 1 + 4 + 64 = 69. */
export function weekdayMask(days: readonly number[]): number {
  let mask = 0;
  for (const d of days) mask |= 1 << d;
  return mask;
}

/** The weekdays in a bit mask, Monday (0) first. */
export function weekdaysOf(mask: number): number[] {
  const out: number[] = [];
  for (let d = 0; d < 7; d++) if (mask & (1 << d)) out.push(d);
  return out;
}

// ------------------------------------------------------------------------------------------- the rule itself

/** The wall-clock span of a rule's reservation in minutes (1 to 1439), or null when the two times are equal (refused). */
export function wallSpanMinutes(startTime: string, endTime: string): number | null {
  const minutes = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const span = (minutes(endTime) - minutes(startTime) + 1440) % 1440;
  return span === 0 ? null : span;
}

/** Whether a calendar date is on the rule (see the top of this file for the definition). */
export function isOnRule(rule: SeriesRule, date: string): boolean {
  if (date < rule.firstDate) return false;
  if (rule.endDate !== null && date > rule.endDate) return false;
  if (!(rule.weekdays & (1 << weekdayIndex(date)))) return false;
  const weeks = daysBetween(mondayOf(rule.anchorDate), mondayOf(date)) / 7;
  // The anchor never lies after the first date, so `weeks` is not negative; the modulo is still written to hold if it were.
  return ((weeks % rule.intervalWeeks) + rule.intervalWeeks) % rule.intervalWeeks === 0;
}

/** Every date from `from` to `to` (inclusive) that is on the rule, in order. */
export function ruleDates(rule: SeriesRule, from: string, to: string): string[] {
  const first = from > rule.firstDate ? from : rule.firstDate;
  const last = rule.endDate !== null && rule.endDate < to ? rule.endDate : to;
  const out: string[] = [];
  for (let d = first; d <= last; d = addDateKeyDays(d, 1)) if (isOnRule(rule, d)) out.push(d);
  return out;
}

/**
 * The real times of the rule's reservation on one date, or 'invalid_time' when the wall clock makes the end not
 * come after the start (the spring gap). An unusable time of day cannot happen here: the rule was validated.
 */
export function resolveOccurrence(rule: Pick<SeriesRule, 'startTime' | 'endTime'>, date: string, tz: string, resolvedStart?: string): Occurrence | 'invalid_time' {
  // A caller that has already looked the start up (planRule) hands it in: each lookup asks the zone database four times.
  const start = resolvedStart ?? localInputToUtc(date, rule.startTime, tz);
  const endDate = rule.endTime < rule.startTime ? addDateKeyDays(date, 1) : date;
  const end = localInputToUtc(endDate, rule.endTime, tz);
  if (start === null || end === null || end <= start) return 'invalid_time';
  return { date, start, end };
}

export interface Plan {
  /** The reservations that can be booked: start after `nowIso` and at or before `upToIso`. */
  occurrences: Occurrence[];
  /** Dates on the rule inside that same range whose wall-clock times do not make a reservation (end not after start). */
  invalid: string[];
}

/**
 * What the rule asks to be booked between now and the far edge of the window. Only dates whose start lies after `nowIso`
 * and at or before `upToIso` (the edge is inclusive, like assertInsideWindow): the past is never expanded, because the
 * purge would otherwise be undone and a date that already started is history.
 *
 * `known` are rule dates the caller has no use for (the top-up passes the dates that already have a reservation or a skip
 * record). They are left out of both lists before their times are looked up, which is where the cost is: a top-up finds
 * nearly every date of the window already there, so it resolves the one or two new ones instead of all of them. Leaving
 * a date out here is the same as the caller ignoring it afterwards (test/series-rule.test.ts compares the two).
 */
export function planRule(rule: SeriesRule, nowIso: string, upToIso: string, tz: string, known?: ReadonlySet<string>): Plan {
  const occurrences: Occurrence[] = [];
  const invalid: string[] = [];
  // One day of margin on each side: the local date of an instant can differ from the date of the rule that makes it
  // (a start resolved forward from a gap, an end on the next day), and the instants are checked below.
  const from = addDateKeyDays(localDateKey(nowIso, tz), -1);
  const to = addDateKeyDays(localDateKey(upToIso, tz), 1);
  for (const date of ruleDates(rule, from, to)) {
    if (known?.has(date)) continue;
    const start = localInputToUtc(date, rule.startTime, tz);
    if (start === null || start <= nowIso || start > upToIso) continue;
    const resolved = resolveOccurrence(rule, date, tz, start);
    if (resolved === 'invalid_time') invalid.push(date);
    else occurrences.push(resolved);
  }
  return { occurrences, invalid };
}

// ------------------------------------------------------------------------------------------------- clashes

/**
 * The rule's reservations from `fromDate` through `toDate` (inclusive), as intervals of the car being taken. Dates whose
 * times are invalid are left out. Used to compare two rules over the clash horizon (skips are not looked at).
 */
export function ruleIntervals(rule: SeriesRule, fromDate: string, toDate: string, tz: string): Interval[] {
  const out: Interval[] = [];
  for (const date of ruleDates(rule, fromDate, toDate)) {
    const o = resolveOccurrence(rule, date, tz);
    if (o !== 'invalid_time') out.push(o);
  }
  return out;
}

/** The first date of the clash horizon (today) and its last (twelve calendar months on), in the household zone. */
export function clashHorizon(nowIso: string, tz: string): { from: string; to: string } {
  return { from: localDateKey(nowIso, tz), to: localDateKey(addCalendarMonths(nowIso, SERIES_LIMITS.clashHorizonMonths, tz), tz) };
}

const byStart = (a: Interval, b: Interval): number => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0);

/**
 * The first pair, one interval from each list, that overlaps (touching ends do not, like the reservation rule).
 * "First" is by the earlier start of the pair.
 */
export function firstClash(a: readonly Interval[], b: readonly Interval[]): { a: Interval; b: Interval } | undefined {
  const left = [...a].sort(byStart);
  const right = [...b].sort(byStart);
  let j = 0;
  for (const x of left) {
    // Everything in `right` that ended before x started can never clash with x or with anything later in `left`.
    while (j < right.length && (right[j] as Interval).end <= x.start) j++;
    for (let k = j; k < right.length && (right[k] as Interval).start < x.end; k++) {
      const y = right[k] as Interval;
      if (y.end > x.start) return { a: x, b: y };
    }
  }
  return undefined;
}

/** The first two intervals of one list that overlap each other (a rule that overlaps itself), or undefined. */
export function firstSelfOverlap(list: readonly Interval[]): { a: Interval; b: Interval } | undefined {
  const sorted = [...list].sort(byStart);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as Interval;
    const cur = sorted[i] as Interval;
    if (cur.start < prev.end) return { a: prev, b: cur };
  }
  return undefined;
}
