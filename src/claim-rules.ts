// The rule behind a claim on a slot held by a standing reservation, and nothing else: no SQL, no clock, no routes.
// claims.ts reads the facts from the database and asks this file; the 409 of POST /api/reservations, the approval
// and the DTO all use the one function below, so they cannot disagree about what is claimable.
//
// What a claim is. Somebody wants a slot for themselves that collides with confirmed reservations. Normally that is
// a plain 409. When EVERY reservation that is in the way is an occurrence of a standing reservation, and all of them
// are one other person's, the person may ask that person for it instead. The holder answers; approving releases the
// occurrences that are in the way (the whole occurrence goes and that date is never booked again) and confirms the claim.
// Anything else stays a plain 409: a one-off reservation, occurrences of two people, the asker's own reservation, an
// occurrence that has started (it is history) or that a drive is linked to (a draft included).

/** One confirmed reservation that overlaps a slot, with what the rule needs to know about it. */
export interface Collider {
  id: number;
  start: string;
  end: string;
  userId: number;
  userName: string;
  /** The standing reservation and the rule date when it is an occurrence; null for a one-off reservation. */
  seriesId: number | null;
  seriesDate: string | null;
  /** A drive (a draft included) is linked to it. */
  linked: boolean;
}

/** Why a slot is not claimable. 'none' is a free slot: nothing is in the way, so there is nothing to ask for. */
export type NotClaimable = 'none' | 'one_off' | 'own' | 'several_holders' | 'other_holder' | 'started' | 'linked';

export type Verdict =
  | { ok: true; holder: { id: number; name: string }; occurrences: Collider[] }
  | { ok: false; reason: NotClaimable };

/**
 * Is a slot with these confirmed reservations in the way claimable by `requesterId`? `holderId` is given when the claim
 * already names its holder (the approval): then the colliders must still be that person's, or the answer is 'other_holder'.
 * `nowIso` decides what has started (an occurrence starting at or before it is history).
 */
export function evaluateClaim(colliders: readonly Collider[], requesterId: number, nowIso: string, holderId?: number): Verdict {
  if (colliders.length === 0) return { ok: false, reason: 'none' };
  // Worst first: the order of these checks is the order of the reasons a person is given.
  if (colliders.some((c) => c.seriesId === null)) return { ok: false, reason: 'one_off' };
  if (colliders.some((c) => c.userId === requesterId)) return { ok: false, reason: 'own' };
  const first = colliders[0] as Collider;
  if (colliders.some((c) => c.userId !== first.userId)) return { ok: false, reason: 'several_holders' };
  if (holderId !== undefined && first.userId !== holderId) return { ok: false, reason: 'other_holder' };
  if (colliders.some((c) => c.start <= nowIso)) return { ok: false, reason: 'started' };
  if (colliders.some((c) => c.linked)) return { ok: false, reason: 'linked' };
  return { ok: true, holder: { id: first.userId, name: first.userName }, occurrences: [...colliders] };
}

/** One date of the holder's standing reservation that approving would release, as the DTOs say it. */
export interface ClaimTouch {
  id: number;
  seriesId: number;
  date: string;
  start: string;
  end: string;
}

/** `c` must be an occurrence (it has a series): only those are ever touched. */
export function touchOf(c: Collider): ClaimTouch {
  return { id: c.id, seriesId: c.seriesId as number, date: c.seriesDate as string, start: c.start, end: c.end };
}

/** What the 409 of a claimable slot tells the browser: whom to ask, and the occurrences that would go. */
export interface ClaimableDto {
  holder: { id: number; name: string };
  occurrences: ClaimTouch[];
}

export function claimableDto(verdict: Extract<Verdict, { ok: true }>): ClaimableDto {
  return { holder: verdict.holder, occurrences: verdict.occurrences.map(touchOf) };
}

/** The state of a claim row, derived the way a suggestion's is: a pending claim whose start has passed is lapsed ('expired'). */
export type ClaimState = 'open' | 'confirmed' | 'declined' | 'expired';

export function claimState(row: { status: 'confirmed' | 'pending' | 'declined'; start_utc: string }, nowIso: string): ClaimState {
  if (row.status === 'confirmed') return 'confirmed';
  if (row.status === 'declined') return 'declined';
  return row.start_utc <= nowIso ? 'expired' : 'open';
}

/** The error codes that only a claim has (the sentences are S.errors in public/strings.js). */
export const CLAIM_CODES = {
  limit: 'claim_limit',
  duplicate: 'claim_duplicate',
  gone: 'claim_no_longer_possible',
  notEditable: 'claim_not_editable',
} as const;
