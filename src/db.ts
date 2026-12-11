// The only module that imports node:sqlite. node:sqlite is experimental on
// Node 22, so everything that touches it is confined here: rows are copied to
// plain objects (node:sqlite returns null-prototype objects), lastInsertRowid is
// returned as a Number, and transactions use BEGIN IMMEDIATE.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type Db = DatabaseSync;
export type Param = SQLInputValue;

export type Role = 'admin' | 'member';
export type ReservationStatus = 'confirmed' | 'pending' | 'declined';

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface ReservationRow {
  id: number;
  user_id: number;
  created_by: number;
  status: ReservationStatus;
  start_utc: string;
  end_utc: string;
  note: string;
  /** The standing reservation (reservation_series) this one was made by, and the rule date it was made for; both NULL for a one-off. */
  series_id: number | null;
  series_date: string | null;
  /** 1 when this occurrence was changed on its own (its time or note), 0 otherwise. Always 0 outside a series. */
  series_edited: number;
  /**
   * The person whose standing reservation this reservation asks for (a claim, claims.ts); NULL for every other reservation.
   * Only on a reservation the holder's occurrences overlap: user_id (the asker) is never the holder, and created_by is the asker.
   */
  claim_holder_id: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * The rule of a standing weekly reservation: its occurrences are ordinary confirmed reservations carrying this id
 * (series.ts, series-rule.ts). `weekdays` is a bit mask (bit 0 = Monday), the times are 'HH:MM' on the household's
 * wall clock, and end_date NULL means until further notice.
 */
export interface SeriesRow {
  id: number;
  user_id: number;
  weekdays: number;
  interval_weeks: number;
  start_time: string;
  end_time: string;
  first_date: string;
  anchor_date: string;
  end_date: string | null;
  note: string;
  created_at: string;
  updated_at: string;
}

/**
 * A date of a series that is not booked: cancelled by a person (reason 'cancelled'), given to somebody who asked for the slot
 * ('released', by_user_id = the person who approved the claim), or left out ('conflict', 'invalid_time'). by_user_id NULL = the system.
 */
export interface SeriesSkipRow {
  series_id: number;
  series_date: string;
  reason: string;
  by_user_id: number | null;
  created_at: string;
}

export type UsageStatus = 'draft' | 'completed';
export type KmFor = 'self' | 'person' | 'together';

export interface UsageRow {
  id: number;
  user_id: number;
  start_utc: string;
  /** For a draft this is a placeholder equal to start_utc (the drive has not ended yet). */
  end_utc: string;
  odometer_start: number | null;
  odometer_end: number | null;
  reservation_id: number | null;
  note: string;
  created_by: number;
  status: UsageStatus;
  /** Whose kilometres these are: the driver's own, another person's (km_user_id) or a shared pool. */
  km_for: KmFor;
  km_user_id: number | null;
  created_at: string;
  updated_at: string;
}

/** A fill-up: who fuelled, when, how much and what it cost. Money is integer cents, volume integer millilitres. */
export interface FuelRow {
  id: number;
  user_id: number;
  at_utc: string;
  millilitres: number;
  total_cents: number;
  /** The odometer reading (km) at the pump; NULL for a fill-up made before the kilometre check existed. */
  odometer: number | null;
  note: string;
  created_by: number;
  created_at: string;
  updated_at: string;
}

/** One payment request per debtor per fill-up; amount and text are a snapshot taken when it was made. */
export interface FuelRequestRow {
  id: number;
  fuel_id: number;
  debtor_id: number;
  amount_cents: number;
  provider: 'manual' | 'tikkie';
  message: string;
  link: string;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
  paid_by: number | null;
  /** Highest fill-up id that existed when the request was made: its payment settles the earlier shares of the pair up to that id. NULL for requests made before v3. */
  covers_fuel_id: number | null;
}

/** A traffic ticket for the car. Who was driving is not stored: it is derived from the drive log and reservations (tickets.ts). */
export interface TicketRow {
  id: number;
  at_utc: string;
  amount_cents: number | null;
  reason: string;
  created_by: number;
  created_at: string;
  updated_at: string;
}

/**
 * "This stretch is explained": a note on one flagged pair of neighbouring odometer readings. item_key
 * names both readings (source, row id, km, time, driver), so the row stops applying the moment either
 * reading changes or another one is inserted between them (odometer.ts). prev_at is the time of the
 * earlier reading, kept only so the purge can delete explanations that can no longer apply.
 */
export interface OdometerExplainedRow {
  id: number;
  item_key: string;
  prev_at: string;
  note: string;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export type DamageStatus = 'open' | 'repaired';

/**
 * A damage report on the car. noticed_on and repaired_on are calendar dates ('YYYY-MM-DD'), noticed_by is
 * NULL when nobody knows who saw it first. Who was driving before the noticed day is not stored: car.ts
 * derives it on every read.
 */
export interface DamageRow {
  id: number;
  noticed_on: string;
  noticed_by: number | null;
  reported_by: number;
  description: string;
  location: string;
  status: DamageStatus;
  repaired_on: string | null;
  repair_note: string;
  created_at: string;
  updated_at: string;
}

/** The one APK record of the one car (id is always 1). No row means the date was never entered. */
export interface ApkRow {
  id: number;
  expires_on: string;
  updated_by: number;
  updated_at: string;
}

/** A personal access token. Only the SHA-256 digest of the token is stored (tokens.ts). */
export interface ApiTokenRow {
  id: number;
  user_id: number;
  name: string;
  token_hash: string;
  created_at: string;
  last_used_at: string | null;
}

/** One private calendar feed per person: the secret in the feed address, and its digest for lookups (calendar.ts). */
export interface CalendarFeedRow {
  user_id: number;
  secret: string;
  secret_hash: string;
  created_at: string;
}

export interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: string;
}

// Overlap, window and purge logic compares timestamps as text, which is only
// correct for one fixed-width UTC shape (2026-06-15T10:00:00.000Z, what
// Date#toISOString and parseInstant produce). SQLite has no date type, so this
// CHECK is the type: a hand-edited '2026-06-15 10:00' fails loudly instead of
// silently sorting before every same-day value.
const UTC_MS = "'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'";

// A calendar date ('YYYY-MM-DD', no time, no zone) in the years 2000 to 2100, and a day that exists. The shape
// comes first because SQLite's date() also accepts other spellings ('2026-1-5', a time on the end). date() turns
// a day that does not exist into the next valid one ('2026-02-30' gives '2026-03-02') or into NULL (month 13);
// either way it differs from the text, which `IS` sees. `=` would not: a CHECK that evaluates to NULL passes.
const CAL_DATE = (col: string): string =>
  `${col} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND ${col} >= '2000-01-01' AND ${col} <= '2100-12-31' AND date(${col}) IS ${col}`;

// Append-only once released: never edit an entry that has shipped, add the next
// one (additive first; a table rebuild needs foreign_keys=OFF outside the
// transaction, which migrate() does not do yet). Each entry runs in its own
// transaction together with the user_version bump, so a failure changes nothing.
export const MIGRATIONS: readonly string[] = [
  // 1: initial schema
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE sessions (
    id           INTEGER PRIMARY KEY,
    token_hash   TEXT NOT NULL UNIQUE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL CHECK (expires_at GLOB ${UTC_MS}),
    refreshed_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE INDEX sessions_expires ON sessions(expires_at);

  -- user_id is the driver (the person the reservation is for). created_by is
  -- who made it; they differ for suggestions and approved suggestions.
  -- AUTOINCREMENT: ids are shown to users and written to the log, so a deleted
  -- row's id must never come back for a different reservation (a stale
  -- "approve" tap must not hit someone else's suggestion).
  CREATE TABLE reservations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    created_by INTEGER NOT NULL REFERENCES users(id),
    status     TEXT NOT NULL CHECK (status IN ('confirmed', 'pending', 'declined')),
    start_utc  TEXT NOT NULL CHECK (start_utc GLOB ${UTC_MS}),
    end_utc    TEXT NOT NULL CHECK (end_utc GLOB ${UTC_MS}),
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (start_utc < end_utc)
  );
  CREATE INDEX reservations_range ON reservations(status, start_utc, end_utc);
  CREATE INDEX reservations_end ON reservations(end_utc);
  CREATE INDEX reservations_user ON reservations(user_id);
  CREATE INDEX reservations_creator ON reservations(created_by);

  CREATE TABLE usage (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER NOT NULL REFERENCES users(id),
    start_utc      TEXT NOT NULL CHECK (start_utc GLOB ${UTC_MS}),
    end_utc        TEXT NOT NULL CHECK (end_utc GLOB ${UTC_MS}),
    odometer_start INTEGER CHECK (odometer_start IS NULL OR odometer_start >= 0),
    odometer_end   INTEGER CHECK (odometer_end IS NULL OR odometer_end >= 0),
    reservation_id INTEGER REFERENCES reservations(id) ON DELETE SET NULL,
    note           TEXT NOT NULL DEFAULT '',
    created_by     INTEGER NOT NULL REFERENCES users(id),
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    CHECK (end_utc >= start_utc),
    CHECK (odometer_start IS NULL OR odometer_end IS NULL OR odometer_end >= odometer_start)
  );
  CREATE INDEX usage_range ON usage(start_utc, end_utc);
  CREATE INDEX usage_end ON usage(end_utc);
  CREATE INDEX usage_user ON usage(user_id);
  CREATE INDEX usage_reservation ON usage(reservation_id);

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,

  // 2: km registration drafts, fuel fill-ups with payment requests, web push.
  // Additive only (no table rebuild): no other table references usage.
  // A draft is a usage row whose drive has not ended yet: it carries only the
  // start reading, and end_utc holds start_utc as a placeholder (the API shows
  // it as end: null). The CHECK keeps that placeholder from leaking into a
  // completed row, and the partial unique index allows one open draft per driver.
  `
  ALTER TABLE usage ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'
    CHECK (status IN ('draft', 'completed'))
    CHECK (status = 'completed' OR (odometer_start IS NOT NULL AND odometer_end IS NULL AND end_utc = start_utc));
  CREATE UNIQUE INDEX usage_one_draft ON usage(user_id) WHERE status = 'draft';

  -- user_id is who fuelled (and is owed). Money is integer cents, volume integer millilitres.
  CREATE TABLE fuel (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    at_utc      TEXT NOT NULL CHECK (at_utc GLOB ${UTC_MS}),
    millilitres INTEGER NOT NULL CHECK (millilitres BETWEEN 1 AND 200000),
    total_cents INTEGER NOT NULL CHECK (total_cents BETWEEN 1 AND 1000000),
    note        TEXT NOT NULL DEFAULT '',
    created_by  INTEGER NOT NULL REFERENCES users(id),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX fuel_at ON fuel(at_utc, id);
  CREATE INDEX fuel_user ON fuel(user_id);

  -- A snapshot of what was asked of one person for one fill-up.
  CREATE TABLE fuel_requests (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    fuel_id      INTEGER NOT NULL REFERENCES fuel(id) ON DELETE CASCADE,
    debtor_id    INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    provider     TEXT NOT NULL CHECK (provider IN ('manual', 'tikkie')),
    message      TEXT NOT NULL,
    link         TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    paid_at      TEXT CHECK (paid_at IS NULL OR paid_at GLOB ${UTC_MS}),
    paid_by      INTEGER REFERENCES users(id),
    UNIQUE (fuel_id, debtor_id)
  );
  CREATE INDEX fuel_requests_debtor ON fuel_requests(debtor_id);

  CREATE TABLE push_subscriptions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint   TEXT NOT NULL UNIQUE,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

  -- One row per reminder that was claimed for sending; the primary key is what
  -- makes a reminder go out once, also across restarts.
  CREATE TABLE reminders_sent (
    reservation_id INTEGER NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
    kind           TEXT NOT NULL CHECK (kind IN ('start', 'end', 'repeat')),
    scheduled_utc  TEXT NOT NULL CHECK (scheduled_utc GLOB ${UTC_MS}),
    sent_at        TEXT NOT NULL,
    PRIMARY KEY (reservation_id, kind, scheduled_utc)
  ) WITHOUT ROWID;
  `,

  // 3: kilometres that are not the driver's. km_for says whose kilometres a
  // drive is: the driver's own (the default, which is what every existing row
  // is), another person's (km_user_id) or "together" (a pool split equally over
  // the active users). The driver (user_id) stays the driver for the
  // registration obligation, reminders and overlap; only the kilometre totals
  // and the fuel split follow the owner. The second CHECK ties km_user_id to
  // km_for = 'person' in both directions.
  // fuel_requests.covers_fuel_id is the highest fill-up id that existed when the
  // request was made (ids are AUTOINCREMENT, so this is a creation order that
  // needs no clock): the earlier shares of the same pair from fill-ups up to that
  // id are the ones its payment settles. NULL (every request made before this
  // migration) settles nothing but its own share.
  `
  ALTER TABLE usage ADD COLUMN km_for TEXT NOT NULL DEFAULT 'self'
    CHECK (km_for IN ('self', 'person', 'together'));
  ALTER TABLE usage ADD COLUMN km_user_id INTEGER REFERENCES users(id)
    CHECK ((km_for = 'person') = (km_user_id IS NOT NULL));
  CREATE INDEX usage_km_user ON usage(km_user_id) WHERE km_user_id IS NOT NULL;

  ALTER TABLE fuel_requests ADD COLUMN covers_fuel_id INTEGER
    CHECK (covers_fuel_id IS NULL OR covers_fuel_id >= 1);
  `,

  // 4: traffic tickets. at_utc is the moment of the offence. There is deliberately
  // no driver column: who was driving is derived on every read from the drive log
  // and the reservations (tickets.ts), so correcting a drive corrects the ticket.
  // created_by is who entered it. amount_cents is optional, integer cents.
  `
  CREATE TABLE tickets (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    at_utc       TEXT NOT NULL CHECK (at_utc GLOB ${UTC_MS}),
    amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents BETWEEN 1 AND 1000000),
    reason       TEXT NOT NULL DEFAULT '',
    created_by   INTEGER NOT NULL REFERENCES users(id),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX tickets_at ON tickets(at_utc, id);
  `,

  // 5: odometer continuity check. fuel.odometer is the reading at the pump: required for a new
  // fill-up by the API, but NULL for every existing row (nothing is back-filled), so the column is
  // nullable. The chain of readings and its gaps are NOT stored: odometer.ts derives them on every
  // read. The only stored thing is a person's "explained" note on one flagged pair of readings.
  // item_key is an opaque text naming both readings (source, id, km, time, driver), so the note stops
  // applying when either reading changes; prev_at (the earlier reading's time) lets the purge drop
  // notes that fell out of the window.
  `
  ALTER TABLE fuel ADD COLUMN odometer INTEGER
    CHECK (odometer IS NULL OR odometer BETWEEN 0 AND 10000000);

  CREATE TABLE odometer_explained (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_key   TEXT NOT NULL UNIQUE,
    prev_at    TEXT NOT NULL CHECK (prev_at GLOB ${UTC_MS}),
    note       TEXT NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 500),
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX odometer_explained_prev ON odometer_explained(prev_at);
  `,

  // 6: the Car tab: damage reports and the one APK date. Additive: two new tables.
  // A damage report is about a day (noticed_on, repaired_on are calendar dates, not instants), so they are
  // text 'YYYY-MM-DD' with a CHECK that the day exists. The driver "before the noticed date" is NOT stored:
  // car.ts derives it on every read, like the traffic-ticket driver. noticed_by is NULL for "unknown".
  // repaired_on is set exactly when the report is repaired, and a report that is open has no repair note.
  // The location list is written out here because a migration never changes once released: car.ts has the
  // same list as LOCATIONS and a test compares the two.
  // car_apk holds the single row of the one car (id = 1); no row means "not set". There is no history table:
  // the audit trail is the log line.
  `
  CREATE TABLE damage_reports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    noticed_on  TEXT NOT NULL CHECK (${CAL_DATE('noticed_on')}),
    noticed_by  INTEGER REFERENCES users(id),
    reported_by INTEGER NOT NULL REFERENCES users(id),
    description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 1000),
    location    TEXT NOT NULL CHECK (location IN
      ('front', 'rear', 'left', 'right', 'roof', 'interior', 'wheels_tyres', 'windows', 'mechanical', 'other')),
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'repaired')),
    repaired_on TEXT CHECK (repaired_on IS NULL OR (${CAL_DATE('repaired_on')})),
    repair_note TEXT NOT NULL DEFAULT '' CHECK (length(repair_note) <= 500),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    CHECK ((status = 'repaired') = (repaired_on IS NOT NULL)),
    CHECK (repaired_on IS NULL OR repaired_on >= noticed_on),
    CHECK (status = 'repaired' OR repair_note = '')
  );
  CREATE INDEX damage_noticed ON damage_reports(noticed_on, id);
  CREATE INDEX damage_repaired ON damage_reports(repaired_on) WHERE status = 'repaired';

  CREATE TABLE car_apk (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    expires_on TEXT NOT NULL CHECK (${CAL_DATE('expires_on')}),
    updated_by INTEGER NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL CHECK (updated_at GLOB ${UTC_MS})
  );
  `,

  // 7: monthly statistics totals that outlive the 6-month window. Additive: two new tables, nothing else changes.
  // Only the purge writes them (stats.ts computes, retention.ts freezes): a month is frozen from the numbers just
  // BEFORE the purge deletes the rows they came from, so the totals stay what they were. The tables hold NUMBERS
  // ONLY: a month key, two flags and counts, cents, millilitres and kilometres. No time of an event, no note,
  // description or reason, no id of a drive, reservation, fill-up, ticket or report, and no frozen_at, so nothing
  // here can say what happened on which day.
  // stats_months: one row per month. frozen = 1 is a stored total (complete = 0 says it was already cut short
  // by an earlier purge when it was frozen). frozen = 0 is only a marker on a month that is still live: the
  // purge changed what it would show (complete is 0 then, see the CHECK). Readers of totals filter on frozen.
  // stats_totals: one row per month and person; user_id 0 holds what belongs to nobody in particular (together
  // kilometres, a ticket without a known driver, unaccounted kilometres, consumption). No foreign key on user_id:
  // 0 is no user. The component list is TOTAL_FIELDS in stats.ts and a test compares the two.
  `
  CREATE TABLE stats_months (
    month    TEXT NOT NULL PRIMARY KEY
             CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND month >= '2000-01' AND month <= '2100-12'
                    AND substr(month, 6, 2) BETWEEN '01' AND '12'),
    complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
    frozen   INTEGER NOT NULL CHECK (frozen IN (0, 1)),
    CHECK (frozen = 1 OR complete = 0)
  ) WITHOUT ROWID;

  CREATE TABLE stats_totals (
    month           TEXT NOT NULL REFERENCES stats_months(month) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL CHECK (user_id >= 0),
    trips           INTEGER NOT NULL DEFAULT 0 CHECK (trips >= 0),
    km              INTEGER NOT NULL DEFAULT 0 CHECK (km >= 0),
    together_km     INTEGER NOT NULL DEFAULT 0 CHECK (together_km >= 0),
    fill_ups        INTEGER NOT NULL DEFAULT 0 CHECK (fill_ups >= 0),
    millilitres     INTEGER NOT NULL DEFAULT 0 CHECK (millilitres >= 0),
    paid_cents      INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
    share_cents     INTEGER NOT NULL DEFAULT 0 CHECK (share_cents >= 0),
    cost_cents      INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
    cost_km         INTEGER NOT NULL DEFAULT 0 CHECK (cost_km >= 0),
    pool_km         INTEGER NOT NULL DEFAULT 0 CHECK (pool_km >= 0),
    consumption_ml  INTEGER NOT NULL DEFAULT 0 CHECK (consumption_ml >= 0),
    consumption_km  INTEGER NOT NULL DEFAULT 0 CHECK (consumption_km >= 0),
    tickets         INTEGER NOT NULL DEFAULT 0 CHECK (tickets >= 0),
    ticket_cents    INTEGER NOT NULL DEFAULT 0 CHECK (ticket_cents >= 0),
    damage_reports  INTEGER NOT NULL DEFAULT 0 CHECK (damage_reports >= 0),
    unaccounted_km  INTEGER NOT NULL DEFAULT 0 CHECK (unaccounted_km >= 0),
    PRIMARY KEY (month, user_id)
  ) WITHOUT ROWID;
  `,

  // 8: personal access tokens for the read-only /api/v1 and one private calendar feed per person. Additive: two
  // new tables, nothing else changes.
  // api_tokens: only the SHA-256 digest (hex) of a token is stored, never the token, so a leaked backup cannot be
  // used to call the API. The digest is unique and is how a request finds its row; the comparison itself is
  // constant-time (tokens.ts). last_used_at is written at most once an hour. Rows are deleted, not flagged, when a
  // token is revoked, when its owner is deactivated, and when an admin resets the owner's password.
  // calendar_feeds: one row per person. The feed address contains the secret, so the secret is kept readable (the
  // Account page shows the address again) next to a digest that is the lookup key; a backup therefore holds the
  // feed secrets in plain text and has to be treated like a password file (docs/DEPLOYMENT.md). Making a new link
  // replaces the row; turning the feed off or deactivating the person deletes it.
  `
  CREATE TABLE api_tokens (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    token_hash   TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
    created_at   TEXT NOT NULL CHECK (created_at GLOB ${UTC_MS}),
    last_used_at TEXT CHECK (last_used_at IS NULL OR last_used_at GLOB ${UTC_MS})
  );
  CREATE INDEX api_tokens_user ON api_tokens(user_id);

  CREATE TABLE calendar_feeds (
    user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret      TEXT NOT NULL CHECK (length(secret) = 43),
    secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64),
    created_at  TEXT NOT NULL CHECK (created_at GLOB ${UTC_MS})
  );
  `,

  // 9: standing (repeating) weekly reservations. Additive: two new tables, three new columns on reservations and one
  // unique index; nothing existing is rewritten, so every reservation that exists stays a plain one-off reservation.
  // reservation_series is the RULE (one mutable row per series): weekdays as a bit mask (bit 0 = Monday), every
  // interval_weeks weeks counted from the Monday-first week of anchor_date, a start and an end time on the household's
  // wall clock, a first date and an optional last date. The occurrences are ordinary confirmed reservations rows that
  // carry the series id and the RULE DATE they were made for (series_date): the date, not start_utc, is the identity,
  // so an occurrence that was moved to another day is still the one for its original date and that date is never made
  // again. series_edited marks one that was changed on its own. The tie CHECK keeps the two columns together; the FK has no
  // ON DELETE action on purpose (SET NULL would null only series_id and break the tie), the purge deletes a series only
  // when nothing refers to it.
  // The limits (1 to 4 weeks, three series per person) are NOT here: they live in SERIES_LIMITS (series-rule.ts), so
  // they can change without rebuilding a table. The database only says what can never be true (at least one weekday,
  // at least one week). For the same reason the skip reason is free text with a length CHECK: series.ts validates the
  // list (cancelled, conflict, invalid_time), and the next change can add a reason without a migration.
  // reservation_series_skips: a date of a series that must not be booked again: cancelled by a person, or left out
  // because it collided with another reservation or the wall clock made it impossible. by_user_id is NULL for the system.
  // A series can end before it starts (end_date before first_date): it was stopped from its first date on.
  `
  CREATE TABLE reservation_series (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER NOT NULL REFERENCES users(id),
    weekdays       INTEGER NOT NULL CHECK (weekdays BETWEEN 1 AND 127),
    interval_weeks INTEGER NOT NULL CHECK (interval_weeks >= 1),
    start_time     TEXT NOT NULL CHECK (start_time GLOB '[0-2][0-9]:[0-5][0-9]' AND start_time <= '23:59'),
    end_time       TEXT NOT NULL CHECK (end_time GLOB '[0-2][0-9]:[0-5][0-9]' AND end_time <= '23:59' AND end_time != start_time),
    first_date     TEXT NOT NULL CHECK (${CAL_DATE('first_date')}),
    anchor_date    TEXT NOT NULL CHECK (${CAL_DATE('anchor_date')}),
    end_date       TEXT CHECK (end_date IS NULL OR (${CAL_DATE('end_date')})),
    note           TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
    created_at     TEXT NOT NULL CHECK (created_at GLOB ${UTC_MS}),
    updated_at     TEXT NOT NULL CHECK (updated_at GLOB ${UTC_MS}),
    CHECK (anchor_date <= first_date)
  );
  CREATE INDEX reservation_series_user ON reservation_series(user_id);

  CREATE TABLE reservation_series_skips (
    series_id   INTEGER NOT NULL REFERENCES reservation_series(id),
    series_date TEXT NOT NULL CHECK (${CAL_DATE('series_date')}),
    reason      TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 40),
    by_user_id  INTEGER REFERENCES users(id),
    created_at  TEXT NOT NULL CHECK (created_at GLOB ${UTC_MS}),
    PRIMARY KEY (series_id, series_date)
  ) WITHOUT ROWID;
  CREATE INDEX reservation_series_skips_date ON reservation_series_skips(series_date);

  ALTER TABLE reservations ADD COLUMN series_id INTEGER REFERENCES reservation_series(id);
  ALTER TABLE reservations ADD COLUMN series_date TEXT
    CHECK ((series_id IS NULL) = (series_date IS NULL))
    CHECK (series_date IS NULL OR (${CAL_DATE('series_date')}));
  ALTER TABLE reservations ADD COLUMN series_edited INTEGER NOT NULL DEFAULT 0
    CHECK (series_edited IN (0, 1))
    CHECK (series_id IS NOT NULL OR series_edited = 0);
  CREATE UNIQUE INDEX reservations_series_date ON reservations(series_id, series_date) WHERE series_id IS NOT NULL;
  `,

  // 10: a claim on a slot held by a standing reservation. Additive: one nullable column and one partial index, nothing
  // existing is rewritten, so every reservation that exists keeps claim_holder_id NULL and stays what it was.
  // A claim is a PENDING reservation of the person who asks (user_id = created_by = the requester, never a suggestion for
  // somebody else, never an occurrence itself) that names the person whose standing reservation it asks for (claim_holder_id).
  // It blocks nothing while it is pending. The holder approves (the occurrences it touches are released, claims.ts) or
  // declines it; the column stays after the answer, so the app can still say "overgenomen van <naam>". The state of a claim
  // (open, confirmed, declined, expired) is derived from status and start_utc, as for a suggestion. The CHECK keeps the
  // shape honest: not for yourself, made by the requester, never part of a series. Nothing else is stored: the occurrences
  // a claim touches are worked out from the times on every read, and the dates it released are skip records of the series
  // (reason 'released', free text validated in code, so no change to reservation_series_skips).
  `
  ALTER TABLE reservations ADD COLUMN claim_holder_id INTEGER REFERENCES users(id)
    CHECK (claim_holder_id IS NULL OR (claim_holder_id != user_id AND created_by = user_id AND series_id IS NULL));
  CREATE INDEX reservations_claim_holder ON reservations(claim_holder_id, start_utc) WHERE claim_holder_id IS NOT NULL;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Open (and migrate) the database file; use ':memory:' for a throwaway one.
 * `migrations` is only overridden by tests that exercise the upgrade path.
 */
export function openDb(file: string, migrations: readonly string[] = MIGRATIONS): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    // busy_timeout first, so switching to WAL waits for a process that is mid-write instead of failing.
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA secure_delete = ON');
    if (file !== ':memory:') copyBeforeMigrating(db, file, migrations);
    migrate(db, migrations);
  } catch (err) {
    // Do not leave the file locked behind a failed open (a refused or failed migration).
    db.close();
    throw err;
  }
  return db;
}

export function schemaVersion(db: Db): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

/**
 * Before the first migration step that changes an existing database, write
 * backups/pre-migrate-v<from>.db next to it (VACUUM INTO), so an upgrade can be
 * undone with the restore command. A brand-new file has nothing to protect, an
 * existing copy (another process, an earlier start) is kept, and a copy that
 * cannot be written aborts the open with the data untouched (fail closed).
 * The folder is computed here, not imported from retention.ts (that would be a cycle).
 */
function copyBeforeMigrating(db: Db, file: string, migrations: readonly string[]): void {
  const from = schemaVersion(db);
  // `migrations.length` is only read once there is something to protect: the
  // migration-race test hooks that read to interleave a second process.
  if (from === 0 || from >= migrations.length) return;
  const dir = path.join(path.dirname(file), 'backups');
  const dest = path.join(dir, `pre-migrate-v${from}.db`);
  if (fs.existsSync(dest)) return;
  const tmp = `${dest}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(tmp, { force: true });
    vacuumInto(db, tmp);
    fs.renameSync(tmp, dest);
  } catch (err) {
    // Clean up the half-written copy, but never let the cleanup replace the real error. When
    // `backups` is a file, removing `backups/<name>.tmp` fails with ENOTDIR on Linux (Windows says
    // ENOENT, which `force` ignores), and that would hide why the copy could not be made.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best effort: the error below is the one that matters.
    }
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot write the pre-migration copy ${dest}; the database was not changed: ${why}`, { cause: err });
  }
}

/** Apply the migrations the file has not seen yet. */
function migrate(db: Db, migrations: readonly string[]): void {
  const tooNew = (found: number): Error =>
    new Error(`Database schema v${found} is newer than this app (v${migrations.length})`);
  const seen = schemaVersion(db);
  if (seen > migrations.length) throw tooNew(seen);
  for (let v = seen; v < migrations.length; v++) {
    tx(db, () => {
      // Look again now that we hold the write lock: a second process (the CLI
      // next to the server, say) may have applied this step while we waited,
      // and running a CREATE TABLE twice would crash it.
      const found = schemaVersion(db);
      if (found > migrations.length) throw tooNew(found);
      if (found > v) return;
      db.exec(migrations[v] as string);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/**
 * Run fn inside BEGIN IMMEDIATE ... COMMIT (ROLLBACK on throw). fn must be
 * synchronous: it is the only thing that makes check-then-write sequences such
 * as the overlap check atomic. Nested calls join the outer transaction.
 */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // the original error is the interesting one
    }
    throw err;
  }
}

function plain<T>(row: unknown): T {
  return { ...(row as object) } as T;
}

/** First row as a plain object, or undefined. */
export function one<T>(db: Db, sql: string, ...params: Param[]): T | undefined {
  const row = db.prepare(sql).get(...params);
  return row === undefined ? undefined : plain<T>(row);
}

/** All rows as plain objects. */
export function many<T>(db: Db, sql: string, ...params: Param[]): T[] {
  return db.prepare(sql).all(...params).map((r) => plain<T>(r));
}

/** Run a write statement. */
export function run(db: Db, sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
  const r = db.prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

/** SQLITE_CONSTRAINT_UNIQUE (2067) or SQLITE_CONSTRAINT_PRIMARYKEY (1555). */
export function isUniqueViolation(err: unknown): boolean {
  const code = (err as { errcode?: number } | null)?.errcode;
  return code === 2067 || code === 1555;
}

export function getMeta(db: Db, key: string): string | undefined {
  return one<{ value: string }>(db, 'SELECT value FROM meta WHERE key = ?', key)?.value;
}

export function setMeta(db: Db, key: string, value: string): void {
  run(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

/** Write a consistent, compacted copy of a live database to a new file (VACUUM INTO). */
export function vacuumInto(db: Db, file: string): void {
  db.prepare('VACUUM INTO ?').run(file);
}

/** Copy a database file that no process has open (used by restore for the pre-restore copy). */
export function vacuumFileInto(srcFile: string, destFile: string): void {
  const db = new DatabaseSync(srcFile);
  try {
    vacuumInto(db, destFile);
  } finally {
    db.close();
  }
}

/** PRAGMA integrity_check on a database file, plus its schema version. */
export function checkDbFile(file: string): { ok: boolean; detail: string; version: number } {
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    const detail = rows.map((r) => String(Object.values(r)[0])).join('; ');
    return { ok: rows.length === 1 && detail === 'ok', detail, version: schemaVersion(db) };
  } finally {
    db.close();
  }
}

export function countRows(
  db: Db,
  table:
    | 'users'
    | 'reservations'
    | 'reservation_series'
    | 'reservation_series_skips'
    | 'usage'
    | 'sessions'
    | 'fuel'
    | 'fuel_requests'
    | 'tickets'
    | 'odometer_explained'
    | 'damage_reports'
    | 'push_subscriptions',
): number {
  // Not 'stats_months': its marker rows (frozen = 0) are no stored month. retention.ts counts frozen rows itself.
  return one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
}
