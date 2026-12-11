// Standing (repeating) weekly reservations: the SQL and the routes. The maths (which dates a rule means, what the wall
// clock makes of them, when two rules clash) is in series-rule.ts and is pure; this file reads and writes.
//
// What a series is. One row of `reservation_series` holds the CURRENT rule. The reservations it makes are ordinary
// confirmed rows of `reservations` that carry (series_id, series_date): the rule date names the occurrence for good, so
// it keeps its place when somebody moves it to another day, and a date that was cancelled or could not be booked is a row
// of `reservation_series_skips` that the top-up never books again. Everything else in the app (overlap rule, kilometre
// registration, reminders, tickets, fuel, statistics, the calendar feed) sees plain reservations and needs no special case.
//
// The top-up. extendSeries() books the dates of every active series between now and the far edge of the 6-month
// window. It only looks forward (start after now), never past the edge (inclusive, like assertInsideWindow), never books
// a date that has a reservation or a skip record, and books nothing for a deactivated holder. It is idempotent and runs
// inside one BEGIN IMMEDIATE transaction per series: a second run, or a second connection, finds the rows and does nothing.
// It runs when a series is made, when the app starts and every 30 minutes (maintenance.ts).
//
// Previews. Making, changing and stopping a series can be asked "what would happen?" with `preview: true`. That is not
// a second implementation: the real write path runs inside the outermost transaction, which is rolled back at the end
// (a private sentinel is thrown), so the numbers cannot differ from the real run, and nothing is written, logged or
// pushed. A refusal (validation 422, the 409s) is answered 200 with `ok: false` and the reason, so the browser's
// "no response >= 400" guard stays quiet and the form shows the sentence while the person is still typing.
import { many, one, run, tx, type Db, type SeriesRow } from './db.ts';
import { HttpError, idParam, me, ok, type Ctx, type Principal, type Reply, type Router } from './http.ts';
import { SYSTEM_ACTOR, type Notifier } from './notify.ts';
import { announceSettled, settleClaims } from './claims.ts';
import { findOverlap } from './reservations.ts';
import {
  SERIES_LIMITS,
  clashHorizon,
  firstClash,
  firstSelfOverlap,
  planRule,
  ruleDtoOf,
  ruleIntervals,
  ruleOf,
  wallSpanMinutes,
  weekdayMask,
  type Plan,
  type RuleDto,
  type SeriesRule,
} from './series-rule.ts';
import { Fields, ValidationError, windowBounds } from './validate.ts';
import { addDateKeyDays, localDateKey, localInputToUtc } from '../shared/time.js';

/** What the top-up needs of the app: the same four things the maintenance context has. */
export type CoreCtx = Pick<Ctx, 'db' | 'clock' | 'config' | 'log'>;

// ------------------------------------------------------------------------------------------------ the answers

/** A date that was not booked, and why. `with` is who holds the time when it is a conflict. */
export interface SkippedDate {
  date: string;
  reason: 'conflict' | 'invalid_time';
  start?: string;
  end?: string;
  with?: string;
}

/** A reservation of the series that a change left alone, and why. */
export interface KeptDate {
  date: string;
  id: number;
  reason: 'edited' | 'conflict' | 'linked';
  with?: string;
}

/** What an operation did (or, in a preview, would do). The same shape for making, changing and stopping. */
export interface OpResult {
  /** New reservations. */
  booked: number;
  /** Existing reservations moved to the new times, in place. */
  updated: number;
  /** Reservations cancelled. */
  removed: number;
  /** Individually changed reservations kept as ordinary reservations (a stop). */
  detached: number;
  kept: KeptDate[];
  skipped: SkippedDate[];
  /** The first and last rule date that was booked, updated, removed or detached. */
  first: string | null;
  last: string | null;
  /** The local date of the last reservation the series has after the operation; null when it has none. */
  bookedThrough: string | null;
}

function emptyResult(): OpResult {
  return { booked: 0, updated: 0, removed: 0, detached: 0, kept: [], skipped: [], first: null, last: null, bookedThrough: null };
}

function touch(result: OpResult, date: string): void {
  if (result.first === null || date < result.first) result.first = date;
  if (result.last === null || date > result.last) result.last = date;
}

export interface SeriesDto {
  id: number;
  userId: number;
  userName: string;
  rule: RuleDto;
  /** Not stopped and not over: the rule still makes reservations. */
  active: boolean;
  createdAt: string;
  updatedAt: string;
  /** Reservations of the series that have not started. */
  upcoming: number;
  /** Of those, the ones that were changed by themselves. */
  edited: number;
  /** The next few, soonest first. */
  next: Array<{ id: number; date: string; start: string; end: string; edited: boolean }>;
  /** The local date of the last reservation booked so far; null when there are none. */
  bookedThrough: string | null;
  can: { edit: boolean; stop: boolean };
}

// ----------------------------------------------------------------------------------------------- data access

interface SeriesJoin extends SeriesRow {
  user_name: string;
  user_active: number;
}

const SERIES_SELECT = `SELECT s.*, u.display_name AS user_name, u.active AS user_active
  FROM reservation_series s JOIN users u ON u.id = s.user_id`;

function loadSeries(db: Db, id: number): SeriesJoin {
  const row = one<SeriesJoin>(db, `${SERIES_SELECT} WHERE s.id = ?`, id);
  if (!row) throw new HttpError(404, 'not_found', 'Series not found');
  return row;
}

/** One reservation of a series, with what a bulk change needs to decide about it. */
interface OccRow {
  id: number;
  series_date: string;
  start_utc: string;
  end_utc: string;
  note: string;
  series_edited: number;
  /** A drive (a draft included) is linked to it. */
  linked: number;
}

const OCC_SELECT = `SELECT r.id, r.series_date, r.start_utc, r.end_utc, r.note, r.series_edited,
         EXISTS (SELECT 1 FROM usage x WHERE x.reservation_id = r.id) AS linked
    FROM reservations r WHERE r.series_id = ?`;

const skipsOf = (db: Db, seriesId: number): Map<string, string> =>
  new Map(many<{ series_date: string; reason: string }>(db, 'SELECT series_date, reason FROM reservation_series_skips WHERE series_id = ?', seriesId).map((r) => [r.series_date, r.reason]));

/** The rule dates of a series that have a reservation right now. */
const bookedDates = (db: Db, seriesId: number): Set<string> =>
  new Set(many<{ series_date: string }>(db, 'SELECT series_date FROM reservations WHERE series_id = ?', seriesId).map((r) => r.series_date));

/** A date the app could not book (taken, or no such time on the clock): remembered for good, and never over a cancellation. */
function recordSkip(db: Db, seriesId: number, date: string, reason: 'conflict' | 'invalid_time', nowIso: string): void {
  run(
    db,
    `INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT (series_id, series_date) DO NOTHING`,
    seriesId,
    date,
    reason,
    nowIso,
  );
}

/** A series still makes reservations: no end date, or one that is today or later. The same rule as `isActive`, for SQL on `reservation_series s`; the one parameter is today. */
const ACTIVE_SQL = '(s.end_date IS NULL OR s.end_date >= ?)';
const isActive = (row: { end_date: string | null }, today: string): boolean => row.end_date === null || row.end_date >= today;

/** The local date of the last reservation the series has that has not started; null when it has none. */
function lastBookedDate(db: Db, seriesId: number, nowIso: string, tz: string): string | null {
  const last = one<{ last: string | null }>(db, 'SELECT MAX(start_utc) AS last FROM reservations WHERE series_id = ? AND start_utc > ?', seriesId, nowIso)?.last;
  return last ? localDateKey(last, tz) : null;
}

// --------------------------------------------------------------------------------------------------- booking

/**
 * Book what a plan asks for that is not there yet: a date with a reservation or a skip record is left alone; a date
 * whose time is taken becomes a 'conflict' skip (and is reported), a date whose wall clock makes no reservation an
 * 'invalid_time' skip. `ignoreIds` are reservations of the series that a bulk change has not moved yet.
 */
function bookPlan(db: Db, series: Pick<SeriesRow, 'id' | 'user_id' | 'note'>, plan: Plan, nowIso: string, result: OpResult, ignoreIds: readonly number[] = []): void {
  const skips = skipsOf(db, series.id);
  const have = bookedDates(db, series.id);
  for (const o of plan.occurrences) {
    if (skips.has(o.date) || have.has(o.date)) continue;
    const conflict = findOverlap(db, o.start, o.end, -1, ignoreIds);
    if (conflict) {
      recordSkip(db, series.id, o.date, 'conflict', nowIso);
      result.skipped.push({ date: o.date, reason: 'conflict', start: conflict.start, end: conflict.end, with: conflict.userName });
      continue;
    }
    const { changes } = run(
      db,
      `INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, note, series_id, series_date, series_edited, created_at, updated_at)
       VALUES (?, ?, 'confirmed', ?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT DO NOTHING`,
      series.user_id,
      series.user_id,
      o.start,
      o.end,
      series.note,
      series.id,
      o.date,
      nowIso,
      nowIso,
    );
    if (changes === 1) {
      result.booked++;
      touch(result, o.date);
    }
  }
  for (const date of plan.invalid) {
    if (skips.has(date) || have.has(date)) continue;
    recordSkip(db, series.id, date, 'invalid_time', nowIso);
    result.skipped.push({ date, reason: 'invalid_time' });
  }
}

/** The far edge of the window: a reservation of a series may start at or before it. */
const windowEnd = (ctx: CoreCtx, now: Date): string => windowBounds(now, ctx.config.tz, ctx.config.windowMonths).to;

/** A rule starts, or a change applies from, a day that is inside the window: what lies beyond its far edge is never booked by anything. */
function assertStartsInsideWindow(field: 'firstDate' | 'from', date: string, upTo: string, tz: string): void {
  if ((localInputToUtc(date, '00:00', tz) ?? '') > upTo) throw new ValidationError({ [field]: 'outside_window' }, 'outside_window');
}

/** Make sure the rule does not overlap itself and no other active series within the clash horizon (own other series included). */
function assertSound(db: Db, rule: SeriesRule, holderId: number, selfId: number | null, nowIso: string, tz: string): void {
  const { from, to } = clashHorizon(nowIso, tz);
  const mine = ruleIntervals(rule, from, to, tz);
  if (firstSelfOverlap(mine)) throw new ValidationError({ endTime: 'self_overlap' });
  const others = many<SeriesJoin>(db, `${SERIES_SELECT} WHERE ${ACTIVE_SQL} AND s.id != ? ORDER BY s.id`, from, selfId ?? -1);
  for (const other of others) {
    const clash = firstClash(mine, ruleIntervals(ruleOf(other), from, to, tz));
    if (clash) {
      throw new HttpError(409, 'series_clash', `This rule overlaps the standing reservation of ${other.user_name}`, {
        extra: { conflict: { seriesId: other.id, userName: other.user_name, date: clash.b.date, start: clash.b.start, end: clash.b.end, own: other.user_id === holderId } },
      });
    }
  }
}

// ------------------------------------------------------------------------------------------------ the top-up

export interface ExtendSummary {
  series: number;
  booked: number;
  conflicts: number;
  failed: number;
}

/** What one top-up of one series found: who it concerns and which dates were already taken. */
export interface ConflictNote {
  series: { id: number };
  holder: { id: number; name: string };
  dates: string[];
}

function extendOne(ctx: CoreCtx, seriesId: number, nowIso: string, upTo: string): { result: OpResult; holder: ConflictNote['holder'] } | null {
  const row = one<SeriesJoin>(ctx.db, `${SERIES_SELECT} WHERE s.id = ?`, seriesId);
  // A deactivated holder gets nothing booked (their series were stopped when they were deactivated; this is the second guard).
  if (!row || row.user_active !== 1) return null;
  const result = emptyResult();
  // Almost every date of the window is booked or skipped already when the top-up runs (it runs every half hour): bookPlan would
  // ignore those anyway, so they are left out before the wall clock is consulted for them. Same writes, a fraction of the work.
  const known = new Set([...bookedDates(ctx.db, row.id), ...skipsOf(ctx.db, row.id).keys()]);
  bookPlan(ctx.db, row, planRule(ruleOf(row), nowIso, upTo, ctx.config.tz, known), nowIso, result);
  return { result, holder: { id: row.user_id, name: row.user_name } };
}

/**
 * Book the dates of every active series up to the far edge of the window. One transaction and one try per series, so a
 * failure in one never stops the others (it is logged by name only and tried again at the next run).
 */
export function extendSeries(ctx: CoreCtx, onConflicts?: (note: ConflictNote) => void): ExtendSummary {
  const now = ctx.clock.now();
  const nowIso = now.toISOString();
  const today = localDateKey(now, ctx.config.tz);
  const upTo = windowEnd(ctx, now);
  const summary: ExtendSummary = { series: 0, booked: 0, conflicts: 0, failed: 0 };
  const ids = many<{ id: number }>(ctx.db, `SELECT s.id FROM reservation_series s JOIN users u ON u.id = s.user_id WHERE u.active = 1 AND ${ACTIVE_SQL} ORDER BY s.id`, today);
  for (const { id } of ids) {
    try {
      const done = tx(ctx.db, () => extendOne(ctx, id, nowIso, upTo));
      if (!done) continue;
      const { result, holder } = done;
      summary.series++;
      summary.booked += result.booked;
      const taken = result.skipped.filter((s) => s.reason === 'conflict').map((s) => s.date);
      summary.conflicts += taken.length;
      if (taken.length > 0 && onConflicts) {
        try {
          onConflicts({ series: { id }, holder, dates: taken });
        } catch {
          // telling the holder is a courtesy: it never undoes the booking
        }
      }
    } catch (err) {
      summary.failed++;
      ctx.log({ event: 'series.extend_failed', id, error: err instanceof Error ? err.name : 'error' });
    }
  }
  return summary;
}

/**
 * A holder was deactivated: their active series end yesterday and every reservation of theirs that has not started
 * is cancelled (also an individually changed one, unless a drive is linked to it). History stays. Nothing brings the
 * series back: reactivating the person does not, and the top-up skips inactive holders. Call it inside the same
 * transaction as the deactivation. Returns how many series ended and how many reservations were cancelled.
 */
export function stopSeriesOfHolder(db: Db, userId: number, nowIso: string, tz: string): { series: number; cancelled: number } {
  const today = localDateKey(nowIso, tz);
  const yesterday = addDateKeyDays(today, -1);
  const active = many<{ id: number }>(db, `SELECT s.id FROM reservation_series s WHERE s.user_id = ? AND ${ACTIVE_SQL}`, userId, today);
  let cancelled = 0;
  for (const { id } of active) {
    cancelled += run(
      db,
      `DELETE FROM reservations WHERE series_id = ? AND start_utc > ? AND NOT EXISTS (SELECT 1 FROM usage x WHERE x.reservation_id = reservations.id)`,
      id,
      nowIso,
    ).changes;
    // A date that was given to somebody who asked for it stays given (reason 'released'); everything else of those dates is moot.
    run(db, "DELETE FROM reservation_series_skips WHERE series_id = ? AND series_date >= ? AND reason != 'released'", id, today);
    run(db, 'UPDATE reservation_series SET end_date = ?, updated_at = ? WHERE id = ?', yesterday, nowIso, id);
  }
  return { series: active.length, cancelled };
}

// ---------------------------------------------------------------------------------------------- previews

/** Thrown inside the transaction of a preview to roll it back; carries the answer out. */
class PreviewRollback<T> extends Error {
  value: T;
  constructor(value: T) {
    super('preview');
    this.value = value;
  }
}

/**
 * Run `work` in one transaction. With `preview` the transaction is rolled back at the end, so whatever `work` wrote is
 * undone (the AUTOINCREMENT counters too) and the answer is returned all the same. Must be the outermost transaction.
 */
function inTx<T>(db: Db, preview: boolean, work: () => T): T {
  if (!preview) return tx(db, work);
  if (db.isTransaction) throw new Error('a preview must run in the outermost transaction');
  try {
    tx(db, () => {
      throw new PreviewRollback(work());
    });
  } catch (err) {
    if (err instanceof PreviewRollback) return err.value as T;
    throw err;
  }
  throw new Error('unreachable');
}

/**
 * The answer of a write route. A preview that is refused (validation, a clash, the limit) is still answered 200, with the
 * reason as data; only a real call turns a refusal into the 4xx. 403 and 404 never get here (they come before the body).
 */
function respond(preview: boolean, status: number, work: () => Record<string, unknown>): Reply {
  if (!preview) return ok(work(), status);
  try {
    return ok({ preview: true, ok: true, ...work() });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 409 || err.status === 422)) {
      return ok({ preview: true, ok: false, refusal: { status: err.status, code: err.code, fields: err.fields ?? null, extra: err.extra ?? null } });
    }
    throw err;
  }
}

// ----------------------------------------------------------------------------------------------- the rule input

interface RuleInput {
  weekdays: number[];
  intervalWeeks: number;
  startTime: string;
  endTime: string;
  firstDate: string;
  endDate: string | null;
  note: string;
}

/** The nullable `endDate` of a body: null (or absent) is "until further notice". */
function endDateOf(f: Fields): string | null | undefined {
  if (f.input['endDate'] === null) return null;
  return f.date('endDate', { optional: true });
}

function readCreate(body: Record<string, unknown>, actor: Principal): RuleInput {
  const f = new Fields(body);
  const weekdays = f.weekdays('weekdays');
  const intervalWeeks = f.int('intervalWeeks', { min: SERIES_LIMITS.minIntervalWeeks, max: SERIES_LIMITS.maxIntervalWeeks });
  const startTime = f.timeOfDay('startTime');
  const endTime = f.timeOfDay('endTime');
  const firstDate = f.date('firstDate');
  const endDate = endDateOf(f) ?? null;
  const note = f.string('note', { optional: true, max: 500 }) ?? '';
  const userId = f.int('userId', { optional: true, min: 1 });
  if (userId !== undefined && userId !== actor.id) f.fail('userId', 'only_self');
  f.bool('preview', { optional: true });
  if (startTime !== undefined && endTime !== undefined && wallSpanMinutes(startTime, endTime) === null) f.fail('endTime', 'must_differ_from_start');
  if (firstDate !== undefined && endDate !== null && endDate < firstDate) f.fail('endDate', 'before_first');
  f.done();
  return { weekdays: weekdays as number[], intervalWeeks: intervalWeeks as number, startTime: startTime as string, endTime: endTime as string, firstDate: firstDate as string, endDate, note };
}

// ------------------------------------------------------------------------------------------------ the DTO

function seriesDto(db: Db, row: SeriesJoin, actor: Principal, nowIso: string, tz: string): SeriesDto {
  const today = localDateKey(nowIso, tz);
  const next = many<{ id: number; series_date: string; start_utc: string; end_utc: string; series_edited: number }>(
    db,
    'SELECT id, series_date, start_utc, end_utc, series_edited FROM reservations WHERE series_id = ? AND start_utc > ? ORDER BY start_utc, id LIMIT 3',
    row.id,
    nowIso,
  );
  const totals = one<{ n: number; e: number | null; last: string | null }>(
    db,
    'SELECT COUNT(*) AS n, SUM(series_edited) AS e, MAX(start_utc) AS last FROM reservations WHERE series_id = ? AND start_utc > ?',
    row.id,
    nowIso,
  );
  const active = isActive(row, today);
  const may = actor.role === 'admin' || actor.id === row.user_id;
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.user_name,
    rule: ruleDtoOf(row),
    active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    upcoming: totals?.n ?? 0,
    edited: totals?.e ?? 0,
    next: next.map((r) => ({ id: r.id, date: r.series_date, start: r.start_utc, end: r.end_utc, edited: r.series_edited === 1 })),
    bookedThrough: totals?.last ? localDateKey(totals.last, tz) : null,
    can: { edit: may && active, stop: may && active },
  };
}

function assertMay(actor: Principal, row: SeriesRow): void {
  if (actor.role !== 'admin' && actor.id !== row.user_id) throw new HttpError(403, 'forbidden', 'You are not allowed to do that');
}

// ------------------------------------------------------------------------------------------------- the routes

export function registerSeriesRoutes(router: Router, ctx: Ctx, notifier?: Notifier): void {
  const { db, config } = ctx;
  const tz = config.tz;

  router.add('GET', '/api/series', 'user', (req) => {
    const actor = me(req);
    const now = ctx.clock.now();
    const nowIso = now.toISOString();
    const today = localDateKey(now, tz);
    const rows =
      actor.role === 'admin'
        ? many<SeriesJoin>(db, `${SERIES_SELECT} WHERE ${ACTIVE_SQL} ORDER BY u.display_name, s.id`, today)
        : many<SeriesJoin>(db, `${SERIES_SELECT} WHERE s.user_id = ? AND ${ACTIVE_SQL} ORDER BY s.id`, actor.id, today);
    return ok({ items: rows.map((r) => seriesDto(db, r, actor, nowIso, tz)), limits: SERIES_LIMITS });
  });

  router.add('GET', '/api/series/:id', 'user', (req) => {
    const actor = me(req);
    const row = loadSeries(db, idParam(req.params['id']));
    return ok({ series: seriesDto(db, row, actor, ctx.clock.now().toISOString(), tz) });
  });

  // ---- make one (for yourself only; the dates that are free are booked at once)
  router.add('POST', '/api/series', 'user', async (req) => {
    const actor = me(req);
    const body = await req.json();
    const preview = body['preview'] === true;
    return respond(preview, 201, () => {
      const input = readCreate(body, actor);
      const now = ctx.clock.now();
      const nowIso = now.toISOString();
      const today = localDateKey(now, tz);
      if (input.firstDate < today) throw new ValidationError({ firstDate: 'in_past' });
      const upTo = windowEnd(ctx, now);
      assertStartsInsideWindow('firstDate', input.firstDate, upTo, tz);
      const rule: SeriesRule = { weekdays: weekdayMask(input.weekdays), intervalWeeks: input.intervalWeeks, startTime: input.startTime, endTime: input.endTime, firstDate: input.firstDate, anchorDate: input.firstDate, endDate: input.endDate };

      const made = inTx(db, preview, () => {
        const mine = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM reservation_series s WHERE s.user_id = ? AND ${ACTIVE_SQL}`, actor.id, today)?.n ?? 0;
        if (mine >= SERIES_LIMITS.maxActivePerPerson) {
          throw new HttpError(409, 'series_limit', `At most ${SERIES_LIMITS.maxActivePerPerson} standing reservations at a time`, { extra: { limit: SERIES_LIMITS.maxActivePerPerson } });
        }
        assertSound(db, rule, actor.id, null, nowIso, tz);
        const plan = planRule(rule, nowIso, upTo, tz);
        if (plan.occurrences.length + plan.invalid.length === 0) throw new ValidationError({ firstDate: 'empty_series' });
        const { lastInsertRowid } = run(
          db,
          `INSERT INTO reservation_series (user_id, weekdays, interval_weeks, start_time, end_time, first_date, anchor_date, end_date, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          actor.id,
          rule.weekdays,
          rule.intervalWeeks,
          rule.startTime,
          rule.endTime,
          rule.firstDate,
          rule.anchorDate,
          rule.endDate,
          input.note,
          nowIso,
          nowIso,
        );
        const row = loadSeries(db, lastInsertRowid);
        const result = emptyResult();
        bookPlan(db, row, plan, nowIso, result);
        result.bookedThrough = lastBookedDate(db, row.id, nowIso, tz);
        return { id: row.id, result, dto: preview ? null : seriesDto(db, row, actor, nowIso, tz) };
      });
      if (preview) return { result: made.result };
      ctx.log({ event: 'series.created', id: made.id, by: actor.id, booked: made.result.booked, skipped: made.result.skipped.length });
      return { series: made.dto, result: made.result };
    });
  });

  // ---- change it from a date on ("deze en alle volgende")
  router.add('PATCH', '/api/series/:id', 'user', async (req) => {
    const actor = me(req);
    const id = idParam(req.params['id']);
    assertMay(actor, loadSeries(db, id)); // 404, then 403, before the body is read
    const body = await req.json();
    const preview = body['preview'] === true;
    return respond(preview, 200, () => {
      const now = ctx.clock.now();
      const nowIso = now.toISOString();
      const today = localDateKey(now, tz);
      const f = new Fields(body);
      const from = f.date('from', { optional: true }) ?? today;
      const weekdays = f.weekdays('weekdays', { optional: true });
      const intervalWeeks = f.int('intervalWeeks', { optional: true, min: SERIES_LIMITS.minIntervalWeeks, max: SERIES_LIMITS.maxIntervalWeeks });
      const startTime = f.timeOfDay('startTime', { optional: true });
      const endTime = f.timeOfDay('endTime', { optional: true });
      const endDate = endDateOf(f);
      const note = f.string('note', { optional: true, max: 500 });
      const overwrite = f.bool('overwriteEdited', { optional: true }) ?? false;
      f.bool('preview', { optional: true });
      f.done();
      if (from < today) throw new ValidationError({ from: 'in_past' });
      // The rule row holds one rule: the dates before `from` were booked by the old rule (the top-up below), but only up to the
      // far edge of the window. A `from` beyond it would leave the weeks in between to a rule that no longer exists, so, as when
      // a series is made, the date must be inside the window.
      const upTo = windowEnd(ctx, now);
      assertStartsInsideWindow('from', from, upTo, tz);

      const out = inTx(db, preview, () => {
        const row = loadSeries(db, id);
        if (row.end_date !== null && from > row.end_date) throw new HttpError(409, 'series_ended', 'This standing reservation is over or stopped');
        const old = ruleOf(row);

        // The new rule. The first date only moves forward; the anchor only restarts when the weekdays or the interval change.
        const next: SeriesRule = {
          weekdays: weekdays === undefined ? old.weekdays : weekdayMask(weekdays),
          intervalWeeks: intervalWeeks ?? old.intervalWeeks,
          startTime: startTime ?? old.startTime,
          endTime: endTime ?? old.endTime,
          firstDate: old.firstDate > from ? old.firstDate : from,
          anchorDate: old.anchorDate,
          endDate: endDate === undefined ? old.endDate : endDate,
        };
        if (next.weekdays !== old.weekdays || next.intervalWeeks !== old.intervalWeeks) next.anchorDate = next.firstDate;
        if (wallSpanMinutes(next.startTime, next.endTime) === null) throw new ValidationError({ endTime: 'must_differ_from_start' });
        if (next.endDate !== null && next.endDate < next.firstDate) throw new ValidationError({ endDate: 'before_first' });
        const newNote = note ?? row.note;

        // Top up with the old rule first, so no date between now and the new first date is lost, then check the new rule.
        bookPlan(db, row, planRule(old, nowIso, upTo, tz), nowIso, emptyResult());
        assertSound(db, next, row.user_id, id, nowIso, tz);

        const result = emptyResult();
        const rows = many<OccRow>(db, `${OCC_SELECT} AND r.series_date >= ? AND r.start_utc > ? ORDER BY r.series_date`, id, from, nowIso);
        const targets: OccRow[] = [];
        for (const r of rows) {
          if (r.linked === 1) result.kept.push({ date: r.series_date, id: r.id, reason: 'linked' });
          else if (r.series_edited === 1 && !overwrite) result.kept.push({ date: r.series_date, id: r.id, reason: 'edited' });
          else targets.push(r);
        }
        // Dates that were taken or impossible get another chance under the new rule; cancelled dates stay cancelled.
        run(db, "DELETE FROM reservation_series_skips WHERE series_id = ? AND series_date >= ? AND reason IN ('conflict', 'invalid_time')", id, from);

        const plan = planRule(next, nowIso, upTo, tz);
        const wanted = new Set(plan.occurrences.map((o) => o.date));
        // Reservations that the new rule no longer asks for go first, so they are no obstacle to the ones that move.
        for (const t of targets) {
          if (wanted.has(t.series_date)) continue;
          run(db, 'DELETE FROM reservations WHERE id = ?', t.id);
          result.removed++;
          touch(result, t.series_date);
        }
        const byDate = new Map(targets.filter((t) => wanted.has(t.series_date)).map((t) => [t.series_date, t]));
        const skips = skipsOf(db, id);

        // Which reservations really move? One that moves leaves its place, so the others are checked as if it were not there
        // (a shift of a few hours can put a new time where the neighbour's old one is). One whose new time is taken stays where it
        // is, and then it is in the way again: a neighbour that was let through because of it may not move after all. So settle it
        // first, and only then write anything: drop every mover whose new time hits something that is staying, until none does.
        const moving = new Map<string, OccRow>();
        for (const o of plan.occurrences) {
          const t = byDate.get(o.date);
          if (!t || skips.has(o.date)) continue;
          if (t.start_utc === o.start && t.end_utc === o.end && t.note === newNote && t.series_edited === 0) continue;
          moving.set(o.date, t);
        }
        const blocked = new Map<string, string>();
        for (let again = true; again; ) {
          again = false;
          const leaving = [...moving.values()].map((t) => t.id);
          for (const o of plan.occurrences) {
            const t = moving.get(o.date);
            if (!t) continue;
            const conflict = findOverlap(db, o.start, o.end, t.id, leaving);
            if (conflict) {
              // The new time is taken: the reservation stays where it is, and the preview says so.
              moving.delete(o.date);
              blocked.set(o.date, conflict.userName);
              again = true;
            }
          }
        }
        // The reservations that exist move in place (ids, reminders and drive links survive).
        for (const o of plan.occurrences) {
          const target = byDate.get(o.date);
          if (!target || skips.has(o.date)) continue;
          const taken = blocked.get(o.date);
          if (taken !== undefined) {
            result.kept.push({ date: o.date, id: target.id, reason: 'conflict', with: taken });
          } else if (moving.has(o.date)) {
            run(db, 'UPDATE reservations SET start_utc = ?, end_utc = ?, note = ?, series_edited = 0, updated_at = ? WHERE id = ?', o.start, o.end, newNote, nowIso, target.id);
            result.updated++;
            touch(result, o.date);
          }
        }
        // Every other date of the new rule is booked the way the top-up books it: a date that has a reservation (those above, and the
        // ones kept) or a skip record is left alone, a taken time becomes a 'conflict' skip. The ones that just moved no longer count
        // as in the way.
        bookPlan(db, { id, user_id: row.user_id, note: newNote }, plan, nowIso, result, [...moving.values()].map((t) => t.id));
        run(
          db,
          'UPDATE reservation_series SET weekdays = ?, interval_weeks = ?, start_time = ?, end_time = ?, first_date = ?, anchor_date = ?, end_date = ?, note = ?, updated_at = ? WHERE id = ?',
          next.weekdays,
          next.intervalWeeks,
          next.startTime,
          next.endTime,
          next.firstDate,
          next.anchorDate,
          next.endDate,
          newNote,
          nowIso,
          id,
        );
        result.bookedThrough = lastBookedDate(db, id, nowIso, tz);
        // Saving what is already there changes nothing, and then nobody is told that something changed. (The first date only
        // moves forward with `from` and is not a change the holder can see.)
        const changed =
          result.booked + result.updated + result.removed > 0 ||
          next.weekdays !== old.weekdays ||
          next.intervalWeeks !== old.intervalWeeks ||
          next.startTime !== old.startTime ||
          next.endTime !== old.endTime ||
          next.endDate !== old.endDate ||
          newNote !== row.note;
        // Moving or removing dates can free a slot that somebody asked for: that claim is confirmed in this same transaction (and
        // rolls back with it in a preview). Last, so nothing that books after it can be in its way.
        const settled = settleClaims(db, nowIso);
        return { holder: { id: row.user_id, name: row.user_name }, result, changed, settled, dto: preview ? null : seriesDto(db, loadSeries(db, id), actor, nowIso, tz) };
      });
      if (preview) return { result: out.result };
      ctx.log({ event: 'series.edited', id, by: actor.id, from, changed: out.changed, updated: out.result.updated, booked: out.result.booked, removed: out.result.removed, kept: out.result.kept.length });
      // An admin changing somebody else's series: the holder hears it once, not once per date (the actor is never told).
      if (out.changed) notifier?.emit('series.changed', () => ({ actor, series: { id }, holder: out.holder, change: 'edited' as const, from }));
      announceSettled(ctx, notifier, actor, out.settled);
      return { series: out.dto, result: out.result };
    });
  });

  // ---- stop it from a date on ("serie stoppen")
  router.add('POST', '/api/series/:id/stop', 'user', async (req) => {
    const actor = me(req);
    const id = idParam(req.params['id']);
    assertMay(actor, loadSeries(db, id));
    const body = await req.json();
    const preview = body['preview'] === true;
    return respond(preview, 200, () => {
      const now = ctx.clock.now();
      const nowIso = now.toISOString();
      const today = localDateKey(now, tz);
      const f = new Fields(body);
      const from = f.date('from', { optional: true }) ?? today;
      const cancelEdited = f.bool('cancelEdited', { optional: true }) ?? false;
      f.bool('preview', { optional: true });
      f.done();
      if (from < today) throw new ValidationError({ from: 'in_past' });

      const out = inTx(db, preview, () => {
        const row = loadSeries(db, id);
        if (row.end_date !== null && from > row.end_date) throw new HttpError(409, 'series_ended', 'This standing reservation is over or stopped');
        const result = emptyResult();
        const rows = many<OccRow>(db, `${OCC_SELECT} AND r.series_date >= ? AND r.start_utc > ? ORDER BY r.series_date`, id, from, nowIso);
        for (const r of rows) {
          if (r.linked === 1) {
            result.kept.push({ date: r.series_date, id: r.id, reason: 'linked' });
          } else if (r.series_edited === 1 && !cancelEdited) {
            // Changed by itself on purpose: it stays as an ordinary reservation, no longer part of the series.
            run(db, 'UPDATE reservations SET series_id = NULL, series_date = NULL, series_edited = 0, updated_at = ? WHERE id = ?', nowIso, r.id);
            result.detached++;
            touch(result, r.series_date);
          } else {
            run(db, 'DELETE FROM reservations WHERE id = ?', r.id);
            result.removed++;
            touch(result, r.series_date);
          }
        }
        // Dates that were given to somebody who asked for them stay given (reason 'released'); the other skips of those dates are moot.
        run(db, "DELETE FROM reservation_series_skips WHERE series_id = ? AND series_date >= ? AND reason != 'released'", id, from);
        run(db, 'UPDATE reservation_series SET end_date = ?, updated_at = ? WHERE id = ?', addDateKeyDays(from, -1), nowIso, id);
        result.bookedThrough = lastBookedDate(db, id, nowIso, tz);
        // The dates that are gone may have been the ones somebody asked for: that claim is confirmed in this same transaction.
        const settled = settleClaims(db, nowIso);
        return { holder: { id: row.user_id, name: row.user_name }, result, settled, dto: preview ? null : seriesDto(db, loadSeries(db, id), actor, nowIso, tz) };
      });
      if (preview) return { result: out.result };
      ctx.log({ event: 'series.stopped', id, by: actor.id, from, removed: out.result.removed, detached: out.result.detached, kept: out.result.kept.length });
      notifier?.emit('series.changed', () => ({ actor, series: { id }, holder: out.holder, change: 'stopped' as const, from }));
      announceSettled(ctx, notifier, actor, out.settled);
      return { series: out.dto, result: out.result };
    });
  });
}

/** The top-up as maintenance.ts runs it: the conflicts it finds are told to the holder, once per series per run. */
export function extendAndTell(ctx: CoreCtx, notifier?: Notifier): ExtendSummary {
  return extendSeries(ctx, (note) => notifier?.emit('series.conflict', () => ({ actor: SYSTEM_ACTOR, series: note.series, holder: { id: note.holder.id, name: note.holder.name }, dates: note.dates })));
}
