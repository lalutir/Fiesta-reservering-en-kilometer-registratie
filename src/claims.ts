// Claims on a slot held by a standing reservation: the SQL. The rule (what is claimable, what a claim is) is in
// claim-rules.ts and is pure; this file reads and writes. reservations.ts calls it from the routes it already has
// (create, edit, cancel, approve, decline); series.ts and users.ts call settleClaims. It is a leaf: it imports no routes,
// and from reservations.ts only types, so nothing here can make an import cycle.
//
// A claim is a PENDING reservation of the person who asks, with claim_holder_id naming the person whose standing
// reservation is in the way (migration 10). It blocks nothing. The holder answers it in the Inbox:
//   - approve: in ONE transaction the app checks again that the claim is still pending and not lapsed, that the person
//     who asked is still active, and that every confirmed reservation in the way is an occurrence of THAT holder that has
//     not started and has no drive linked to it. Then each of those occurrences is deleted and its date is written as a skip
//     record of the series with the reason 'released' (so neither the top-up nor a change of the series ever books it
//     again), and the claim is confirmed. The WHOLE occurrence goes: it is not shortened or split (a follow-up decision).
//     Any check that fails is a 409 that changes nothing and leaves the claim pending.
//   - decline: the claim is declined and nothing is released.
//   - withdraw: the person who asked (or an admin) deletes the pending claim.
//   - lapse: a pending claim whose start has passed is 'expired', derived like a suggestion's, with no message.
//
// Settling. A claim also becomes confirmed by itself the moment the slot is free: settleClaims() confirms every open
// claim that no confirmed reservation overlaps any more, oldest first (created, then id), one after the other, so one
// freed slot confirms one claim. It opens no transaction: it runs INSIDE the transaction of every change that can free a
// slot (cancel or edit of a confirmed reservation, a change or stop of a series, a holder who is deactivated, an
// approval), so it commits and rolls back with that change, and a preview of a series change that is rolled back
// leaves no trace of it. test/claims.test.ts scans src/ and fails when a statement that deletes a reservation or moves
// its times has no settleClaims call in the same function (and is not on its short list of exceptions).
import { many, one, run, type Db } from './db.ts';
import { HttpError, ok, type Principal, type Ctx, type Router } from './http.ts';
import { CLAIM_CODES, evaluateClaim, touchOf, type ClaimState, type ClaimTouch, type Collider } from './claim-rules.ts';
import type { Actor, ClaimSnap, Notifier } from './notify.ts';
import type { ReservationDto } from './reservations.ts';
import { CLAIM_LIMITS } from './series-rule.ts';
import { windowStartDate } from './validate.ts';

// ------------------------------------------------------------------------------------------------ what a claim touches

interface ColliderRow {
  id: number;
  start_utc: string;
  end_utc: string;
  user_id: number;
  user_name: string;
  series_id: number | null;
  series_date: string | null;
  linked: number;
}

/**
 * Every confirmed reservation that overlaps [start, end) (touching ends do not overlap), earliest first, with what the
 * claim rule needs to know about each. findOverlap (reservations.ts) is the same query for the first one only; a test
 * ties the two together. Must run inside tx() when the answer is used to write.
 */
export function confirmedOverlaps(db: Db, start: string, end: string, excludeId = -1): Collider[] {
  return many<ColliderRow>(
    db,
    `SELECT r.id, r.start_utc, r.end_utc, r.user_id, u.display_name AS user_name, r.series_id, r.series_date,
            EXISTS (SELECT 1 FROM usage x WHERE x.reservation_id = r.id) AS linked
       FROM reservations r JOIN users u ON u.id = r.user_id
      WHERE r.status = 'confirmed' AND r.id != ? AND r.start_utc < ? AND ? < r.end_utc
      ORDER BY r.start_utc, r.id`,
    excludeId,
    end,
    start,
  ).map((r) => ({ id: r.id, start: r.start_utc, end: r.end_utc, userId: r.user_id, userName: r.user_name, seriesId: r.series_id, seriesDate: r.series_date, linked: r.linked === 1 }));
}

/** The one place that names how many claims and which ones are too many: a person's open claims (pending, not started). */
export function guardOpenClaims(db: Db, requesterId: number, start: string, end: string, nowIso: string): void {
  const same = one<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM reservations
      WHERE claim_holder_id IS NOT NULL AND created_by = ? AND status = 'pending' AND start_utc > ? AND start_utc < ? AND ? < end_utc`,
    requesterId,
    nowIso,
    end,
    start,
  )?.n;
  if (same) throw new HttpError(409, CLAIM_CODES.duplicate, 'You already have a request for that time', { extra: { limit: CLAIM_LIMITS.maxOpenPerRequester } });
  const open = one<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL AND created_by = ? AND status = 'pending' AND start_utc > ?",
    requesterId,
    nowIso,
  )?.n;
  if ((open ?? 0) >= CLAIM_LIMITS.maxOpenPerRequester) {
    throw new HttpError(409, CLAIM_CODES.limit, `At most ${CLAIM_LIMITS.maxOpenPerRequester} open requests at a time`, { extra: { limit: CLAIM_LIMITS.maxOpenPerRequester } });
  }
}

// ----------------------------------------------------------------------------------------------------- the messages

/** The facts a claim's row has, from the reservations join (names included), as the notifier takes them. */
export interface ClaimRowFacts {
  id: number;
  user_id: number;
  user_name: string;
  claim_holder_id: number | null;
  claim_holder_name: string | null;
  start_utc: string;
  end_utc: string;
}

export function claimSnapOf(row: ClaimRowFacts, occurrences: number): ClaimSnap {
  return {
    id: row.id,
    requester: { id: row.user_id, name: row.user_name },
    holder: { id: row.claim_holder_id as number, name: row.claim_holder_name ?? '' },
    start: row.start_utc,
    end: row.end_utc,
    occurrences,
  };
}

/**
 * After the commit: the claims that became confirmed by themselves are logged (ids only: nobody answered them, so the log is the
 * only place that says why they changed) and the people who asked are told. Never to the actor (the engine drops it).
 */
export function announceSettled(ctx: Pick<Ctx, 'log'>, notifier: Notifier | undefined, actor: Actor, settled: readonly ClaimSnap[]): void {
  for (const claim of settled) {
    ctx.log({ event: 'claim.settled', id: claim.id, userId: claim.requester.id, holderId: claim.holder.id, by: actor.id });
    notifier?.emit('claim.answered', () => ({ actor, claim, decision: 'confirmed' as const }));
  }
}

// ------------------------------------------------------------------------------------------------------- settling

interface OpenClaimRow extends ClaimRowFacts {
  user_active: number;
  holder_active: number;
  created_at: string;
}

/** Every open claim (pending, not started; the one parameter is now), oldest first: created, then id. */
const OPEN_CLAIMS_SQL = `SELECT r.id, r.user_id, u.display_name AS user_name, u.active AS user_active, r.claim_holder_id,
         h.display_name AS claim_holder_name, h.active AS holder_active, r.start_utc, r.end_utc, r.created_at
    FROM reservations r JOIN users u ON u.id = r.user_id JOIN users h ON h.id = r.claim_holder_id
   WHERE r.status = 'pending' AND r.claim_holder_id IS NOT NULL AND r.start_utc > ?
   ORDER BY r.created_at, r.id`;

const isActiveUser = (db: Db, id: number): boolean => one<{ active: number }>(db, 'SELECT active FROM users WHERE id = ?', id)?.active === 1;

/**
 * Confirm every open claim whose slot has become free: no confirmed reservation overlaps it. Oldest first (created, then
 * id), sequentially: the first one that is confirmed is in the way of the next one for the same slot, which stays pending.
 * A claim of a deactivated person is never confirmed. Opens no transaction (see the top of this file); returns the claims
 * it confirmed so the caller can tell the people, after its own commit.
 */
export function settleClaims(db: Db, nowIso: string): ClaimSnap[] {
  const settled: ClaimSnap[] = [];
  for (const claim of many<OpenClaimRow>(db, OPEN_CLAIMS_SQL, nowIso)) {
    if (claim.user_active !== 1) continue;
    const blocked = one(db, "SELECT 1 AS x FROM reservations WHERE status = 'confirmed' AND id != ? AND start_utc < ? AND ? < end_utc LIMIT 1", claim.id, claim.end_utc, claim.start_utc);
    if (blocked) continue;
    run(db, "UPDATE reservations SET status = 'confirmed', updated_at = ? WHERE id = ? AND status = 'pending'", nowIso, claim.id);
    settled.push(claimSnapOf(claim, 0));
  }
  return settled;
}

// ------------------------------------------------------------------------------------------------------- approving

/** The 409 of an approval that cannot be carried out any more. `reason` names which check failed (it is data, not a sentence). */
function gone(reason: string): HttpError {
  return new HttpError(409, CLAIM_CODES.gone, 'This request can no longer be approved', { extra: { reason } });
}

/** Remember that a date of a series was given to somebody who asked for it: nothing books it again. */
function recordReleasedSkip(db: Db, seriesId: number, seriesDate: string, byUserId: number, nowIso: string): void {
  run(
    db,
    `INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, ?, 'released', ?, ?)
     ON CONFLICT (series_id, series_date) DO UPDATE SET reason = 'released', by_user_id = excluded.by_user_id, created_at = excluded.created_at`,
    seriesId,
    seriesDate,
    byUserId,
    nowIso,
  );
}

/**
 * Approve a claim: check everything again, release the occurrences that are in the way, confirm the claim, and settle the
 * other open claims (a released occurrence may have freed more than the claim needed). Call it inside the transaction of
 * the route, after the state of the row has been checked (pending, not lapsed). Throws the 409 of gone() and writes nothing
 * when any check fails. Returns the occurrences it released and the claims that were confirmed by the settling.
 */
export function approveClaim(db: Db, claim: ClaimRowFacts, actor: { id: number }, nowIso: string): { released: Collider[]; settled: ClaimSnap[] } {
  if (!isActiveUser(db, claim.user_id)) throw gone('requester_inactive');
  const verdict = evaluateClaim(confirmedOverlaps(db, claim.start_utc, claim.end_utc, claim.id), claim.user_id, nowIso, claim.claim_holder_id as number);
  // A free slot (nothing in the way any more) is approved without releasing anything.
  if (!verdict.ok && verdict.reason !== 'none') throw gone(verdict.reason);
  const released = verdict.ok ? verdict.occurrences : [];
  for (const o of released) {
    run(db, 'DELETE FROM reservations WHERE id = ?', o.id);
    recordReleasedSkip(db, o.seriesId as number, o.seriesDate as string, actor.id, nowIso);
  }
  run(db, "UPDATE reservations SET status = 'confirmed', updated_at = ? WHERE id = ?", nowIso, claim.id);
  return { released, settled: settleClaims(db, nowIso) };
}

// ------------------------------------------------------------------------------------------------------------ DTOs

/** Only on a claim: the person whose standing reservation it asks for, how it stands, and (while it is open) what approving would release. */
export interface ReservationClaim {
  holder: { id: number; name: string; active: boolean };
  state: ClaimState;
  /** While open: the holder's occurrences that are in the way, which would be released. Empty otherwise. */
  touches: ClaimTouch[];
  /** While open: whether approving could still work. False when something else is in the way now, or the person who asked is gone. */
  possible: boolean;
}

/** Only on an occurrence of a standing reservation, for its holder and for admins: the open claims that touch it. */
export interface ClaimOn {
  id: number;
  requester: { id: number; name: string };
  start: string;
  end: string;
}

/**
 * Fill in what a DTO list cannot know from its own rows: what each open claim touches and whether approving could still work,
 * and, on the holder's (and an admin's) occurrences, the open claims that touch them. Plain queries, only for open claims, so
 * a household without claims pays one query. Mutates the items it is given (they are made fresh for the answer).
 */
export function enrichClaims(db: Db, items: ReservationDto[], actor: Principal, nowIso: string): void {
  let open: OpenClaimRow[] | undefined;
  const openClaims = (): OpenClaimRow[] => (open ??= many<OpenClaimRow>(db, OPEN_CLAIMS_SQL, nowIso));
  for (const item of items) {
    const claim = item.claim;
    if (claim && claim.state === 'open') {
      const overlaps = confirmedOverlaps(db, item.start, item.end, item.id);
      claim.touches = overlaps.filter((o) => o.seriesId !== null && o.userId === claim.holder.id).map(touchOf);
      const verdict = evaluateClaim(overlaps, item.userId, nowIso, claim.holder.id);
      // The same two things approveClaim checks: the person who asked can still be given the slot, and the slot can still be given.
      claim.possible = isActiveUser(db, item.userId) && (verdict.ok || verdict.reason === 'none');
    }
    if (item.series && item.status === 'confirmed' && (actor.role === 'admin' || actor.id === item.userId)) {
      const on = openClaims().filter((c) => c.claim_holder_id === item.userId && c.user_active === 1 && c.start_utc < item.end && item.start < c.end_utc);
      if (on.length > 0) item.claimsOn = on.map((c) => ({ id: c.id, requester: { id: c.user_id, name: c.user_name }, start: c.start_utc, end: c.end_utc }));
    }
  }
}

// ------------------------------------------------------------------------------------------------------- admin route

export function registerClaimRoutes(router: Router, ctx: Ctx): void {
  // Which dates of which standing reservation were given to somebody else, by whom and when: the audit trail of a release.
  router.add('GET', '/api/admin/released', 'admin', () => {
    const now = ctx.clock.now();
    const rows = many<{ series_id: number; series_date: string; holder_id: number; holder_name: string; by_user_id: number | null; by_name: string | null; created_at: string }>(
      ctx.db,
      `SELECT k.series_id, k.series_date, s.user_id AS holder_id, h.display_name AS holder_name, k.by_user_id, b.display_name AS by_name, k.created_at
         FROM reservation_series_skips k
         JOIN reservation_series s ON s.id = k.series_id
         JOIN users h ON h.id = s.user_id
         LEFT JOIN users b ON b.id = k.by_user_id
        WHERE k.reason = 'released' AND k.series_date >= ?
        ORDER BY k.series_date DESC, k.series_id DESC LIMIT 200`,
      windowStartDate(now, ctx.config.tz, ctx.config.windowMonths),
    );
    return ok({
      items: rows.map((r) => ({
        seriesId: r.series_id,
        date: r.series_date,
        holder: { id: r.holder_id, name: r.holder_name },
        by: r.by_user_id === null ? null : { id: r.by_user_id, name: r.by_name ?? '' },
        at: r.created_at,
      })),
    });
  });
}

