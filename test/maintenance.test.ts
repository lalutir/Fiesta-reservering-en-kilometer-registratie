import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../src/config.ts';
import { MIGRATIONS, SCHEMA_VERSION, getMeta, many, one, openDb, run, schemaVersion, type Db } from '../src/db.ts';
import { createBackup, dbPath, restoreBackup, rotateBackups, startMaintenance, tick, type MaintCtx } from '../src/maintenance.ts';
import { backupDir, listBackups } from '../src/retention.ts';
import { makeClock, type TestClock } from './helpers.ts';

interface Env {
  dir: string;
  config: Config;
  db: Db;
  clock: TestClock;
  logs: Array<Record<string, unknown>>;
  ctx: MaintCtx;
}

/** A bare database + maintenance context without the HTTP app. */
function setup(tctx: TestContext, now = '2026-06-15T10:00:00.000Z', env: Record<string, string> = {}): Env {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-maint-'));
  const config = loadConfig({ DATA_DIR: dir, SCRYPT_N: '1024', ...env });
  const db = openDb(dbPath(dir));
  const clock = makeClock(now);
  const logs: Array<Record<string, unknown>> = [];
  const e: Env = { dir, config, db, clock, logs, ctx: { db, clock, config, log: (x) => logs.push(x) } };
  tctx.after(() => {
    try {
      e.db.close();
    } catch {
      // already closed by the test
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return e;
}

function addUser(db: Db, username: string): void {
  run(db, "INSERT INTO users (username, display_name, password_hash, role, created_at, updated_at) VALUES (?, ?, 'x', 'member', 'now', 'now')", username, username);
}

function addReservation(db: Db, start: string, end: string): void {
  addUser(db, `u${start}`);
  const id = one<{ id: number }>(db, 'SELECT MAX(id) AS id FROM users')?.id;
  run(db, "INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, created_at, updated_at) VALUES (?, ?, 'confirmed', ?, ?, 'now', 'now')", id!, id!, start, end);
}

const usernames = (db: Db): string[] => many<{ username: string }>(db, 'SELECT username FROM users ORDER BY id').map((r) => r.username);

test('createBackup writes car-<local date>.db via a temp file, with the live data in it', (tctx) => {
  // 22:30 UTC in June is 00:30 the next day in Amsterdam.
  const e = setup(tctx, '2026-06-15T22:30:00.000Z');
  addUser(e.db, 'anna');
  const b = createBackup(e.ctx);
  assert.equal(b.file, 'car-2026-06-16.db');
  assert.equal(b.path, path.join(e.dir, 'backups', 'car-2026-06-16.db'));
  assert.ok(b.size > 0);
  assert.deepEqual(fs.readdirSync(backupDir(e.dir)), ['car-2026-06-16.db'], 'no .tmp file is left behind');
  assert.equal(getMeta(e.db, 'last_backup_file'), 'car-2026-06-16.db');
  assert.equal(getMeta(e.db, 'last_backup_at'), '2026-06-15T22:30:00.000Z');
  assert.equal(e.logs.filter((l) => l['event'] === 'backup.created').length, 1);

  const copy = openDb(b.path);
  assert.deepEqual(usernames(copy), ['anna']);
  copy.close();

  // A second backup on the same day replaces the first with fresh data.
  addUser(e.db, 'ben');
  createBackup(e.ctx);
  const again = openDb(b.path);
  assert.deepEqual(usernames(again), ['anna', 'ben']);
  again.close();
  assert.equal(listBackups(backupDir(e.dir)).length, 1);
});

test('rotateBackups keeps the newest N by file-name date and touches nothing else', (tctx) => {
  const e = setup(tctx);
  const dir = backupDir(e.dir);
  fs.mkdirSync(dir, { recursive: true });
  for (let day = 1; day <= 20; day++) fs.writeFileSync(path.join(dir, `car-2026-05-${String(day).padStart(2, '0')}.db`), 'x');
  for (const other of ['notes.txt', 'car-2026-05-01.db.bak', 'pre-restore-20260101T000000Z.db', 'car-latest.db', 'xcar-2026-01-01.db']) {
    fs.writeFileSync(path.join(dir, other), 'keep me');
  }
  const deleted = rotateBackups(dir, 14);
  assert.deepEqual(deleted.sort(), [1, 2, 3, 4, 5, 6].map((d) => `car-2026-05-0${d}.db`));
  const left = fs.readdirSync(dir).sort();
  assert.equal(left.filter((f) => /^car-2026-05-\d\d\.db$/.test(f)).length, 14);
  assert.ok(left.includes('car-2026-05-07.db') && left.includes('car-2026-05-20.db'));
  for (const other of ['notes.txt', 'car-2026-05-01.db.bak', 'pre-restore-20260101T000000Z.db', 'car-latest.db', 'xcar-2026-01-01.db']) {
    assert.ok(left.includes(other), other);
  }
  assert.deepEqual(rotateBackups(dir, 14), [], 'nothing more to delete');
  assert.deepEqual(rotateBackups(path.join(e.dir, 'missing'), 14), []);
});

test('rotateBackups clears the temp file of a crashed backup, but not an in-flight one or a look-alike', (tctx) => {
  const e = setup(tctx);
  const dir = backupDir(e.dir);
  fs.mkdirSync(dir, { recursive: true });
  const crashed = path.join(dir, 'car-2026-06-01.db.tmp');
  const inFlight = path.join(dir, 'car-2026-06-02.db.tmp');
  const lookAlike = path.join(dir, 'notes.db.tmp');
  for (const f of [crashed, inFlight, lookAlike]) fs.writeFileSync(f, 'x');
  // The age check uses the real clock and the file's mtime.
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(crashed, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(lookAlike, twoHoursAgo, twoHoursAgo);

  assert.deepEqual(rotateBackups(dir, 14), [], 'temp files are not counted as rotated backups');
  assert.equal(fs.existsSync(crashed), false, 'a leftover older than an hour is removed');
  assert.equal(fs.existsSync(inFlight), true, 'a backup that is still being written is left alone');
  assert.equal(fs.existsSync(lookAlike), true, 'only the app\'s own temp names are touched');
});

test('createBackup rotates according to BACKUP_KEEP_DAYS', (tctx) => {
  const e = setup(tctx, '2026-06-10T10:00:00.000Z', { BACKUP_KEEP_DAYS: '3' });
  for (let i = 0; i < 5; i++) {
    createBackup(e.ctx);
    e.clock.advance(24 * 3_600_000);
  }
  assert.deepEqual(listBackups(backupDir(e.dir)).map((b) => b.file), ['car-2026-06-14.db', 'car-2026-06-13.db', 'car-2026-06-12.db']);
});

test('restoreBackup brings back the backed-up data and keeps a copy of what it replaced', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  const backup = createBackup(e.ctx);
  addUser(e.db, 'ben');
  e.db.close();

  const { preRestore } = restoreBackup(e.config, backup.path, e.clock.now());
  assert.ok(preRestore && fs.existsSync(preRestore));
  assert.match(path.basename(preRestore), /^pre-restore-20260615T100000Z\.db$/);
  assert.equal(fs.existsSync(`${dbPath(e.dir)}-wal`), false);
  assert.equal(fs.existsSync(`${dbPath(e.dir)}-shm`), false);
  assert.equal(fs.existsSync(`${dbPath(e.dir)}.restore.tmp`), false);

  const restored = openDb(dbPath(e.dir));
  assert.deepEqual(usernames(restored), ['anna']);
  assert.equal(one<{ integrity_check: string }>(restored, 'PRAGMA integrity_check')?.integrity_check, 'ok');
  restored.close();
  const before = openDb(preRestore);
  assert.deepEqual(usernames(before), ['anna', 'ben'], 'the pre-restore copy has the data that was replaced');
  before.close();
  assert.equal(listBackups(backupDir(e.dir)).length, 1, 'pre-restore copies are not mistaken for rotating backups');
});

test('a backup carries the traffic tickets, and a restore brings back exactly those', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  const anna = one<{ id: number }>(e.db, 'SELECT id FROM users')!.id;
  const addTicket = (at: string, cents: number | null, reason: string): void => {
    run(e.db, 'INSERT INTO tickets (at_utc, amount_cents, reason, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', at, cents, reason, anna, 'now', 'now');
  };
  const tickets = (db: Db): unknown[] =>
    many<{ at_utc: string; amount_cents: number | null; reason: string; created_by: number }>(db, 'SELECT at_utc, amount_cents, reason, created_by FROM tickets ORDER BY id').map((r) => ({ ...r }));
  addTicket('2026-06-10T08:30:00.000Z', 7_500, 'Speeding');
  addTicket('2026-06-11T09:00:00.000Z', null, '');
  const kept = tickets(e.db);
  const backup = createBackup(e.ctx);

  run(e.db, 'DELETE FROM tickets');
  addTicket('2026-06-12T10:00:00.000Z', 100, 'entered after the backup');
  e.db.close();

  restoreBackup(e.config, backup.path, e.clock.now());
  const restored = openDb(dbPath(e.dir));
  assert.deepEqual(tickets(restored), kept, 'the tickets of the backup are back, the later one is gone');
  assert.equal(schemaVersion(restored), SCHEMA_VERSION);
  restored.close();
});

test('restoreBackup refuses missing, corrupt and too-new backups and leaves the live database alone', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  e.db.close();
  const corrupt = path.join(e.dir, 'corrupt.db');
  fs.writeFileSync(corrupt, 'this is definitely not a sqlite database '.repeat(50));
  const future = path.join(e.dir, 'future.db');
  const f = openDb(future);
  f.exec('PRAGMA user_version = 99');
  f.close();

  assert.throws(() => restoreBackup(e.config, path.join(e.dir, 'nope.db'), e.clock.now()), /not found/);
  assert.throws(() => restoreBackup(e.config, corrupt, e.clock.now()));
  assert.throws(() => restoreBackup(e.config, future, e.clock.now()), /schema version 99/);
  const still = openDb(dbPath(e.dir));
  assert.deepEqual(usernames(still), ['anna']);
  still.close();
  assert.equal(fs.existsSync(backupDir(e.dir)), false, 'no pre-restore copy is made when the restore is refused');
});

test('restoreBackup works on a fresh data dir with nothing to replace', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  const backup = createBackup(e.ctx);
  e.db.close();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'car-fresh-'));
  tctx.after(() => fs.rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const { preRestore } = restoreBackup({ ...e.config, dataDir: empty }, backup.path, e.clock.now());
  assert.equal(preRestore, undefined);
  const db = openDb(dbPath(empty));
  assert.deepEqual(usernames(db), ['anna']);
  db.close();
});

test('tick purges and backs up once per local day', (tctx) => {
  const e = setup(tctx, '2026-06-15T10:00:00.000Z');
  addReservation(e.db, '2025-01-01T08:00:00.000Z', '2025-01-01T10:00:00.000Z'); // far older than six months
  addReservation(e.db, '2026-06-20T08:00:00.000Z', '2026-06-20T10:00:00.000Z');
  const purges = () => e.logs.filter((l) => l['event'] === 'retention.purge').length;

  assert.equal(tick(e.ctx), true);
  assert.equal(purges(), 1);
  const log = e.logs.find((l) => l['event'] === 'retention.purge');
  assert.equal(log?.['reservations'], 1, 'the deleted-row count is logged');
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-06-15');
  assert.deepEqual(listBackups(backupDir(e.dir)).map((b) => b.file), ['car-2026-06-15.db']);
  const copy = openDb(path.join(backupDir(e.dir), 'car-2026-06-15.db'));
  assert.equal(one<{ n: number }>(copy, 'SELECT COUNT(*) AS n FROM reservations')?.n, 1, 'the backup is taken after the purge');
  copy.close();

  e.clock.advance(3_600_000);
  assert.equal(tick(e.ctx), false);
  e.clock.advance(10 * 3_600_000); // now 21:00 UTC, which is 23:00 in Amsterdam
  assert.equal(tick(e.ctx), false, 'still the same local day');
  e.clock.advance(3_600_000); // 22:00 UTC is midnight in Amsterdam in June
  assert.equal(tick(e.ctx), true, 'a new local day');
  assert.equal(purges(), 2);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-06-16');
  assert.equal(listBackups(backupDir(e.dir)).length, 2);
});

test('tick follows local days across the spring-forward and fall-back days', (tctx) => {
  const e = setup(tctx, '2026-03-28T23:30:00.000Z'); // 00:30 on 29 March, the short day
  assert.equal(tick(e.ctx), true);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-03-29');
  e.clock.set('2026-03-29T21:59:00.000Z'); // 23:59 CEST, still the 29th
  assert.equal(tick(e.ctx), false);
  e.clock.set('2026-03-29T22:00:00.000Z'); // 00:00 CEST on the 30th
  assert.equal(tick(e.ctx), true);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-03-30');

  e.clock.set('2026-10-24T22:30:00.000Z'); // 00:30 CEST on 25 October, the long day
  assert.equal(tick(e.ctx), true);
  e.clock.set('2026-10-25T01:30:00.000Z'); // 02:30 CET, the repeated hour
  assert.equal(tick(e.ctx), false);
  e.clock.set('2026-10-25T22:59:00.000Z'); // 23:59 CET
  assert.equal(tick(e.ctx), false);
  e.clock.set('2026-10-25T23:00:00.000Z'); // 00:00 CET on the 26th
  assert.equal(tick(e.ctx), true);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-10-26');
});

test('tick never touches current or future data', (tctx) => {
  const e = setup(tctx);
  addReservation(e.db, '2026-06-15T08:00:00.000Z', '2026-06-15T12:00:00.000Z');
  addReservation(e.db, '2026-12-01T08:00:00.000Z', '2026-12-01T10:00:00.000Z');
  tick(e.ctx);
  assert.equal(one<{ n: number }>(e.db, 'SELECT COUNT(*) AS n FROM reservations')?.n, 2);
});

test('a failed tick is logged, leaves the day unmarked and retries on the next tick', (tctx) => {
  const e = setup(tctx);
  fs.writeFileSync(backupDir(e.dir), 'a file where the backup directory should be');
  assert.equal(tick(e.ctx), false);
  assert.ok(e.logs.some((l) => l['event'] === 'maintenance.error'));
  assert.equal(getMeta(e.db, 'last_maintenance_day'), undefined);
  fs.rmSync(backupDir(e.dir));
  e.clock.advance(30 * 60_000);
  assert.equal(tick(e.ctx), true);
});

test('startMaintenance purges on startup and backs up only if there is no backup for today', (tctx) => {
  const e = setup(tctx);
  addReservation(e.db, '2025-01-01T08:00:00.000Z', '2025-01-01T10:00:00.000Z');
  const backups = () => e.logs.filter((l) => l['event'] === 'backup.created').length;

  const first = startMaintenance(e.ctx);
  first.stop();
  assert.equal(one<{ n: number }>(e.db, 'SELECT COUNT(*) AS n FROM reservations')?.n, 0, 'purged at startup');
  assert.equal(backups(), 1);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-06-15');

  const restart = startMaintenance(e.ctx);
  restart.stop();
  assert.equal(backups(), 1, 'a restart on the same day does not pile up backups');
  assert.equal(e.logs.filter((l) => l['event'] === 'retention.purge').length, 2, 'but it still purges');

  e.clock.advance(24 * 3_600_000);
  startMaintenance(e.ctx).stop();
  assert.equal(backups(), 2, 'a new day gets a new backup');
});

test('startMaintenance keeps the process free to exit (the timer is unref-ed) and can be stopped', (tctx) => {
  const e = setup(tctx);
  const handle = startMaintenance(e.ctx);
  assert.equal(typeof handle.stop, 'function');
  handle.stop();
  handle.stop();
});

/** A standing weekly reservation straight into the table (bypassing the API): `weekdays` is the bit mask, bit 0 = Monday. */
function addSeries(e: Env, username: string, weekdays: number, firstDate: string): number {
  addUser(e.db, username);
  const userId = one<{ id: number }>(e.db, 'SELECT id FROM users WHERE username = ?', username)?.id as number;
  const now = e.clock.now().toISOString();
  return run(
    e.db,
    `INSERT INTO reservation_series (user_id, weekdays, interval_weeks, start_time, end_time, first_date, anchor_date, end_date, note, created_at, updated_at)
     VALUES (?, ?, 1, '10:00', '12:00', ?, ?, NULL, '', ?, ?)`,
    userId,
    weekdays,
    firstDate,
    firstDate,
    now,
    now,
  ).lastInsertRowid;
}

const bookedOf = (db: Db, seriesId: number): number => one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM reservations WHERE series_id = ?', seriesId)?.n ?? 0;

test('start-up books the dates of a standing reservation before it takes the backup of the day, so the backup has them, and does not wait for the daily gate', (tctx) => {
  const e = setup(tctx);
  const series = addSeries(e, 'anna', 1, '2026-06-15');
  assert.equal(bookedOf(e.db, series), 0, 'a series row with nothing booked yet, as after a restore or a long stop');

  startMaintenance(e.ctx).stop();
  const booked = bookedOf(e.db, series);
  assert.ok(booked > 20, `about half a year of Mondays: ${booked}`);
  const line = e.logs.find((l) => l['event'] === 'series.extended');
  assert.equal(line?.['booked'], booked, 'and it says so');
  assert.equal(line?.['failed'], 0);
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-06-15');
  const copy = openDb(path.join(backupDir(e.dir), 'car-2026-06-15.db'));
  try {
    assert.equal(bookedOf(copy, series), booked, 'the backup of the day was taken after the top-up: it holds the new bookings');
  } finally {
    copy.close();
  }

  // A restart on the same day, the daily work being done: the top-up still looks, finds nothing to do, and says nothing.
  const logs = e.logs.length;
  startMaintenance(e.ctx).stop();
  assert.equal(bookedOf(e.db, series), booked);
  assert.equal(e.logs.slice(logs).some((l) => l['event'] === 'series.extended'), false);
});

test('a top-up that fails at start-up is logged and never stops the purge or the backup of the day', (tctx) => {
  const e = setup(tctx);
  const broken = addSeries(e, 'anna', 1, '2026-06-15');
  const fine = addSeries(e, 'ben', 2, '2026-06-16');
  // Every booking for the first series is refused by the database; the other series is not affected.
  e.db.exec(`CREATE TRIGGER no_bookings BEFORE INSERT ON reservations WHEN NEW.series_id = ${broken} BEGIN SELECT RAISE(ABORT, 'no'); END`);

  assert.doesNotThrow(() => startMaintenance(e.ctx).stop());
  assert.equal(bookedOf(e.db, broken), 0);
  assert.ok(bookedOf(e.db, fine) > 20, 'the other series was topped up');
  assert.deepEqual({ ...e.logs.find((l) => l['event'] === 'series.extend_failed') }, { event: 'series.extend_failed', id: broken, error: 'Error' });
  assert.equal((e.logs.find((l) => l['event'] === 'series.extended') as Record<string, unknown>)['failed'], 1);
  assert.ok(e.logs.some((l) => l['event'] === 'backup.created'), 'the backup was taken');
  assert.equal(getMeta(e.db, 'last_maintenance_day'), '2026-06-15', 'and so was the daily purge');

  // Half an hour later the tick tries again; once the fault is gone the dates come in.
  e.db.exec('DROP TRIGGER no_bookings');
  e.clock.advance(30 * 60_000);
  tick(e.ctx);
  assert.ok(bookedOf(e.db, broken) > 20, 'the next tick books what start-up could not');
});

test('a backup taken at schema v1 restores, and the app then upgrades it to the current version with the data intact', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // Build what the previous release wrote: a v1 file with a user, a reservation and a drive without readings.
  const v1File = path.join(e.dir, 'old-v1.db');
  const old = openDb(v1File, MIGRATIONS.slice(0, 1));
  addReservation(old, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 1, 'now', 'now')");
  assert.equal(schemaVersion(old), 1);
  old.close();

  restoreBackup(e.config, v1File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.equal(many(upgraded, 'SELECT id FROM reservations').length, 1);
  assert.deepEqual(many(upgraded, 'SELECT status, odometer_start, km_for, km_user_id FROM usage'), [
    { status: 'completed', odometer_start: null, km_for: 'self', km_user_id: null },
  ]);
  assert.ok(fs.existsSync(path.join(backupDir(e.dir), 'pre-migrate-v1.db')), 'the upgrade left its own copy');
  upgraded.close();
});

test('a backup taken at schema v3 restores, and the app then upgrades it to the current version with the data intact', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before tickets wrote: a v3 file with a reservation, a drive for someone else and a fill-up.
  const v3File = path.join(e.dir, 'old-v3.db');
  const old = openDb(v3File, MIGRATIONS.slice(0, 3));
  addReservation(old, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, km_for, note, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 'together', 'groceries', 1, 'now', 'now')");
  run(old, "INSERT INTO fuel (user_id, at_utc, millilitres, total_cents, created_by, created_at, updated_at) VALUES (1, '2026-06-14T11:00:00.000Z', 40000, 6000, 1, 'now', 'now')");
  assert.equal(schemaVersion(old), 3);
  old.close();

  restoreBackup(e.config, v3File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.equal(many(upgraded, 'SELECT id FROM reservations').length, 1);
  assert.deepEqual(many(upgraded, 'SELECT km_for, note FROM usage'), [{ km_for: 'together', note: 'groceries' }]);
  assert.deepEqual(many(upgraded, 'SELECT total_cents FROM fuel'), [{ total_cents: 6000 }]);
  assert.deepEqual(many(upgraded, 'SELECT id FROM tickets'), [], 'the tickets table is there and empty');
  assert.ok(fs.existsSync(path.join(backupDir(e.dir), 'pre-migrate-v3.db')), 'the upgrade left its own copy');
  upgraded.close();
});

test('a backup taken at schema v4 restores, and the app then upgrades it to v5 with the data intact and a legacy fill-up still without a reading', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the kilometre check wrote: a v4 file with a drive, a fill-up and a ticket.
  const v4File = path.join(e.dir, 'old-v4.db');
  const old = openDb(v4File, MIGRATIONS.slice(0, 4));
  addReservation(old, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO fuel (user_id, at_utc, millilitres, total_cents, created_by, created_at, updated_at) VALUES (1, '2026-06-14T11:00:00.000Z', 40000, 6000, 1, 'now', 'now')");
  run(old, "INSERT INTO tickets (at_utc, created_by, created_at, updated_at) VALUES ('2026-06-14T09:00:00.000Z', 1, 'now', 'now')");
  assert.equal(schemaVersion(old), 4);
  old.close();

  restoreBackup(e.config, v4File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT odometer_start, odometer_end FROM usage'), [{ odometer_start: 100, odometer_end: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT total_cents, odometer FROM fuel'), [{ total_cents: 6000, odometer: null }]);
  assert.equal(many(upgraded, 'SELECT id FROM tickets').length, 1);
  assert.deepEqual(many(upgraded, 'SELECT id FROM odometer_explained'), [], 'nothing is explained automatically');
  assert.ok(fs.existsSync(path.join(backupDir(e.dir), 'pre-migrate-v4.db')), 'the upgrade left its own copy');
  upgraded.close();
});

test('a backup taken at schema v5 restores, and the app then upgrades it to v6 with the data intact, "not set" for the APK and no damage reports', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the Car tab wrote: a v5 file with a drive, a fill-up with its reading and an explanation.
  const v5File = path.join(e.dir, 'old-v5.db');
  const old = openDb(v5File, MIGRATIONS.slice(0, 5));
  addReservation(old, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO fuel (user_id, at_utc, millilitres, total_cents, odometer, created_by, created_at, updated_at) VALUES (1, '2026-06-14T11:00:00.000Z', 40000, 6000, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO odometer_explained (item_key, prev_at, note, created_by, created_at, updated_at) VALUES ('k', '2026-06-14T10:00:00.000Z', 'an outsider drove', 1, 'now', 'now')");
  assert.equal(schemaVersion(old), 5);
  old.close();

  restoreBackup(e.config, v5File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT odometer_start, odometer_end FROM usage'), [{ odometer_start: 100, odometer_end: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT total_cents, odometer FROM fuel'), [{ total_cents: 6000, odometer: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT item_key FROM odometer_explained'), [{ item_key: 'k' }]);
  assert.deepEqual(many(upgraded, 'SELECT id FROM damage_reports'), [], 'the damage table is there and empty');
  assert.deepEqual(many(upgraded, 'SELECT id FROM car_apk'), [], 'no APK row: not set');
  assert.ok(fs.existsSync(path.join(backupDir(e.dir), 'pre-migrate-v5.db')), 'the upgrade left its own copy');
  upgraded.close();
});

test('a backup taken at schema v6 restores, and the app then upgrades it to v7 with the data intact and the two statistics tables empty', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the statistics wrote: a v6 file with a drive, a fill-up, a damage report and the APK date.
  const v6File = path.join(e.dir, 'old-v6.db');
  const old = openDb(v6File, MIGRATIONS.slice(0, 6));
  addUser(old, 'anna');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO fuel (user_id, at_utc, millilitres, total_cents, odometer, created_by, created_at, updated_at) VALUES (1, '2026-06-14T11:00:00.000Z', 40000, 6000, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO damage_reports (noticed_on, noticed_by, reported_by, description, location, created_at, updated_at) VALUES ('2026-06-10', NULL, 1, 'A dent in the door', 'left', 'now', 'now')");
  run(old, "INSERT INTO car_apk (id, expires_on, updated_by, updated_at) VALUES (1, '2027-03-01', 1, '2026-06-15T09:00:00.000Z')");
  assert.equal(schemaVersion(old), 6);
  old.close();

  restoreBackup(e.config, v6File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT odometer_start, odometer_end FROM usage'), [{ odometer_start: 100, odometer_end: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT total_cents, odometer FROM fuel'), [{ total_cents: 6000, odometer: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT noticed_on, location FROM damage_reports'), [{ noticed_on: '2026-06-10', location: 'left' }]);
  assert.deepEqual(many(upgraded, 'SELECT expires_on FROM car_apk'), [{ expires_on: '2027-03-01' }]);
  assert.deepEqual(many(upgraded, 'SELECT month FROM stats_months'), [], 'no month is stored until the first purge');
  assert.deepEqual(many(upgraded, 'SELECT month FROM stats_totals'), []);
  const copy = path.join(backupDir(e.dir), 'pre-migrate-v6.db');
  assert.ok(fs.existsSync(copy), 'the upgrade left its own copy');
  upgraded.close();
  // The copy is the v6 file as it was: it has neither new table.
  const before = openDb(copy, MIGRATIONS.slice(0, 6));
  assert.equal(schemaVersion(before), 6);
  assert.deepEqual(many(before, "SELECT name FROM sqlite_master WHERE name LIKE 'stats_%'"), []);
  before.close();
});

test('a backup taken at schema v7 restores, and the app then upgrades it to v8 with the data intact and the token and feed tables empty', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the tokens wrote: a v7 file with a drive and a stored statistics month.
  const v7File = path.join(e.dir, 'old-v7.db');
  const old = openDb(v7File, MIGRATIONS.slice(0, 7));
  addUser(old, 'anna');
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO stats_months (month, complete, frozen) VALUES ('2025-11', 0, 1)");
  assert.equal(schemaVersion(old), 7);
  old.close();

  restoreBackup(e.config, v7File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT odometer_start, odometer_end FROM usage'), [{ odometer_start: 100, odometer_end: 160 }]);
  assert.deepEqual(many(upgraded, 'SELECT month FROM stats_months'), [{ month: '2025-11' }]);
  assert.deepEqual(many(upgraded, 'SELECT id FROM api_tokens'), [], 'nobody has a token after the upgrade');
  assert.deepEqual(many(upgraded, 'SELECT user_id FROM calendar_feeds'), []);
  const copy = path.join(backupDir(e.dir), 'pre-migrate-v7.db');
  assert.ok(fs.existsSync(copy), 'the upgrade left its own copy');
  upgraded.close();
  const before = openDb(copy, MIGRATIONS.slice(0, 7));
  assert.equal(schemaVersion(before), 7);
  assert.deepEqual(many(before, "SELECT name FROM sqlite_master WHERE name IN ('api_tokens', 'calendar_feeds')"), []);
  before.close();
});

test('a backup taken at schema v8 restores, and the app then upgrades it to v9 with the data intact, every reservation a one-off and the series tables empty', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the standing reservations wrote: a v8 file with a reservation, a drive and a token.
  const v8File = path.join(e.dir, 'old-v8.db');
  const old = openDb(v8File, MIGRATIONS.slice(0, 8));
  addUser(old, 'anna');
  run(old, "INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, note, created_at, updated_at) VALUES (1, 1, 'confirmed', '2026-06-20T08:00:00.000Z', '2026-06-20T10:00:00.000Z', 'groceries', 'now', 'now')");
  run(old, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, odometer_end, created_by, created_at, updated_at) VALUES (1, '2026-06-14T08:00:00.000Z', '2026-06-14T10:00:00.000Z', 100, 160, 1, 'now', 'now')");
  run(old, "INSERT INTO api_tokens (user_id, name, token_hash, created_at) VALUES (1, 'x', ?, '2026-06-15T09:00:00.000Z')", 'a'.repeat(64));
  assert.equal(schemaVersion(old), 8);
  old.close();

  restoreBackup(e.config, v8File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT note, series_id, series_date, series_edited FROM reservations'), [{ note: 'groceries', series_id: null, series_date: null, series_edited: 0 }]);
  assert.deepEqual(many(upgraded, 'SELECT odometer_start, odometer_end FROM usage'), [{ odometer_start: 100, odometer_end: 160 }]);
  assert.equal(many(upgraded, 'SELECT id FROM api_tokens').length, 1, 'the token of the backup is still there');
  assert.deepEqual(many(upgraded, 'SELECT id FROM reservation_series'), [], 'nobody has a series after the upgrade');
  assert.deepEqual(many(upgraded, 'SELECT series_id FROM reservation_series_skips'), []);
  const copy = path.join(backupDir(e.dir), 'pre-migrate-v8.db');
  assert.ok(fs.existsSync(copy), 'the upgrade left its own copy');
  upgraded.close();
  const before = openDb(copy, MIGRATIONS.slice(0, 8));
  assert.equal(schemaVersion(before), 8);
  assert.deepEqual(many(before, "SELECT name FROM sqlite_master WHERE name IN ('reservation_series', 'reservation_series_skips')"), []);
  before.close();
});

test('a backup taken at schema v9 restores, and the app then upgrades it to v10 with a standing reservation, its occurrence and its skip intact and no claim anywhere', (tctx) => {
  const e = setup(tctx);
  e.db.close();
  // What the release before the claims wrote: a v9 file with a standing reservation, one occurrence and one cancelled date.
  const v9File = path.join(e.dir, 'old-v9.db');
  const old = openDb(v9File, MIGRATIONS.slice(0, 9));
  addUser(old, 'anna');
  run(old, "INSERT INTO reservation_series (user_id, weekdays, interval_weeks, start_time, end_time, first_date, anchor_date, note, created_at, updated_at) VALUES (1, 64, 1, '10:00', '12:00', '2026-06-21', '2026-06-21', 'sunday', '2026-06-15T09:00:00.000Z', '2026-06-15T09:00:00.000Z')");
  run(old, "INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, note, series_id, series_date, created_at, updated_at) VALUES (1, 1, 'confirmed', '2026-06-21T08:00:00.000Z', '2026-06-21T10:00:00.000Z', 'sunday', 1, '2026-06-21', '2026-06-15T09:00:00.000Z', '2026-06-15T09:00:00.000Z')");
  run(old, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (1, '2026-06-28', 'cancelled', 1, '2026-06-15T09:00:00.000Z')");
  assert.equal(schemaVersion(old), 9);
  old.close();

  restoreBackup(e.config, v9File, e.clock.now());
  const upgraded = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(upgraded), SCHEMA_VERSION);
  assert.deepEqual(many(upgraded, 'SELECT note, series_id, series_date, claim_holder_id FROM reservations'), [{ note: 'sunday', series_id: 1, series_date: '2026-06-21', claim_holder_id: null }]);
  assert.deepEqual(many(upgraded, 'SELECT series_date, reason FROM reservation_series_skips'), [{ series_date: '2026-06-28', reason: 'cancelled' }]);
  const copy = path.join(backupDir(e.dir), 'pre-migrate-v9.db');
  assert.ok(fs.existsSync(copy), 'the upgrade left its own copy');
  upgraded.close();
  const before = openDb(copy, MIGRATIONS.slice(0, 9));
  assert.equal(schemaVersion(before), 9);
  assert.ok(!many<{ name: string }>(before, 'PRAGMA table_info(reservations)').some((c) => c.name === 'claim_holder_id'));
  before.close();
});

test('a backup holds the token digests and the feed secrets, and a restore brings back the tokens and links it was taken with', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  run(e.db, "INSERT INTO api_tokens (user_id, name, token_hash, created_at) VALUES (1, 'Home Assistant', ?, '2026-06-15T09:00:00.000Z')", 'a'.repeat(64));
  run(e.db, "INSERT INTO calendar_feeds (user_id, secret, secret_hash, created_at) VALUES (1, ?, ?, '2026-06-15T09:00:00.000Z')", 'F'.repeat(43), 'b'.repeat(64));
  const backup = createBackup(e.ctx);
  run(e.db, 'DELETE FROM api_tokens');
  run(e.db, 'DELETE FROM calendar_feeds');
  e.db.close();

  restoreBackup(e.config, backup.path, e.clock.now());
  const restored = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(restored), SCHEMA_VERSION);
  assert.deepEqual(many(restored, 'SELECT name, token_hash FROM api_tokens'), [{ name: 'Home Assistant', token_hash: 'a'.repeat(64) }], 'an old token works again after a restore');
  assert.deepEqual(many(restored, 'SELECT secret FROM calendar_feeds'), [{ secret: 'F'.repeat(43) }], 'the feed secret is in the backup in plain text');
  restored.close();
});

test('a backup of v7 carries the stored monthly totals and the two baseline keys, and a restore brings back exactly those', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  run(e.db, 'INSERT INTO stats_months (month, complete, frozen) VALUES (?, ?, ?)', '2025-11', 0, 1);
  run(e.db, 'INSERT INTO stats_months (month, complete, frozen) VALUES (?, ?, ?)', '2026-06', 0, 0);
  run(e.db, 'INSERT INTO stats_totals (month, user_id, trips, km, paid_cents, share_cents) VALUES (?, ?, ?, ?, ?, ?)', '2025-11', 1, 4, 120, 5000, 2500);
  run(e.db, 'INSERT INTO stats_totals (month, user_id, together_km, unaccounted_km) VALUES (?, ?, ?, ?)', '2025-11', 0, 30, 5);
  run(e.db, "INSERT INTO meta (key, value) VALUES ('stats_first_month', '2025-01'), ('stats_legacy_through', '2025-12')");
  const backup = createBackup(e.ctx);
  run(e.db, 'DELETE FROM stats_months'); // the totals go with their month
  run(e.db, "DELETE FROM meta WHERE key LIKE 'stats_%'");
  assert.deepEqual(many(e.db, 'SELECT month FROM stats_totals'), []);
  e.db.close();

  restoreBackup(e.config, backup.path, e.clock.now());
  const restored = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(restored), SCHEMA_VERSION);
  assert.deepEqual(many(restored, 'SELECT month, complete, frozen FROM stats_months ORDER BY month'), [
    { month: '2025-11', complete: 0, frozen: 1 },
    { month: '2026-06', complete: 0, frozen: 0 },
  ]);
  assert.deepEqual(many(restored, 'SELECT month, user_id, trips, km, together_km, paid_cents, share_cents, unaccounted_km FROM stats_totals ORDER BY user_id'), [
    { month: '2025-11', user_id: 0, trips: 0, km: 0, together_km: 30, paid_cents: 0, share_cents: 0, unaccounted_km: 5 },
    { month: '2025-11', user_id: 1, trips: 4, km: 120, together_km: 0, paid_cents: 5000, share_cents: 2500, unaccounted_km: 0 },
  ]);
  assert.equal(getMeta(restored, 'stats_first_month'), '2025-01');
  assert.equal(getMeta(restored, 'stats_legacy_through'), '2025-12');
  restored.close();
});

test('a backup of the current version (drafts, fuel, odometer explanations, damage reports, the APK date) restores as it was', (tctx) => {
  const e = setup(tctx);
  addUser(e.db, 'anna');
  run(e.db, "INSERT INTO damage_reports (noticed_on, noticed_by, reported_by, description, location, created_at, updated_at) VALUES ('2026-06-10', NULL, 1, 'A dent in the door', 'left', 'now', 'now')");
  run(e.db, "INSERT INTO car_apk (id, expires_on, updated_by, updated_at) VALUES (1, '2027-03-01', 1, '2026-06-15T09:00:00.000Z')");
  run(e.db, "INSERT INTO usage (user_id, start_utc, end_utc, odometer_start, status, created_by, created_at, updated_at) VALUES (1, '2026-06-15T09:00:00.000Z', '2026-06-15T09:00:00.000Z', 500, 'draft', 1, 'now', 'now')");
  run(e.db, "INSERT INTO fuel (user_id, at_utc, millilitres, total_cents, odometer, created_by, created_at, updated_at) VALUES (1, '2026-06-15T09:30:00.000Z', 40000, 6000, 512, 1, 'now', 'now')");
  run(e.db, "INSERT INTO odometer_explained (item_key, prev_at, note, created_by, created_at, updated_at) VALUES ('k', '2026-06-15T09:00:00.000Z', 'an outsider drove', 1, 'now', 'now')");
  const backup = createBackup(e.ctx);
  run(e.db, 'DELETE FROM fuel');
  run(e.db, 'DELETE FROM usage');
  run(e.db, 'DELETE FROM odometer_explained');
  run(e.db, 'DELETE FROM damage_reports');
  run(e.db, 'DELETE FROM car_apk');
  e.db.close();

  restoreBackup(e.config, backup.path, e.clock.now());
  const restored = openDb(dbPath(e.dir));
  assert.equal(schemaVersion(restored), SCHEMA_VERSION);
  assert.deepEqual(many(restored, 'SELECT status, odometer_start, odometer_end FROM usage'), [{ status: 'draft', odometer_start: 500, odometer_end: null }]);
  assert.deepEqual(many(restored, 'SELECT total_cents, odometer FROM fuel'), [{ total_cents: 6000, odometer: 512 }], 'the fill-up reading comes back');
  assert.deepEqual(many(restored, 'SELECT item_key, note FROM odometer_explained'), [{ item_key: 'k', note: 'an outsider drove' }], 'the explanation comes back');
  assert.deepEqual(many(restored, 'SELECT noticed_on, noticed_by, location, status FROM damage_reports'), [{ noticed_on: '2026-06-10', noticed_by: null, location: 'left', status: 'open' }], 'the damage report comes back');
  assert.deepEqual(many(restored, 'SELECT id, expires_on FROM car_apk'), [{ id: 1, expires_on: '2027-03-01' }], 'the APK date comes back');
  restored.close();
});
