// fetch wrapper for the JSON API plus the shared shapes of its responses.
import { flushPending } from './undo.js';

/** @typedef {{ id: number, username: string, displayName: string }} UserRef */
/** @typedef {{ id: number, username: string, displayName: string, role: 'admin' | 'member', active: boolean, createdAt: string }} User */
/** @typedef {{ user: User, timeZone: string, windowMonths: number, serverTime: string, feedback?: boolean, errorReports?: boolean }} Session feedback: the server can send feedback to GitHub; errorReports: it can also make a bug report of an error (public/errorreport.js) */
/** @typedef {{ edit: boolean, cancel: boolean, approve: boolean, decline: boolean }} ReservationCan */
/**
 * @typedef {object} Reservation
 * @property {number} id
 * @property {number} userId
 * @property {string} userName
 * @property {number} createdBy
 * @property {string} createdByName
 * @property {'confirmed' | 'pending' | 'declined' | 'expired'} status
 * @property {boolean} suggestion
 * @property {string} start
 * @property {string} end
 * @property {string} note
 * @property {ReservationCan} can
 * @property {ReservationDrive | null} drive the drive that registers it (or the draft / older drive linked to it)
 * @property {KmState} kmState registered implies drive is not null
 * @property {ReservationSeries} [series] only on a date of a vaste reservering (a weekly rule)
 * @property {{ edit: boolean, stop: boolean }} [seriesCan] only with `series`: may this person change or stop the series
 * @property {ReservationClaim} [claim] only on an aanvraag: a reservation of the person who asked that names the holder of a vaste reservering
 * @property {ClaimOn[]} [claimsOn] only on a date of a vaste reservering, for its holder and for admins: the open aanvragen that touch it
 */
/** @typedef {'registered' | 'draft' | 'missing'} KmState */
/** @typedef {{ id: number, seriesId: number, date: string, start: string, end: string }} ClaimTouch a date of the holder that approving would release */
/**
 * @typedef {object} ReservationClaim
 * @property {{ id: number, name: string, active: boolean }} holder
 * @property {'open' | 'confirmed' | 'declined' | 'expired'} state derived: a pending claim whose start has passed is expired
 * @property {ClaimTouch[]} touches while open: the holder's dates that approving releases
 * @property {boolean} possible while open: whether approving could still work
 */
/** @typedef {{ id: number, requester: { id: number, name: string }, start: string, end: string }} ClaimOn */
/**
 * What GET /api/inbox answers.
 * @typedef {object} InboxAnswer
 * @property {Reservation[]} incoming suggestions that wait for my answer
 * @property {Reservation[]} outgoing suggestions I made
 * @property {Reservation[]} claimsIn aanvragen for my vaste reserveringen that wait for my answer
 * @property {Reservation[]} claimsOut my own open and declined aanvragen
 * @property {number} incomingCount
 */
/**
 * The weekly rule of a vaste reservering as the server sends it.
 * @typedef {object} SeriesRule
 * @property {number[]} weekdays 0 is Monday, 6 is Sunday
 * @property {number} intervalWeeks every this many weeks (1 to 4)
 * @property {string} startTime HH:MM on the household clock
 * @property {string} endTime HH:MM; earlier than startTime means the next day
 * @property {string} firstDate YYYY-MM-DD
 * @property {string | null} endDate YYYY-MM-DD, null for until further notice
 * @property {string} note
 */
/**
 * Which series a reservation belongs to.
 * @typedef {object} ReservationSeries
 * @property {number} id
 * @property {string} date the rule date that names this reservation (does not move with it)
 * @property {boolean} edited this date was changed on its own
 * @property {SeriesRule} rule
 */
/**
 * A vaste reservering as listed on its own screen.
 * @typedef {object} Series
 * @property {number} id
 * @property {number} userId
 * @property {string} userName
 * @property {SeriesRule} rule
 * @property {boolean} active
 * @property {number} upcoming reservations that have not started
 * @property {number} edited of those, the ones that were changed on their own
 * @property {Array<{ id: number, date: string, start: string, end: string, edited: boolean }>} next
 * @property {string | null} bookedThrough the local date of the last reservation booked so far
 * @property {{ edit: boolean, stop: boolean }} can
 */
/**
 * What a series operation did, or in a preview would do.
 * @typedef {object} SeriesResult
 * @property {number} booked
 * @property {number} updated
 * @property {number} removed
 * @property {number} detached
 * @property {Array<{ date: string, id: number, reason: 'edited' | 'conflict' | 'linked', with?: string }>} kept
 * @property {Array<{ date: string, reason: 'conflict' | 'invalid_time', start?: string, end?: string, with?: string }>} skipped
 * @property {string | null} first
 * @property {string | null} last
 * @property {string | null} bookedThrough
 */
/**
 * The answer of a series write with `preview: true`: always 200, a refusal is data.
 * @typedef {object} SeriesPreview
 * @property {true} preview
 * @property {boolean} ok
 * @property {SeriesResult} [result]
 * @property {{ status: number, code: string, fields: Record<string, string> | null, extra: Record<string, any> | null }} [refusal]
 */
/**
 * @typedef {object} ReservationDrive
 * @property {number} id
 * @property {number} userId
 * @property {string} userName
 * @property {'draft' | 'completed'} status
 * @property {number | null} odometerStart
 * @property {number | null} odometerEnd
 * @property {number | null} distanceKm
 * @property {boolean} linked false when it only overlaps the reservation in time
 * @property {'self' | 'person' | 'together'} [kmFor] whose kilometres these are (the driver's own when absent)
 * @property {number | null} [kmUserId]
 * @property {string | null} [kmUserName]
 */
/**
 * @typedef {object} Usage
 * @property {number} id
 * @property {number} userId
 * @property {string} userName
 * @property {'draft' | 'completed'} status a draft is a drive that has started but not ended
 * @property {string} start
 * @property {string | null} end null for a draft
 * @property {number | null} odometerStart
 * @property {number | null} odometerEnd
 * @property {number | null} distanceKm
 * @property {number | null} reservationId
 * @property {'self' | 'person' | 'together'} [kmFor] whose kilometres these are: the driver's own, another person's or the shared pool (the driver stays the driver)
 * @property {number | null} [kmUserId] the person, when kmFor is 'person'
 * @property {string | null} [kmUserName]
 * @property {string} note
 * @property {{ edit: boolean, delete: boolean }} can
 * @property {boolean} fuelLocked a payment request depends on this drive: only an admin can change it
 */
/**
 * Kilometres still to register for one person.
 * @typedef {object} PendingItem
 * @property {number} userId
 * @property {string} userName
 * @property {Reservation[]} reservations ended reservations without a completed registration
 * @property {Usage[]} drafts
 */
/** @typedef {{ items: PendingItem[], count: number }} Pending */

/**
 * @typedef {object} FuelRequest
 * @property {number} id
 * @property {number} amountCents
 * @property {'manual' | 'tikkie'} provider
 * @property {string} message
 * @property {string} link
 * @property {string | null} paidAt
 * @property {boolean} changed the live share differs from the amount that was asked
 * @property {number} [currentCents] what a request for this share would ask right now
 */
/**
 * @typedef {object} FuelShare
 * @property {number} userId
 * @property {string} userName
 * @property {number} km
 * @property {number} cents
 * @property {boolean} owes owes the fueler: more than zero, or a request was made for them
 * @property {number} [carriedCents] net of the earlier open shares between the fueler and this person (below zero: the fueler owes them)
 * @property {number} [dueCents] the share plus carriedCents, never below zero: what a request asks
 * @property {{ fuelId: number, at: string } | null} [settledBy] a payment on a later fill-up settled this share
 * @property {FuelRequest | null} request
 * @property {{ request: boolean, markPaid: boolean, selfPaid?: boolean }} can selfPaid: this person can say "I have paid this" for their own share
 */
/**
 * @typedef {object} Fuel
 * @property {number} id
 * @property {number} userId
 * @property {string} userName
 * @property {string} at
 * @property {number} millilitres
 * @property {number} totalCents
 * @property {number} pricePerLitreMillis thousandths of a euro
 * @property {number | null} [odometer] the reading at the pump (km); null for a fill-up made before the kilometre check existed
 * @property {string} note
 * @property {{ from: string | null, to: string }} period
 * @property {number} totalKm
 * @property {number} [unaccountedKm] km in unexplained odometer gaps that end in this period (display only: the split is unchanged)
 * @property {number} [togetherKm] of totalKm: driven together, split in the same ratio as the personal kilometres
 * @property {boolean} equalSplit
 * @property {boolean} firstInData
 * @property {FuelShare[]} shares
 * @property {boolean} hasPaidRequests
 * @property {boolean} [settledByLater] a later payment settled a share of this fill-up
 * @property {{ edit: boolean, delete: boolean }} can
 * @property {boolean} [canOdometer] the fueler or an admin can correct the reading, also while everything else is locked
 */
/** @typedef {{ fromUserId: number, fromName: string, toUserId: number, toName: string, cents: number }} Balance */

/**
 * One odometer reading in the chain (the odometer check): the start or end of a drive, the start of a drive
 * that has not ended, or a fill-up.
 * @typedef {object} OdometerReading
 * @property {'drive-start' | 'drive-end' | 'draft-start' | 'fuel'} source
 * @property {number} id the usage row or the fill-up
 * @property {number} km
 * @property {string} at
 * @property {number} userId the driver, or the fueler
 * @property {string} userName
 * @property {boolean} draft the start reading of a drive that has not ended yet
 */
/** @typedef {{ id: number, note: string, byId: number, byName: string, at: string }} OdometerExplained */
/**
 * Two neighbouring readings that do not fit: a gap (the later one is higher) or a mismatch (it is lower).
 * @typedef {object} OdometerItem
 * @property {string} key names both readings; an explanation is stored under it
 * @property {'gap' | 'mismatch'} kind
 * @property {number} km how many
 * @property {OdometerReading} prev
 * @property {OdometerReading} next
 * @property {OdometerExplained | null} explained
 * @property {{ explain: boolean, unexplain: boolean }} can
 */
/** @typedef {{ window: { from: string, to: string }, readings: OdometerReading[], items: OdometerItem[], latest: OdometerReading | null }} OdometerChain */

/**
 * A traffic ticket. `driver` and `basis` are worked out by the server on every read.
 * @typedef {object} Ticket
 * @property {number} id
 * @property {string} at the moment of the offence (UTC ISO)
 * @property {number | null} amountCents
 * @property {string} reason '' when there is none
 * @property {number} createdBy
 * @property {string} createdByName
 * @property {{ id: number, name: string } | null} driver who was driving at `at`; null when nobody is on record
 * @property {'drive' | 'draft' | 'reservation' | 'none'} basis
 * @property {{ edit: boolean, delete: boolean }} can
 */

/**
 * A damage report on the car. `hint` is worked out by the server on every read and is information, not blame.
 * @typedef {object} DamageReport
 * @property {number} id
 * @property {string} noticedOn the day it was first noticed ('YYYY-MM-DD', a calendar day, not an instant)
 * @property {{ id: number, name: string } | null} noticedBy null means unknown
 * @property {{ id: number, name: string }} reportedBy
 * @property {string} description
 * @property {'front' | 'rear' | 'left' | 'right' | 'roof' | 'interior' | 'wheels_tyres' | 'windows' | 'mechanical' | 'other'} location
 * @property {'open' | 'repaired'} status
 * @property {string} createdAt when it was reported (UTC ISO)
 * @property {string | null} repairedOn the day it was repaired; null while open
 * @property {string} repairNote '' when there is none
 * @property {{ driver: { id: number, name: string } | null, basis: 'drive' | 'draft' | 'reservation' | 'last_drive' | 'none' }} hint who was driving before the noticed day
 * @property {{ edit: boolean, delete: boolean, repair: boolean }} can
 */

/**
 * The APK record of the car: one expiry date, who entered it and when. All null until somebody enters it.
 * @typedef {object} Apk
 * @property {string | null} expiresOn 'YYYY-MM-DD'
 * @property {number | null} daysLeft calendar days from today to the expiry (negative: expired)
 * @property {{ id: number, name: string } | null} updatedBy
 * @property {string | null} updatedAt UTC ISO
 */

/**
 * A personal access token as the lists show it: never the token itself, which is shown once when it is made.
 * @typedef {object} AccessToken
 * @property {number} id
 * @property {string} name
 * @property {string} createdAt UTC ISO
 * @property {string | null} lastUsedAt UTC ISO, written at most once an hour; null while unused
 */

/** @typedef {AccessToken & { userId: number, userName: string }} AdminAccessToken the admin list also names the owner */

/**
 * The person's private calendar link. The address is the secret: the page builds the https address from the path.
 * @typedef {object} CalendarFeed
 * @property {string} path '/api/calendar/<43 characters>.ics'
 * @property {string} createdAt UTC ISO
 */

/**
 * One set of monthly totals (docs/STATS-API.md): the household's, or one person's. Additive components, and what the
 * server derives from them as whole numbers (ratios are null when there is nothing to divide by).
 * @typedef {object} StatsEntry
 * @property {number} trips finished drives, to the driver
 * @property {number} km kilometres that are the person's (own, or another driver's registered as theirs)
 * @property {number} togetherKm kilometres registered as "together" (household only)
 * @property {number} fillUps
 * @property {number} millilitres fuel filled, to the person who fuelled
 * @property {number} paidCents paid at the pump, to the person who fuelled
 * @property {number} shareCents what the person owes for the fill-ups of the month
 * @property {number} costCents
 * @property {number} costKm
 * @property {number} poolKm
 * @property {number} consumptionMl
 * @property {number} consumptionKm
 * @property {number} tickets
 * @property {number} ticketCents
 * @property {number} damageReports
 * @property {number} unaccountedKm household only
 * @property {number} totalKm km plus togetherKm
 * @property {number | null} pricePerLitreMillis thousandths of a euro per litre
 * @property {number | null} costPerKmMillis thousandths of a euro per kilometre
 * @property {number | null} consumptionHundredths hundredths of a litre per 100 km
 */
/**
 * @typedef {object} StatsMonth
 * @property {string} month 'YYYY-MM'
 * @property {boolean} provisional the current month, still being added to
 * @property {boolean} frozen a stored total: later corrections do not change it
 * @property {boolean} incomplete known to be short of what happened
 * @property {boolean} unavailable nothing is known (household is null then)
 * @property {StatsEntry | null} household
 * @property {Array<StatsEntry & { userId: number }>} people only the people who have anything in the month
 */
/**
 * @typedef {object} StatsReport
 * @property {number} version
 * @property {string} timeZone
 * @property {number} windowMonths
 * @property {number} retentionMonths how many months of totals are kept, the current month included
 * @property {string} current 'YYYY-MM'
 * @property {{ from: string, to: string }} range
 * @property {Array<{ id: number, name: string, active: boolean }>} users everybody who ever had an account
 * @property {StatsMonth[]} months oldest first
 */

/** @typedef {{ label: string, run: () => void, ms?: number }} ToastAction ms: how long the action works; the toast leaves with it */
/**
 * What toaster() (dom.js) makes. dismiss(action) takes the toast away at once when it is the one carrying that action, and
 * does nothing when another message has replaced it since: the offer ends when what it offered is gone (undo.js).
 * @typedef {((message: string, isError?: boolean, action?: ToastAction) => void) & { dismiss?: (action: ToastAction) => void }} Toast
 */
/**
 * @typedef {object} ApiOptions
 * @property {boolean} [keepalive] let the request finish while the page is closing
 * @property {boolean} [noFlush] do not first send pending deferred deletes (set by the deferred delete itself)
 * @property {AbortSignal} [signal] cancel the request (a preview that a newer keystroke made out of date)
 */

/**
 * What every view gets: the signed-in session, the user list and a few actions.
 * @typedef {object} App
 * @property {Session} session
 * @property {string} tz household time zone
 * @property {UserRef[]} users active users (for pickers)
 * @property {(hash: string) => void} navigate
 * @property {() => Promise<void>} refresh re-render the current view
 * @property {Toast} toast an action adds one button to the message (Ongedaan maken)
 * @property {(quiet?: boolean) => Promise<void>} signedOut show the sign-in screen (quiet = no "session ended" notice)
 * @property {string} [lastScreen] the name of the last screen the person was on (not Meer or Feedback), sent with feedback
 */

export class ApiError extends Error {
  /** @type {number} */
  status;
  /** @type {string} */
  code;
  /** @type {Record<string, string>} */
  fields;
  /** @type {Record<string, any>} */
  body;
  /**
   * The server's own X-Request-Id of the answer (12 hex characters), or null when the answer was not the server's.
   * @type {string | null}
   */
  requestId = null;

  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, string>} [fields]
   * @param {Record<string, any>} [body]
   */
  constructor(status, code, message, fields = {}, body = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.body = body;
  }
}

/**
 * One finished request, as the trail of steps and the error reporting see it. Nothing of the request or the answer is in it
 * but the method, the path without its query, the status, the server's request id and the time it took.
 * @typedef {object} ApiEvent
 * @property {string} method
 * @property {string} path no query string
 * @property {number} status 0 when there was no answer (network failure, aborted)
 * @property {string | null} rid the server's X-Request-Id: 12 hex characters, null when the answer did not carry one
 * @property {number} ms
 * @property {'network' | 'aborted' | null} failure no answer, or the body of the answer could not be read
 * @property {boolean} shape a completed 2xx answer (not 204) with the server's request id whose body was read fine but is not a JSON object
 */

/** Where the report of an error is posted: its own requests are never an event (a failure of the reporting is never reported). */
export const REPORT_PATH = '/api/feedback/error';

/** @type {Set<(event: ApiEvent) => void>} */
const observers = new Set();

/**
 * Be told about every finished request (except the report of an error itself). A slow or throwing observer cannot hurt a
 * request: they run after the answer is in hand, one by one, and an exception is swallowed.
 * @param {(event: ApiEvent) => void} fn
 * @returns {() => void} stop listening
 */
export function onApiEvent(fn) {
  observers.add(fn);
  return () => void observers.delete(fn);
}

/** @param {ApiEvent} event */
function announce(event) {
  if (event.path === REPORT_PATH) return;
  for (const fn of [...observers]) {
    try {
      fn(event);
    } catch {
      // an observer is a convenience; it never changes what the caller gets
    }
  }
}

/**
 * The request id the SERVER put on its answer. A proxy or a captive portal does not send one, and a value that is not 12 hex
 * characters is not ours: both read as no id.
 * @param {Response} res
 * @returns {string | null}
 */
function requestIdOf(res) {
  const value = res.headers?.get?.('x-request-id');
  return typeof value === 'string' && /^[0-9a-f]{12}$/.test(value) ? value : null;
}

/** @type {() => void} */
let onUnauthorized = () => {};

/** Called when a request other than login comes back 401 (session ended). */
export function setUnauthorizedHandler(/** @type {() => void} */ fn) {
  onUnauthorized = fn;
}

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @param {ApiOptions} [opts]
 * @returns {Promise<any>} parsed JSON, or null for 204
 */
export async function api(method, path, body, opts = {}) {
  // A delete that is waiting out its "Ongedaan maken" window is sent before the next write (public/undo.js), so a
  // deferred delete can never make a following request fail (a new draft while the old one is only hidden).
  if (method !== 'GET' && !opts.noFlush && !opts.keepalive) await flushPending();
  const started = Date.now();
  const pathOnly = path.split('?')[0] ?? path;
  /**
   * @param {number} status
   * @param {string | null} rid
   * @param {ApiEvent['failure']} failure
   * @param {boolean} [shape]
   */
  const finished = (status, rid, failure, shape = false) => announce({ method, path: pathOnly, status, rid, ms: Date.now() - started, failure, shape });
  /** @type {Response} */
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(opts.keepalive ? { keepalive: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch {
    // A request that was cancelled on purpose is not a network failure: the caller asked for it and ignores it.
    const aborted = opts.signal?.aborted === true;
    finished(0, null, aborted ? 'aborted' : 'network');
    if (aborted) throw new ApiError(0, 'aborted', 'aborted');
    // The message is the code: people see S.errors.network, never this text.
    throw new ApiError(0, 'network', 'network');
  }
  const rid = requestIdOf(res);
  if (res.status === 204) {
    finished(204, rid, null);
    return null;
  }
  /** @type {any} */
  let data;
  // Invalid JSON (a SyntaxError) is an answer that was read and is wrong; any other failure is the connection dropping while the
  // body came in, which is a network failure and never a reason to think the server answered something unexpected.
  let unread = false;
  try {
    data = await res.json();
  } catch (err) {
    data = null;
    unread = !(err instanceof SyntaxError);
  }
  finished(res.status, rid, unread ? 'network' : null, res.ok && rid !== null && !unread && (typeof data !== 'object' || data === null));
  if (!res.ok) {
    const e = data?.error ?? {};
    if (res.status === 401 && path !== '/api/auth/login') onUnauthorized();
    const apiError = new ApiError(res.status, e.code ?? 'error', e.message ?? res.statusText, e.fields ?? {}, e);
    apiError.requestId = rid;
    throw apiError;
  }
  return data;
}

/** @param {string} path */
export const get = (path) => api('GET', path);
/**
 * @param {string} path
 * @param {unknown} [body]
 * @param {ApiOptions} [opts]
 */
export const post = (path, body = {}, opts) => api('POST', path, body, opts);
/**
 * @param {string} path
 * @param {unknown} body
 */
export const patch = (path, body) => api('PATCH', path, body);
/**
 * @param {string} path
 * @param {ApiOptions} [opts]
 */
export const del = (path, opts) => api('DELETE', path, undefined, opts);
