// Properties of claims on a slot held by a standing reservation, over seeded random sequences of everything that can
// touch them: standing reservations made, stopped and edited, ordinary bookings and moves and cancels, claims asked,
// approved, declined and withdrawn, the top-up, the purge, time passing and a person being deactivated. After EVERY step
// the same invariants must hold, whatever happened before:
//   1. never two confirmed reservations at the same time;
//   2. a date that was released has no reservation of its series (it is never booked again);
//   3. no open claim of an active person sits on a free slot (the central settle did its job);
//   4. a claim row has the shape the CHECK of migration 10 allows, and every release says who made it;
//   5. no foreign key is broken.
// The example tests in claims.test.ts and claims-edge.test.ts say what each rule is; this file looks for the combination
// nobody wrote an example for. The generator is aimed (claims are asked for slots of other people's occurrences) and the
// test fails when a run did not reach the interesting states, so it cannot go green by doing nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { many, one, run } from '../src/db.ts';
import { purge } from '../src/retention.ts';
import { extendSeries } from '../src/series.ts';
import { createHousehold, insertReservation, insertSeries, type Client, type Household } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A small deterministic random generator (mulberry32), so a failing seed can be replayed. */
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

/** Everything that must be true after every step, as one sentence per violation (empty when all is well). */
function violations(h: Household, label: string): string[] {
  const { db } = h.t;
  const out: string[] = [];
  const overlap = many(db, `SELECT a.id AS a, b.id AS b FROM reservations a JOIN reservations b ON a.id < b.id
      WHERE a.status = 'confirmed' AND b.status = 'confirmed' AND a.start_utc < b.end_utc AND b.start_utc < a.end_utc`);
  if (overlap.length > 0) out.push(`${label}: two confirmed reservations overlap ${JSON.stringify(overlap)}`);
  const ghost = many(db, `SELECT k.series_id, k.series_date FROM reservation_series_skips k
      JOIN reservations r ON r.series_id = k.series_id AND r.series_date = k.series_date WHERE k.reason = 'released'`);
  if (ghost.length > 0) out.push(`${label}: a released date has a reservation again ${JSON.stringify(ghost)}`);
  const nowIso = h.t.clock.now().toISOString();
  const unsettled = many(db, `SELECT c.id FROM reservations c JOIN users u ON u.id = c.user_id
      WHERE c.status = 'pending' AND c.claim_holder_id IS NOT NULL AND c.start_utc > ? AND u.active = 1
        AND NOT EXISTS (SELECT 1 FROM reservations x WHERE x.status = 'confirmed' AND x.id != c.id AND x.start_utc < c.end_utc AND c.start_utc < x.end_utc)`, nowIso);
  if (unsettled.length > 0) out.push(`${label}: an open claim of an active person sits on a free slot ${JSON.stringify(unsettled)}`);
  const shape = many(db, 'SELECT id FROM reservations WHERE claim_holder_id IS NOT NULL AND (claim_holder_id = user_id OR created_by != user_id OR series_id IS NOT NULL)');
  if (shape.length > 0) out.push(`${label}: a claim has a shape the migration forbids ${JSON.stringify(shape)}`);
  const anonymous = many(db, "SELECT series_id, series_date FROM reservation_series_skips WHERE reason = 'released' AND by_user_id IS NULL");
  if (anonymous.length > 0) out.push(`${label}: a release does not say who made it ${JSON.stringify(anonymous)}`);
  const broken = many(db, 'PRAGMA foreign_key_check');
  if (broken.length > 0) out.push(`${label}: a foreign key is broken ${JSON.stringify(broken)}`);
  return out;
}

interface Tally {
  claimsMade: number;
  approved: number;
  declined: number;
  released: number;
}

/** One seeded run of `steps` random operations; returns every violation found and what the run reached. */
async function play(seed: number, steps: number): Promise<{ found: string[]; tally: Tally }> {
  const r = rng(seed * 7919);
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
  const h = await createHousehold();
  const tally: Tally = { claimsMade: 0, approved: 0, declined: 0, released: 0 };
  const found: string[] = [];
  try {
    const people: Client[] = [h.anna, h.ben, h.carla];
    const ownerOf = (id: number): Client => people.find((p) => p.id === id) ?? h.admin;
    const nowMs = (): number => h.t.clock.now().getTime();
    const slot = (): { start: string; end: string } => {
      const base = nowMs() + (1 + Math.floor(r() * 24)) * DAY + Math.floor(r() * 12) * HOUR;
      return { start: new Date(base).toISOString(), end: new Date(base + (1 + Math.floor(r() * 5)) * HOUR).toISOString() };
    };
    /** A slot that overlaps somebody else's future occurrence, sometimes only partly, sometimes running past it. */
    const aimed = (who: Client): { start: string; end: string } | null => {
      const occ = many<{ start_utc: string; end_utc: string }>(h.t.db, "SELECT start_utc, end_utc FROM reservations WHERE status = 'confirmed' AND series_id IS NOT NULL AND user_id != ? AND start_utc > ?", who.id, h.t.clock.now().toISOString());
      if (occ.length === 0) return null;
      const o = pick(occ);
      const a = Date.parse(o.start_utc) + (r() < 0.5 ? 0 : HOUR * Math.floor(r() * 2));
      const b = Math.min(Date.parse(o.end_utc), a + HOUR * (1 + Math.floor(r() * 2)));
      const e = r() < 0.2 ? Date.parse(o.end_utc) + HOUR : b > a ? b : a + HOUR;
      return { start: new Date(a).toISOString(), end: new Date(e).toISOString() };
    };
    const dayFrom = (days: number): string => new Date(nowMs() + days * DAY).toISOString().slice(0, 10);

    for (let step = 0; step < steps; step++) {
      const op = pick(['series', 'series', 'series', 'book', 'book', 'claim', 'claim', 'claim', 'answer', 'answer', 'answer', 'withdraw', 'cancelOccurrence', 'cancelBooking', 'moveBooking', 'stopSeries', 'editSeries', 'topUp', 'tick', 'purge', 'deactivate'] as const);
      const who = pick(people);
      try {
        if (op === 'series') {
          const weekdays = [Math.floor(r() * 7), Math.floor(r() * 7)].filter((v, i, a) => a.indexOf(v) === i);
          await who.post('/api/series', { weekdays, intervalWeeks: 1 + Math.floor(r() * 2), startTime: pick(['08:00', '09:00', '10:00', '12:00']), endTime: pick(['11:00', '13:00', '15:00', '20:00']), firstDate: dayFrom(Math.floor(r() * 5)) });
        } else if (op === 'book') {
          await who.post('/api/reservations', r() < 0.4 ? (aimed(who) ?? slot()) : slot());
        } else if (op === 'claim') {
          const res = await who.post('/api/reservations', { ...(aimed(who) ?? slot()), claim: true });
          if (res.status === 201 && res.body.reservation.claim) tally.claimsMade++;
        } else if (op === 'answer') {
          const open = many<{ id: number; claim_holder_id: number }>(h.t.db, "SELECT id, claim_holder_id FROM reservations WHERE status = 'pending' AND claim_holder_id IS NOT NULL");
          if (open.length > 0) {
            const c = pick(open);
            const holder = ownerOf(c.claim_holder_id);
            if (r() < 0.7) {
              const res = await holder.post(`/api/reservations/${c.id}/approve`, {});
              if (res.status === 200) tally.approved++;
            } else {
              const res = await holder.post(`/api/reservations/${c.id}/decline`, {});
              if (res.status === 200) tally.declined++;
            }
          }
        } else if (op === 'withdraw') {
          const open = many<{ id: number; created_by: number }>(h.t.db, "SELECT id, created_by FROM reservations WHERE status = 'pending' AND claim_holder_id IS NOT NULL");
          if (open.length > 0) {
            const c = pick(open);
            await ownerOf(c.created_by).del(`/api/reservations/${c.id}`);
          }
        } else if (op === 'cancelOccurrence' || op === 'cancelBooking') {
          const rows = many<{ id: number; user_id: number }>(h.t.db, `SELECT id, user_id FROM reservations WHERE status = 'confirmed' AND series_id ${op === 'cancelOccurrence' ? 'IS NOT NULL' : 'IS NULL'}`);
          if (rows.length > 0) {
            const c = pick(rows);
            await ownerOf(c.user_id).del(`/api/reservations/${c.id}`);
          }
        } else if (op === 'moveBooking') {
          const rows = many<{ id: number; user_id: number }>(h.t.db, "SELECT id, user_id FROM reservations WHERE status = 'confirmed'");
          if (rows.length > 0) {
            const c = pick(rows);
            await ownerOf(c.user_id).patch(`/api/reservations/${c.id}`, slot());
          }
        } else if (op === 'stopSeries' || op === 'editSeries') {
          const rows = many<{ id: number; user_id: number }>(h.t.db, 'SELECT id, user_id FROM reservation_series WHERE end_date IS NULL');
          if (rows.length > 0) {
            const s = pick(rows);
            const from = dayFrom(Math.floor(r() * 10));
            if (op === 'stopSeries') await ownerOf(s.user_id).post(`/api/series/${s.id}/stop`, { from });
            else await ownerOf(s.user_id).patch(`/api/series/${s.id}`, { from, startTime: pick(['08:00', '11:00', '14:00']), endTime: pick(['09:30', '12:30', '17:00']) });
          }
        } else if (op === 'topUp') {
          extendSeries(h.t.ctx);
        } else if (op === 'tick') {
          h.t.clock.advance(Math.floor(r() * 20) * HOUR);
        } else if (op === 'purge') {
          purge(h.t.db, h.t.clock.now(), h.t.config.tz, h.t.ctx.log);
        } else if (r() < 0.15) {
          // A person is deactivated and, a moment later, comes back: what they held was cancelled meanwhile.
          await h.admin.patch(`/api/admin/users/${h.carla.id}`, { active: false });
          await h.admin.patch(`/api/admin/users/${h.carla.id}`, { active: true });
        }
      } catch (e) {
        found.push(`seed ${seed} step ${step} ${op}: threw ${(e as Error).message}`);
      }
      found.push(...violations(h, `seed ${seed} step ${step} ${op}`));
      if (found.length > 0) break;
    }
    tally.released = one<{ n: number }>(h.t.db, "SELECT COUNT(*) AS n FROM reservation_series_skips WHERE reason = 'released'")?.n ?? 0;
  } finally {
    await h.t.close();
  }
  return { found, tally };
}

test('over seeded random sequences of everything that touches a claim, the invariants hold after every single step', async () => {
  const total: Tally = { claimsMade: 0, approved: 0, declined: 0, released: 0 };
  for (let seed = 1; seed <= 10; seed++) {
    const { found, tally } = await play(seed, 80);
    assert.deepEqual(found.slice(0, 3), [], `seed ${seed} (replay it: play(${seed}, 80))`);
    for (const k of Object.keys(total) as Array<keyof Tally>) total[k] += tally[k];
  }
  // The runs must have reached the states the invariants are about, or a green run proves nothing.
  // (A run of the ten seeds makes about 70 claims, 21 approvals, 11 declines and 21 released dates.)
  assert.ok(total.claimsMade >= 30, `claims made: ${JSON.stringify(total)}`);
  assert.ok(total.approved >= 8, `approvals: ${JSON.stringify(total)}`);
  assert.ok(total.declined >= 3, `declines: ${JSON.stringify(total)}`);
  assert.ok(total.released >= 8, `released dates: ${JSON.stringify(total)}`);
});

test('the invariants of the property test do catch each kind of broken state (it can fail)', async () => {
  const h = await createHousehold();
  try {
    assert.deepEqual(violations(h, 'clean'), []);
    const now = h.t.clock.now().getTime();
    const at = (hours: number): string => new Date(now + hours * HOUR).toISOString();
    // 1. Two confirmed reservations at one time.
    const a = insertReservation(h.t, { userId: h.anna.id, start: at(30), end: at(32) });
    insertReservation(h.t, { userId: h.carla.id, start: at(31), end: at(33) });
    assert.ok(violations(h, 'x').some((v) => v.includes('overlap')));
    run(h.t.db, 'DELETE FROM reservations WHERE id != ?', a);
    assert.deepEqual(violations(h, 'x'), []);
    // 2. A released date with a reservation of its series.
    const series = insertSeries(h.t, { userId: h.ben.id, weekdays: 127, firstDate: '2026-07-01' });
    insertReservation(h.t, { userId: h.ben.id, start: at(60), end: at(62), seriesId: series, seriesDate: '2026-07-02' });
    run(h.t.db, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, '2026-07-02', 'released', ?, ?)", series, h.ben.id, at(0));
    assert.ok(violations(h, 'x').some((v) => v.includes('released date has a reservation')));
    run(h.t.db, 'DELETE FROM reservations WHERE series_id = ?', series);
    // 4a. A release that does not say who made it.
    run(h.t.db, "UPDATE reservation_series_skips SET by_user_id = NULL WHERE reason = 'released'");
    assert.ok(violations(h, 'x').some((v) => v.includes('does not say who')));
    run(h.t.db, "DELETE FROM reservation_series_skips WHERE reason = 'released'");
    // 3. An open claim of an active person on a free slot.
    const claim = insertReservation(h.t, { userId: h.carla.id, status: 'pending', start: at(100), end: at(102) });
    run(h.t.db, 'UPDATE reservations SET claim_holder_id = ? WHERE id = ?', h.ben.id, claim);
    assert.ok(violations(h, 'x').some((v) => v.includes('sits on a free slot')));
    // ... and the same claim of somebody who is deactivated is left alone, as the settle leaves it.
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.carla.id);
    assert.deepEqual(violations(h, 'x'), []);
    run(h.t.db, 'UPDATE users SET active = 1 WHERE id = ?', h.carla.id);
    run(h.t.db, 'DELETE FROM reservations WHERE id = ?', claim);
    assert.deepEqual(violations(h, 'x'), []);
    // 4b. A claim row of the wrong shape (the CHECK of the migration would refuse it, so it is written with the checks off).
    // 5. A foreign key that points nowhere. Both are only possible in a damaged file.
    h.t.db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
    const orphan = insertReservation(h.t, { userId: 9999, createdBy: 9999, start: at(200), end: at(201) });
    run(h.t.db, 'UPDATE reservations SET claim_holder_id = user_id WHERE id = ?', orphan);
    const bad = violations(h, 'x');
    assert.ok(bad.some((v) => v.includes('foreign key is broken')), bad.join('\n'));
    assert.ok(bad.some((v) => v.includes('shape the migration forbids')), bad.join('\n'));
    run(h.t.db, 'DELETE FROM reservations WHERE id = ?', orphan);
    h.t.db.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON');
    assert.deepEqual(violations(h, 'x'), []);
  } finally {
    await h.t.close();
  }
});
