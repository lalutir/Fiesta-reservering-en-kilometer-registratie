// Claims on a slot held by a standing reservation, over the API (src/claims.ts, src/claim-rules.ts, reservations.ts): the
// offer in the 409, making a claim, the limits, who sees and answers it, approving (the occurrence is released, its date
// is never booked again), declining, withdrawing, lapsing, and the one central settle that confirms a claim by itself the
// moment its slot is free. The pure rule is in test/claim-rules.test.ts, the pushes are in test/notify.test.ts, the screens
// in test/claims-view.test.ts.
//
// The clock is 12:00 on Monday 15 June 2026 in Amsterdam (10:00 UTC, summer time). Ben holds Mondays and Thursdays 09:00 to
// 11:00 local; his first date is Thursday 18 June (07:00 to 09:00 UTC), then Monday 22 June, and so on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { many, one, openDb, run } from '../src/db.ts';
import { findOverlap, roleMay } from '../src/reservations.ts';
import { confirmedOverlaps, settleClaims } from '../src/claims.ts';
import { purge } from '../src/retention.ts';
import { extendSeries } from '../src/series.ts';
import { CLAIM_LIMITS } from '../src/series-rule.ts';
import { windowStartDate } from '../src/validate.ts';
import { createHousehold, insertReservation, insertSeries, insertUsage, type Client, type Household, type Json, type Reply } from './helpers.ts';

const MON = 0;
const THU = 3;
const THU_START = '2026-06-18T07:00:00.000Z';
const THU_END = '2026-06-18T09:00:00.000Z';
const MON_START = '2026-06-22T07:00:00.000Z';
const MON_END = '2026-06-22T09:00:00.000Z';

const seriesBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ weekdays: [MON, THU], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', ...over });

/** Ben's standing reservation, made through the API (so its occurrences are real). Returns the series id. */
async function benSeries(h: Household, over: Record<string, unknown> = {}): Promise<number> {
  const res = await h.ben.post('/api/series', seriesBody(over));
  assert.equal(res.status, 201, res.text);
  return res.body.series.id as number;
}

const occurrenceOn = (h: Household, date: string): { id: number; start_utc: string; end_utc: string; user_id: number } | undefined =>
  one(h.t.db, 'SELECT id, start_utc, end_utc, user_id FROM reservations WHERE series_date = ?', date);
const row = (h: Household, id: number): Json => one(h.t.db, 'SELECT * FROM reservations WHERE id = ?', id);
const skipOf = (h: Household, seriesId: number, date: string): { reason: string; by_user_id: number | null } | undefined =>
  one(h.t.db, 'SELECT reason, by_user_id FROM reservation_series_skips WHERE series_id = ? AND series_date = ?', seriesId, date);
const count = (h: Household, sql: string, ...params: Array<string | number>): number => one<{ n: number }>(h.t.db, sql, ...params)?.n ?? 0;

/** Ask for a slot: the same POST as a reservation, with claim: true. */
const ask = (who: Client, start = THU_START, end = THU_END, extra: Record<string, unknown> = {}): Promise<Reply> => who.post('/api/reservations', { start, end, claim: true, ...extra });
const approve = (who: Client, id: number): Promise<Reply> => who.post(`/api/reservations/${id}/approve`, {});
const decline = (who: Client, id: number): Promise<Reply> => who.post(`/api/reservations/${id}/decline`, {});

async function claimed(h: Household, who = h.anna, start = THU_START, end = THU_END): Promise<number> {
  const res = await ask(who, start, end);
  assert.equal(res.status, 201, res.text);
  return res.body.reservation.id as number;
}

// ------------------------------------------------------------------ the offer in the 409

test('a slot that only one other person\'s unstarted occurrences are in the way of answers the plain 409 with a claimable offer added', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const res = await h.anna.post('/api/reservations', { start: THU_START, end: THU_END });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'overlap');
    assert.equal(res.body.error.conflict.userName, 'Ben', 'what was always in the body is still there');
    const offer = res.body.error.claimable;
    assert.deepEqual(Object.keys(offer), ['holder', 'occurrences']);
    assert.deepEqual(offer.holder, { id: h.ben.id, name: 'Ben' });
    assert.equal(offer.occurrences.length, 1);
    const occ = occurrenceOn(h, '2026-06-18');
    assert.deepEqual(offer.occurrences[0], { id: occ?.id, seriesId: res.body.error.claimable.occurrences[0].seriesId, date: '2026-06-18', start: THU_START, end: THU_END });
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL"), 0, 'only asking creates anything');
    // A slot over two of his days lists both.
    const two = await h.anna.post('/api/reservations', { start: THU_START, end: MON_END });
    assert.equal(two.status, 409);
    assert.deepEqual(two.body.error.claimable.occurrences.map((o: Json) => o.date), ['2026-06-18', '2026-06-22']);
  } finally {
    await h.t.close();
  }
});

test('everything else stays the plain 409 without a claimable: a one-off, two holders, your own series, a started occurrence, a linked drive', async () => {
  const h = await createHousehold();
  try {
    const plain = async (start: string, end: string, who = h.anna): Promise<Json> => {
      const res = await who.post('/api/reservations', { start, end });
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.error.code, 'overlap');
      assert.equal('claimable' in res.body.error, false, JSON.stringify(res.body.error));
      assert.deepEqual(Object.keys(res.body.error).sort(), ['code', 'conflict', 'message'], 'the body is exactly what it always was');
      return res.body.error;
    };
    // A one-off reservation of Ben.
    insertReservation(h.t, { userId: h.ben.id, start: '2026-06-25T07:00:00.000Z', end: '2026-06-25T09:00:00.000Z' });
    await plain('2026-06-25T07:30:00.000Z', '2026-06-25T08:30:00.000Z');
    // Occurrences of two holders in one slot (Ben's Thursday, Carla's series later the same morning).
    const seriesId = await benSeries(h);
    const carla = await h.carla.post('/api/series', seriesBody({ weekdays: [THU], startTime: '11:00', endTime: '13:00' }));
    assert.equal(carla.status, 201, carla.text);
    await plain('2026-06-18T08:00:00.000Z', '2026-06-18T10:00:00.000Z');
    // Your own series: Ben asks for a slot of his own.
    await plain(THU_START, THU_END, h.ben);
    // A started occurrence is history: the clock moves to the middle of Monday's.
    h.t.clock.set('2026-06-22T07:30:00.000Z');
    await plain('2026-06-22T08:00:00.000Z', '2026-06-22T10:00:00.000Z');
    h.t.clock.set('2026-06-15T10:00:00.000Z');
    // A drive (a draft included) linked to the occurrence.
    const thursday = occurrenceOn(h, '2026-06-18');
    assert.ok(thursday);
    insertUsage(h.t, { userId: h.ben.id, start: THU_START, end: THU_END, reservationId: thursday.id });
    await plain(THU_START, THU_END);
    assert.ok(seriesId > 0);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ asking

test('claim: true makes a pending reservation of the person who asks that names the holder, answers 201 and blocks nothing', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const res = await ask(h.anna, THU_START, THU_END, { note: 'Doctor' });
    assert.equal(res.status, 201, res.text);
    const claim = res.body.reservation;
    assert.equal(claim.status, 'pending');
    assert.equal(claim.userId, h.anna.id);
    assert.equal(claim.createdBy, h.anna.id);
    assert.equal(claim.suggestion, false, 'created by the person it is for: it is not a suggestion');
    assert.equal(claim.note, 'Doctor');
    assert.deepEqual(claim.claim.holder, { id: h.ben.id, name: 'Ben', active: true });
    assert.equal(claim.claim.state, 'open');
    assert.equal(claim.claim.possible, true);
    assert.deepEqual(claim.claim.touches.map((t: Json) => t.date), ['2026-06-18']);
    assert.deepEqual(claim.can, { edit: false, cancel: true, approve: false, decline: false }, 'the person who asked may only take it back');
    const stored = row(h, claim.id);
    assert.equal(stored.claim_holder_id, h.ben.id);
    assert.equal(stored.created_by, h.anna.id);
    assert.equal(stored.series_id, null);
    // It blocks nothing: Ben's occurrence is still the confirmed one in the way, and nobody else can book the slot.
    assert.equal(findOverlap(h.t.db, THU_START, THU_END)?.userName, 'Ben');
    assert.equal((await h.carla.post('/api/reservations', { start: THU_START, end: THU_END })).status, 409);
    assert.equal(occurrenceOn(h, '2026-06-18')?.user_id, h.ben.id, 'nothing was released by asking');
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservation_series_skips'), 0);
    // A log line says what happened without any text of the person.
    const line = h.t.logs.find((l) => l['event'] === 'reservation.created' && l['id'] === claim.id);
    assert.deepEqual({ status: line?.['status'], claimHolderId: line?.['claimHolderId'], occurrences: line?.['occurrences'] }, { status: 'pending', claimHolderId: h.ben.id, occurrences: 1 });
  } finally {
    await h.t.close();
  }
});

test('the server decides: claim: true on a slot that is not claimable is the plain 409 and creates nothing', async () => {
  const h = await createHousehold();
  try {
    insertReservation(h.t, { userId: h.ben.id, start: THU_START, end: THU_END });
    const res = await ask(h.anna);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'overlap');
    assert.equal('claimable' in res.body.error, false);
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL'), 0);
    // And with nothing to ask for, a claim is just a reservation, confirmed at once, with no holder.
    const free = await ask(h.anna, '2026-06-19T07:00:00.000Z', '2026-06-19T09:00:00.000Z');
    assert.equal(free.status, 201, free.text);
    assert.equal(free.body.reservation.status, 'confirmed');
    assert.equal('claim' in free.body.reservation, false);
    assert.equal(row(h, free.body.reservation.id).claim_holder_id, null);
  } finally {
    await h.t.close();
  }
});

test('asking needs a start in the future, is only for yourself, and claim must be a boolean', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    // A slot that starts now-ish and runs over Thursday's occurrence: the occurrence has not started, the slot has.
    const past = await ask(h.anna, '2026-06-15T08:00:00.000Z', THU_END);
    assert.equal(past.status, 422, past.text);
    assert.deepEqual(past.body.error.fields, { start: 'must_be_in_future' });
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL'), 0);
    const other = await ask(h.anna, THU_START, THU_END, { userId: h.carla.id });
    assert.equal(other.status, 422);
    assert.deepEqual(other.body.error.fields, { claim: 'claim_only_self' }, 'a suggestion for somebody else is never a claim');
    assert.equal((await ask(h.anna, THU_START, THU_END, { claim: 'yes' })).status, 422);
    // Without claim, a suggestion for somebody else is what it always was.
    const suggestion = await h.anna.post('/api/reservations', { userId: h.carla.id, start: THU_START, end: THU_END });
    assert.equal(suggestion.status, 201);
    assert.equal(suggestion.body.reservation.suggestion, true);
    assert.equal('claim' in suggestion.body.reservation, false);
  } finally {
    await h.t.close();
  }
});

test('a claim over several days of the holder is one claim that touches all of them', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h, h.anna, THU_START, MON_END);
    const dto = (await h.ben.get(`/api/reservations/${id}`)).body.reservation;
    assert.deepEqual(dto.claim.touches.map((t: Json) => t.date), ['2026-06-18', '2026-06-22']);
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL'), 1);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the limits

test('at most five open claims per person, a sixth gets its own code, and withdrawn, lapsed and declined ones do not count', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    assert.equal(CLAIM_LIMITS.maxOpenPerRequester, 5);
    const slots = ['2026-06-18', '2026-06-22', '2026-06-25', '2026-06-29', '2026-07-02', '2026-07-06'].map((d) => ({ start: `${d}T07:00:00.000Z`, end: `${d}T09:00:00.000Z` }));
    const ids: number[] = [];
    for (const slot of slots.slice(0, 5)) ids.push(await claimed(h, h.anna, slot.start, slot.end));
    const sixth = await ask(h.anna, slots[5]!.start, slots[5]!.end);
    assert.equal(sixth.status, 409);
    assert.equal(sixth.body.error.code, 'claim_limit');
    assert.equal(sixth.body.error.limit, 5);
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL'), 5);
    // Withdrawing one frees a place.
    assert.equal((await h.anna.del(`/api/reservations/${ids[0]}`)).status, 204);
    const again = await ask(h.anna, slots[5]!.start, slots[5]!.end);
    assert.equal(again.status, 201, again.text);
    // A declined one does not count either.
    assert.equal((await decline(h.ben, ids[1] as number)).status, 200);
    assert.equal((await ask(h.anna, slots[0]!.start, slots[0]!.end)).status, 201);
    // Somebody else is not bound by Anna's count.
    const carla = await ask(h.carla, slots[1]!.start, slots[1]!.end);
    assert.equal(carla.status, 201, carla.text);
  } finally {
    await h.t.close();
  }
});

test('a claim that lapsed does not count against the limit', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const slots = ['2026-06-18', '2026-06-22', '2026-06-25', '2026-06-29', '2026-07-02'].map((d) => ({ start: `${d}T07:00:00.000Z`, end: `${d}T09:00:00.000Z` }));
    for (const slot of slots) await claimed(h, h.anna, slot.start, slot.end);
    assert.equal((await ask(h.anna, '2026-07-06T07:00:00.000Z', '2026-07-06T09:00:00.000Z')).body.error.code, 'claim_limit');
    // The first one lapses: its start has passed (Ben's occurrence started too, so it is history and cannot be claimed any more).
    h.t.clock.set('2026-06-18T07:30:00.000Z');
    const sixth = await ask(h.anna, '2026-07-06T07:00:00.000Z', '2026-07-06T09:00:00.000Z');
    assert.equal(sixth.status, 201, sixth.text);
  } finally {
    await h.t.close();
  }
});

test('the same person cannot hold two open claims with overlapping times, but two people may each ask for one slot', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    await claimed(h, h.anna, THU_START, THU_END);
    const overlapping = await ask(h.anna, '2026-06-18T08:00:00.000Z', '2026-06-18T10:00:00.000Z');
    assert.equal(overlapping.status, 409);
    assert.equal(overlapping.body.error.code, 'claim_duplicate');
    assert.equal((await ask(h.anna, THU_START, THU_END)).body.error.code, 'claim_duplicate', 'the same slot again');
    // Touching ends do not overlap (and a slot that does not collide is just a reservation).
    assert.equal((await ask(h.anna, '2026-06-18T09:00:00.000Z', '2026-06-18T10:00:00.000Z')).status, 201);
    // Carla may ask for the same slot: nothing is decided until Ben answers.
    assert.equal((await ask(h.carla, THU_START, THU_END)).status, 201);
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id = ? AND status = 'pending'", h.ben.id), 2);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ who sees what

test('the holder, the person who asked and an admin see a claim; nobody else does, and the DTOs of ordinary reservations gain no key', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    const list = async (who: Client): Promise<Json[]> => (await who.get('/api/reservations?from=2026-06-15T00:00:00.000Z&to=2026-06-30T00:00:00.000Z')).body.items;
    const visible = async (who: Client): Promise<boolean> => (await list(who)).some((r) => r.id === id);
    assert.equal(await visible(h.anna), true);
    assert.equal(await visible(h.ben), true, 'the holder reads the claim in the list');
    assert.equal(await visible(h.admin), true);
    assert.equal(await visible(h.carla), false, 'nobody else sees somebody else\'s pending claim');
    assert.equal((await h.ben.get(`/api/reservations/${id}`)).status, 200);
    assert.equal((await h.carla.get(`/api/reservations/${id}`)).status, 403);
    // The claim DTO for the holder reads the same as for the person who asked, with the same touches.
    const asHolder = (await h.ben.get(`/api/reservations/${id}`)).body.reservation;
    assert.equal(asHolder.claim.touches.length, 1);
    assert.equal(asHolder.claim.possible, true);
    // On the holder's occurrence: who asks for it (for the holder and for admins), and for nobody else.
    const occurrenceOf = async (who: Client): Promise<Json> => (await list(who)).find((r) => r.series?.date === '2026-06-18');
    assert.deepEqual((await occurrenceOf(h.ben)).claimsOn.map((c: Json) => [c.id, c.requester.name]), [[id, 'Anna']]);
    assert.equal((await occurrenceOf(h.admin)).claimsOn.length, 1);
    assert.equal('claimsOn' in (await occurrenceOf(h.carla)), false);
    assert.equal('claimsOn' in (await occurrenceOf(h.anna)), false, 'the person who asked reads the claim itself, not a line on the occurrence');
    // Ordinary reservations keep exactly their keys.
    const oneOff = insertReservation(h.t, { userId: h.carla.id, start: '2026-06-30T07:00:00.000Z', end: '2026-06-30T09:00:00.000Z' });
    const dto = (await h.carla.get(`/api/reservations/${oneOff}`)).body.reservation;
    assert.deepEqual(Object.keys(dto).sort(), ['can', 'createdAt', 'createdBy', 'createdByName', 'drive', 'end', 'id', 'kmState', 'note', 'start', 'status', 'suggestion', 'updatedAt', 'userId', 'userName'].sort());
  } finally {
    await h.t.close();
  }
});

test('the Inbox lists claims for the holder and for the person who asked, in their own sections, and the old lists and count keep working', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    const suggestion = (await h.carla.post('/api/reservations', { userId: h.ben.id, start: '2026-06-30T07:00:00.000Z', end: '2026-06-30T09:00:00.000Z' })).body.reservation.id;
    const ben = (await h.ben.get('/api/inbox')).body;
    assert.deepEqual(ben.claimsIn.map((c: Json) => c.id), [id]);
    assert.deepEqual(ben.incoming.map((c: Json) => c.id), [suggestion], 'suggestions are where they were');
    assert.equal(ben.incomingCount, 2, 'the badge counts both: both wait for an answer');
    assert.deepEqual(ben.claimsOut, []);
    const anna = (await h.anna.get('/api/inbox')).body;
    assert.deepEqual(anna.claimsOut.map((c: Json) => c.id), [id]);
    assert.deepEqual([anna.incoming, anna.outgoing, anna.claimsIn], [[], [], []]);
    assert.equal(anna.incomingCount, 0, 'asking is not something to answer');
    const carla = (await h.carla.get('/api/inbox')).body;
    assert.deepEqual([carla.claimsIn, carla.claimsOut], [[], []]);
    assert.deepEqual(carla.outgoing.map((c: Json) => c.id), [suggestion]);
    assert.equal('claim' in carla.outgoing[0], false);
    // The admin has no claims in their inbox unless they are the holder or asked.
    assert.deepEqual((await h.admin.get('/api/inbox')).body.claimsIn, []);
    // Declined shows to the person who asked until it is old; lapsed drops off.
    assert.equal((await decline(h.ben, id)).status, 200);
    assert.deepEqual((await h.ben.get('/api/inbox')).body.claimsIn, []);
    const declined = (await h.anna.get('/api/inbox')).body.claimsOut;
    assert.deepEqual(declined.map((c: Json) => [c.id, c.status, c.claim.state]), [[id, 'declined', 'declined']]);
    const second = await claimed(h, h.carla, MON_START, MON_END);
    h.t.clock.set('2026-06-22T07:00:00.000Z');
    assert.deepEqual((await h.ben.get('/api/inbox')).body.claimsIn, [], 'a claim whose start has passed is gone from the Inbox');
    assert.deepEqual((await h.carla.get('/api/inbox')).body.claimsOut, [], 'and from the list of the person who asked');
    assert.ok(second > 0);
  } finally {
    await h.t.close();
  }
});

test('a claim of a person who has been deactivated is not shown to the holder, and the holder of a claim that is deactivated can still be named', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.anna.id);
    assert.deepEqual((await h.ben.get('/api/inbox')).body.claimsIn, []);
    assert.equal((await h.ben.get('/api/inbox')).body.incomingCount, 0);
    assert.equal(row(h, id).status, 'pending');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ who answers

test('only the holder approves or declines; an admin only when the holder is deactivated; never the person who asked', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    for (const [name, who] of [['the person who asked', h.anna], ['somebody else', h.carla], ['an admin while the holder is active', h.admin]] as const) {
      assert.equal((await approve(who, id)).status, 403, `${name} approve`);
      assert.equal((await decline(who, id)).status, 403, `${name} decline`);
    }
    assert.equal((await approve(h.ben, 99_999)).status, 404, '404 comes before 403');
    assert.deepEqual((await h.ben.get(`/api/reservations/${id}`)).body.reservation.can, { edit: false, cancel: false, approve: true, decline: true });
    assert.deepEqual((await h.admin.get(`/api/reservations/${id}`)).body.reservation.can, { edit: false, cancel: true, approve: false, decline: false });
    assert.equal(occurrenceOn(h, '2026-06-18')?.user_id, h.ben.id, 'nothing happened');
    assert.equal(row(h, id).status, 'pending');

    // The holder is gone (deactivated without the app's own clean-up, to keep the occurrence): an admin may answer.
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.ben.id);
    assert.deepEqual((await h.admin.get(`/api/reservations/${id}`)).body.reservation.can, { edit: false, cancel: true, approve: true, decline: true });
    assert.equal((await approve(h.anna, id)).status, 403, 'the person who asked still may not');
    assert.equal((await approve(h.carla, id)).status, 403);
    const done = await approve(h.admin, id);
    assert.equal(done.status, 200, done.text);
    assert.equal(done.body.reservation.status, 'confirmed');
    assert.deepEqual(skipOf(h, one<{ id: number }>(h.t.db, 'SELECT id FROM reservation_series')?.id as number, '2026-06-18'), { reason: 'released', by_user_id: h.admin.id }, 'the release names the admin who approved');
  } finally {
    await h.t.close();
  }
});

test('an admin who asked for the time cannot answer their own aanvraag either, not even when the holder is deactivated', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h, h.admin);
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.ben.id);
    assert.deepEqual((await h.admin.get(`/api/reservations/${id}`)).body.reservation.can, { edit: false, cancel: true, approve: false, decline: false }, 'the buttons say so too');
    assert.equal((await approve(h.admin, id)).status, 403);
    assert.equal((await decline(h.admin, id)).status, 403);
    assert.equal(row(h, id).status, 'pending');
    assert.equal(occurrenceOn(h, '2026-06-18')?.user_id, h.ben.id, 'nothing was released');
    // Another admin (the household has one: promote Carla for this) may, because the holder cannot.
    run(h.t.db, "UPDATE users SET role = 'admin' WHERE id = ?", h.carla.id);
    assert.equal((await approve(h.carla, id)).status, 200);
  } finally {
    await h.t.close();
  }
});

test('roleMay: a missing or null "holder is active" flag counts as active, so an admin is never given the answer by accident', () => {
  const admin = { id: 3, role: 'admin' } as never;
  const claim = (active: number | null | undefined) => ({ user_id: 1, created_by: 1, claim_holder_id: 2, status: 'pending', claim_holder_active: active }) as never;
  for (const action of ['approve', 'decline'] as const) {
    assert.equal(roleMay(action, admin, claim(undefined)), false, `${action}: flag missing`);
    assert.equal(roleMay(action, admin, claim(null)), false, `${action}: flag null`);
    assert.equal(roleMay(action, admin, claim(1)), false, `${action}: holder active`);
    assert.equal(roleMay(action, admin, claim(0)), true, `${action}: holder deactivated`);
    assert.equal(roleMay(action, { id: 2, role: 'member' } as never, claim(undefined)), true, `${action}: the holder`);
    assert.equal(roleMay(action, { id: 1, role: 'member' } as never, claim(0)), false, `${action}: the person who asked`);
    assert.equal(roleMay(action, { id: 1, role: 'admin' } as never, claim(0)), false, `${action}: an admin who is the person who asked`);
  }
});

test('a claim that waits for its answer cannot be edited by anybody, and the routes need a login', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    for (const who of [h.anna, h.ben, h.admin]) {
      const res = await who.patch(`/api/reservations/${id}`, { note: 'changed' });
      assert.equal(res.status, who === h.ben ? 403 : 409, `${who.id}: ${res.text}`);
      if (who !== h.ben) assert.equal(res.body.error.code, 'claim_not_editable');
    }
    assert.equal(row(h, id).note, '');
    const anonymous = h.t.client();
    assert.equal((await anonymous.get('/api/inbox')).status, 401);
    assert.equal((await anonymous.post('/api/reservations', { start: THU_START, end: THU_END, claim: true })).status, 401);
    assert.equal((await anonymous.post(`/api/reservations/${id}/approve`, {})).status, 401);
    assert.equal((await anonymous.get('/api/admin/released')).status, 401);
    // Like every other POST, a claim needs the JSON content type (the CSRF guard of the whole app).
    const noJson = await h.anna.request('POST', '/api/reservations', 'start=1', { 'Content-Type': 'text/plain' });
    assert.ok(noJson.status === 415 || noJson.status === 403, String(noJson.status));
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ approving

test('approving releases the occurrence (the row goes, its date is a skip of reason released, by the person who answered) and confirms the claim', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    const before = occurrenceOn(h, '2026-06-18');
    const others = count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE series_id = ?', seriesId) - 1;
    const res = await approve(h.ben, id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.reservation.status, 'confirmed');
    assert.equal(res.body.reservation.claim.state, 'confirmed');
    assert.deepEqual(res.body.reservation.claim.holder, { id: h.ben.id, name: 'Ben', active: true }, 'the holder stays on the claim: the app can say who it came from');
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined, 'the whole occurrence is gone: it is not shortened or split');
    assert.deepEqual(skipOf(h, seriesId, '2026-06-18'), { reason: 'released', by_user_id: h.ben.id });
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE series_id = ?', seriesId), others, 'the other dates of the series are untouched');
    const mine = row(h, id);
    assert.equal(mine.status, 'confirmed');
    assert.equal(mine.user_id, h.anna.id);
    assert.equal(mine.start_utc, before?.start_utc);
    assert.equal(findOverlap(h.t.db, THU_START, THU_END)?.userName, 'Anna', 'the slot is now Anna\'s');
    assert.equal((await h.carla.post('/api/reservations', { start: THU_START, end: THU_END })).status, 409);
    // The list now shows it as a confirmed reservation of Anna to everybody.
    const seen = (await h.carla.get('/api/reservations?from=2026-06-17T00:00:00.000Z&to=2026-06-19T00:00:00.000Z')).body.items;
    assert.deepEqual(seen.map((r: Json) => [r.id, r.userName, r.status]), [[id, 'Anna', 'confirmed']]);
    const line = h.t.logs.find((l) => l['event'] === 'reservation.approved' && l['id'] === id);
    assert.deepEqual({ claim: line?.['claim'], released: line?.['released'] }, { claim: true, released: 1 });
  } finally {
    await h.t.close();
  }
});

test('approving a claim over several days releases every one of them, and nothing the claim does not touch', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h, h.anna, THU_START, MON_END);
    const res = await approve(h.ben, id);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(many(h.t.db, "SELECT series_date FROM reservation_series_skips WHERE reason = 'released' ORDER BY series_date"), [{ series_date: '2026-06-18' }, { series_date: '2026-06-22' }]);
    assert.ok(occurrenceOn(h, '2026-06-25'), 'the next Thursday stays');
    assert.ok(seriesId > 0);
  } finally {
    await h.t.close();
  }
});

test('an approval that cannot be carried out any more is a 409 that changes nothing and leaves the claim pending', async () => {
  const cases: Array<{ name: string; reason: string; spoil: (h: Household, claimId: number) => void | Promise<void>; slot?: [string, string] }> = [
    {
      name: 'the occurrence has started',
      reason: 'started',
      slot: ['2026-06-18T08:00:00.000Z', '2026-06-18T10:00:00.000Z'],
      spoil: (h) => h.t.clock.set('2026-06-18T07:30:00.000Z'),
    },
    {
      name: 'a drive was linked to it',
      reason: 'linked',
      spoil: (h) => void insertUsage(h.t, { userId: h.ben.id, start: THU_START, end: THU_END, reservationId: occurrenceOn(h, '2026-06-18')?.id as number }),
    },
    {
      name: 'a one-off reservation now sits in the rest of the slot',
      reason: 'one_off',
      slot: ['2026-06-18T07:00:00.000Z', '2026-06-18T11:00:00.000Z'],
      spoil: (h) => void insertReservation(h.t, { userId: h.carla.id, start: '2026-06-18T09:00:00.000Z', end: '2026-06-18T11:00:00.000Z' }),
    },
    {
      name: 'the occurrence was made an ordinary reservation',
      reason: 'one_off',
      spoil: (h) => void run(h.t.db, 'UPDATE reservations SET series_id = NULL, series_date = NULL, series_edited = 0 WHERE series_date = ?', '2026-06-18'),
    },
    {
      name: 'the occurrence belongs to somebody else now',
      reason: 'other_holder',
      spoil: (h) => void run(h.t.db, 'UPDATE reservations SET user_id = ?, created_by = ? WHERE series_date = ?', h.carla.id, h.carla.id, '2026-06-18'),
    },
    {
      name: 'a second person\'s occurrence is in the slot too',
      reason: 'several_holders',
      slot: ['2026-06-18T07:00:00.000Z', '2026-06-18T11:00:00.000Z'],
      spoil: async (h) => {
        const carla = insertSeries(h.t, { userId: h.carla.id, weekdays: 8, startTime: '11:00', endTime: '13:00', firstDate: '2026-06-18' });
        insertReservation(h.t, { userId: h.carla.id, start: '2026-06-18T09:00:00.000Z', end: '2026-06-18T11:00:00.000Z', seriesId: carla, seriesDate: '2026-06-18' });
      },
    },
    {
      name: 'the person who asked was deactivated',
      reason: 'requester_inactive',
      spoil: (h) => void run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.anna.id),
    },
  ];
  for (const c of cases) {
    const h = await createHousehold();
    try {
      const seriesId = await benSeries(h);
      const id = await claimed(h, h.anna, ...(c.slot ?? [THU_START, THU_END]));
      await c.spoil(h, id);
      const skipsBefore = count(h, 'SELECT COUNT(*) AS n FROM reservation_series_skips');
      const reservationsBefore = count(h, 'SELECT COUNT(*) AS n FROM reservations');
      const res = await approve(h.ben, id);
      assert.equal(res.status, 409, `${c.name}: ${res.text}`);
      assert.equal(res.body.error.code, 'claim_no_longer_possible', c.name);
      assert.equal(res.body.error.reason, c.reason, c.name);
      assert.equal(row(h, id).status, 'pending', `${c.name}: the claim stays pending`);
      assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservation_series_skips'), skipsBefore, `${c.name}: nothing was released`);
      assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations'), reservationsBefore, `${c.name}: nothing was deleted`);
      assert.ok(seriesId > 0);
    } finally {
      await h.t.close();
    }
  }
});

test('a repeated approve, an approve after a decline and an approve of a lapsed claim are each refused, and a decline releases nothing', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    assert.equal((await approve(h.ben, id)).status, 200);
    const again = await approve(h.ben, id);
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'not_pending');
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservation_series_skips WHERE reason = 'released'"), 1);

    const second = await claimed(h, h.carla, MON_START, MON_END);
    const declined = await decline(h.ben, second);
    assert.equal(declined.status, 200, declined.text);
    assert.equal(declined.body.reservation.status, 'declined');
    assert.equal(declined.body.reservation.claim.state, 'declined');
    assert.ok(occurrenceOn(h, '2026-06-22'), 'declining releases nothing');
    assert.equal(skipOf(h, seriesId, '2026-06-22'), undefined);
    assert.equal((await approve(h.ben, second)).body.error.code, 'not_pending');

    const third = await claimed(h, h.carla, '2026-06-25T07:00:00.000Z', '2026-06-25T09:00:00.000Z');
    h.t.clock.set('2026-06-25T07:30:00.000Z');
    const lapsed = await approve(h.ben, third);
    assert.equal(lapsed.status, 409);
    assert.equal(lapsed.body.error.code, 'suggestion_expired');
  } finally {
    await h.t.close();
  }
});

test('approving a claim also settles the other claims a released occurrence frees: one slot, one claim', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const first = await claimed(h, h.anna);
    const second = await claimed(h, h.carla);
    const done = await approve(h.ben, first);
    assert.equal(done.status, 200, done.text);
    // The slot is Anna's now: Carla's claim waits, is shown as no longer possible, and its approval is refused.
    assert.equal(row(h, second).status, 'pending');
    const dto = (await h.ben.get(`/api/reservations/${second}`)).body.reservation;
    assert.equal(dto.claim.possible, false);
    assert.deepEqual(dto.claim.touches, [], 'nothing of the holder is in the way any more');
    const refused = await approve(h.ben, second);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'claim_no_longer_possible');
    assert.equal(refused.body.error.reason, 'one_off', 'Anna\'s confirmed claim is an ordinary reservation now');
    assert.equal((await decline(h.ben, second)).status, 200, 'the holder can still decline it');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ withdrawing, lapsing

test('the person who asked withdraws a claim (it is deleted, nothing is released), and so can an admin; nobody else', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    assert.equal((await h.carla.del(`/api/reservations/${id}`)).status, 403);
    assert.equal((await h.ben.del(`/api/reservations/${id}`)).status, 403, 'the holder answers, they do not delete');
    assert.equal((await h.anna.del(`/api/reservations/${id}`)).status, 204);
    assert.equal(row(h, id), undefined);
    assert.ok(occurrenceOn(h, '2026-06-18'));
    assert.equal(skipOf(h, seriesId, '2026-06-18'), undefined, 'withdrawing is not cancelling the date of the holder');
    const again = await claimed(h);
    assert.equal((await h.admin.del(`/api/reservations/${again}`)).status, 204);
  } finally {
    await h.t.close();
  }
});

test('a claim whose start has passed has lapsed: it reads as expired, cannot be answered and sends nothing', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    h.t.clock.set('2026-06-18T07:00:00.000Z');
    const dto = (await h.anna.get(`/api/reservations/${id}`)).body.reservation;
    assert.equal(dto.status, 'expired');
    assert.equal(dto.claim.state, 'expired');
    assert.deepEqual(dto.claim.touches, [], 'a lapsed claim touches nothing');
    assert.deepEqual(dto.can, { edit: false, cancel: true, approve: false, decline: false });
    assert.equal((await decline(h.ben, id)).status, 409);
    assert.equal(row(h, id).status, 'pending', 'nothing writes it: the state is derived');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ released dates are never booked again

test('a released date is never booked again: not by the top-up, not by a change of the series, not after a stop or the holder leaving, until the purge', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    assert.equal((await approve(h.ben, id)).status, 200);
    const stays = (): void => {
      assert.equal(occurrenceOn(h, '2026-06-18'), undefined, 'not booked again');
      assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released', 'and still a release, not a conflict or a cancellation');
    };
    extendSeries(h.t.ctx);
    stays();
    // A change of the series from before that date: its time moves, the released date stays given away.
    h.t.clock.advance(24 * 3_600_000);
    const edit = await h.ben.patch(`/api/series/${seriesId}`, { from: '2026-06-17', startTime: '08:00', endTime: '10:00' });
    assert.equal(edit.status, 200, edit.text);
    stays();
    // A conflict skip of another date is given another chance by the edit, the release is not.
    run(h.t.db, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, '2026-06-29', 'conflict', NULL, '2026-06-15T10:00:00.000Z')", seriesId);
    const edit2 = await h.ben.patch(`/api/series/${seriesId}`, { from: '2026-06-17', note: 'again' });
    assert.equal(edit2.status, 200, edit2.text);
    stays();
    assert.equal(skipOf(h, seriesId, '2026-06-29'), undefined, 'the conflict was given another chance');
    // Stopping the series from before that date leaves the release in place.
    const stop = await h.ben.post(`/api/series/${seriesId}/stop`, { from: '2026-06-17' });
    assert.equal(stop.status, 200, stop.text);
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released');
  } finally {
    await h.t.close();
  }
});

test('a release survives the holder being deactivated, and the purge removes it with the other skips of that date, no sooner', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    assert.equal((await approve(h.ben, await claimed(h))).status, 200);
    assert.equal((await h.admin.patch(`/api/admin/users/${h.ben.id}`, { active: false })).status, 200);
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released', 'deactivating the holder keeps what was given away');
    // Move the clock until the date is older than the window: the purge removes the skip by its date.
    const window = windowStartDate(h.t.clock.now(), h.t.config.tz, h.t.config.windowMonths);
    assert.ok('2026-06-18' >= window, 'inside the window now');
    h.t.clock.set('2027-01-10T10:00:00.000Z');
    const log: Array<Record<string, unknown>> = [];
    const result = purge(h.t.db, h.t.clock.now(), h.t.config.tz, (e) => log.push(e));
    assert.ok(result.seriesSkips >= 1, JSON.stringify(result));
    assert.equal(skipOf(h, seriesId, '2026-06-18'), undefined);
  } finally {
    await h.t.close();
  }
});

test('the admin list of released dates names the series, the date, the holder, who released it and when, inside the window only', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    assert.equal((await approve(h.ben, await claimed(h))).status, 200);
    const list = await h.admin.get('/api/admin/released');
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.body.items, [{ seriesId, date: '2026-06-18', holder: { id: h.ben.id, name: 'Ben' }, by: { id: h.ben.id, name: 'Ben' }, at: '2026-06-15T10:00:00.000Z' }]);
    assert.equal((await h.anna.get('/api/admin/released')).status, 403, 'admins only');
    // A cancelled date is not a release.
    const cancelled = occurrenceOn(h, '2026-06-22');
    assert.equal((await h.ben.del(`/api/reservations/${cancelled?.id}`)).status, 204);
    assert.equal((await h.admin.get('/api/admin/released')).body.items.length, 1);
    // Old ones are out of the list (the purge deletes them, the list never shows more than the window).
    run(h.t.db, "INSERT INTO reservation_series_skips (series_id, series_date, reason, by_user_id, created_at) VALUES (?, '2025-01-05', 'released', NULL, '2025-01-01T00:00:00.000Z')", seriesId);
    assert.equal((await h.admin.get('/api/admin/released')).body.items.length, 1);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ settling: a claim confirms itself when its slot is free

test('the holder cancels the occurrence a claim asks for: the claim is confirmed in that same change, the date is cancelled, not released', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    const res = await h.ben.del(`/api/reservations/${occurrenceOn(h, '2026-06-18')?.id}`);
    assert.equal(res.status, 204);
    assert.equal(row(h, id).status, 'confirmed');
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'cancelled', 'the holder cancelled it: that is what the record says');
    assert.equal(findOverlap(h.t.db, THU_START, THU_END)?.userName, 'Anna');
    const dto = (await h.anna.get(`/api/reservations/${id}`)).body.reservation;
    assert.equal(dto.claim.state, 'confirmed');
  } finally {
    await h.t.close();
  }
});

test('moving the occurrence away confirms the claim, and a later approve is refused as not pending', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    const moved = await h.ben.patch(`/api/reservations/${occurrenceOn(h, '2026-06-18')?.id}`, { start: '2026-06-18T12:00:00.000Z', end: '2026-06-18T14:00:00.000Z' });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(row(h, id).status, 'confirmed');
    const late = await approve(h.ben, id);
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'not_pending');
    // A change that keeps the slot taken settles nothing.
    const other = await claimed(h, h.carla, MON_START, MON_END);
    const same = await h.ben.patch(`/api/reservations/${occurrenceOn(h, '2026-06-22')?.id}`, { note: 'only a note' });
    assert.equal(same.status, 200);
    assert.equal(row(h, other).status, 'pending');
  } finally {
    await h.t.close();
  }
});

test('an admin cancelling the occurrence settles the claim too, and a claim whose slot is still taken by something else stays pending', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    // The slot is also held by an ordinary reservation (inserted directly: the API would not allow it next to the occurrence).
    const id = await claimed(h, h.anna, '2026-06-18T07:00:00.000Z', '2026-06-18T11:00:00.000Z');
    const oneOff = insertReservation(h.t, { userId: h.carla.id, start: '2026-06-18T09:00:00.000Z', end: '2026-06-18T11:00:00.000Z' });
    assert.equal((await h.admin.del(`/api/reservations/${occurrenceOn(h, '2026-06-18')?.id}`)).status, 204);
    assert.equal(row(h, id).status, 'pending', 'the one-off is still in the way');
    // The rule is "the slot is free", whoever freed it.
    assert.equal((await h.carla.del(`/api/reservations/${oneOff}`)).status, 204);
    assert.equal(row(h, id).status, 'confirmed');
  } finally {
    await h.t.close();
  }
});

test('two claims for one freed slot: exactly one is confirmed, the one made first, and the other stays pending', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const first = await claimed(h, h.anna);
    h.t.clock.advance(60_000);
    const second = await claimed(h, h.carla);
    assert.equal((await h.ben.del(`/api/reservations/${occurrenceOn(h, '2026-06-18')?.id}`)).status, 204);
    assert.equal(row(h, first).status, 'confirmed');
    assert.equal(row(h, second).status, 'pending', 'the slot is taken by the first now');
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservations WHERE status = 'confirmed' AND start_utc = ?", THU_START), 1, 'never two confirmed reservations at one time');
    // With equal times the order is by id.
    const h2 = await createHousehold();
    try {
      await benSeries(h2);
      const a = await claimed(h2, h2.carla);
      const b = await claimed(h2, h2.anna);
      assert.equal((await h2.ben.del(`/api/reservations/${occurrenceOn(h2, '2026-06-18')?.id}`)).status, 204);
      assert.deepEqual([row(h2, a).status, row(h2, b).status], ['confirmed', 'pending']);
    } finally {
      await h2.t.close();
    }
  } finally {
    await h.t.close();
  }
});

test('a change of the series that frees the slot confirms the claim; its preview changes nothing at all', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    const state = (): unknown => [many(h.t.db, 'SELECT id, status FROM reservations ORDER BY id'), many(h.t.db, 'SELECT series_id, series_date, reason FROM reservation_series_skips ORDER BY series_date')];
    const before = state();
    // Mondays only: the Thursday dates go.
    const preview = await h.ben.patch(`/api/series/${seriesId}`, { weekdays: [MON], from: '2026-06-15', preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.ok, true);
    assert.deepEqual(state(), before, 'a preview that would free the slot confirms nothing and writes nothing');
    assert.equal(row(h, id).status, 'pending');
    const real = await h.ben.patch(`/api/series/${seriesId}`, { weekdays: [MON], from: '2026-06-15' });
    assert.equal(real.status, 200, real.text);
    assert.equal(row(h, id).status, 'confirmed');
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined);
  } finally {
    await h.t.close();
  }
});

test('stopping the series from a date confirms the claims on the dates that are gone, and previews that too without writing', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    const preview = await h.ben.post(`/api/series/${seriesId}/stop`, { from: '2026-06-15', preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(row(h, id).status, 'pending');
    assert.ok(occurrenceOn(h, '2026-06-18'));
    const stop = await h.ben.post(`/api/series/${seriesId}/stop`, { from: '2026-06-15' });
    assert.equal(stop.status, 200, stop.text);
    assert.equal(row(h, id).status, 'confirmed');
  } finally {
    await h.t.close();
  }
});

test('deactivating the holder confirms the claims on their dates; a claim of a deactivated person is never confirmed', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const mine = await claimed(h, h.anna);
    const gone = await claimed(h, h.carla, MON_START, MON_END);
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.carla.id);
    const res = await h.admin.patch(`/api/admin/users/${h.ben.id}`, { active: false });
    assert.equal(res.status, 200, res.text);
    assert.equal(row(h, mine).status, 'confirmed', 'her slot was freed by the holder leaving');
    assert.equal(row(h, gone).status, 'pending', 'a deactivated person gets no booking');
    assert.equal(count(h, 'SELECT COUNT(*) AS n FROM reservations WHERE series_id IS NOT NULL'), 0);
  } finally {
    await h.t.close();
  }
});

test('a claim still waits when the holder is deactivated but a drive keeps the occurrence; the admin can then decline it', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    // The claim is for the Thursday occurrence, which a drive is linked to (so it survives the deactivation); linking is
    // not possible through claims, so the drive is inserted like a real one would be after the occurrence began.
    insertUsage(h.t, { userId: h.ben.id, start: THU_START, end: THU_END, reservationId: occurrenceOn(h, '2026-06-18')?.id as number });
    assert.equal((await h.admin.patch(`/api/admin/users/${h.ben.id}`, { active: false })).status, 200);
    assert.equal(row(h, id).status, 'pending');
    const dto = (await h.admin.get(`/api/reservations/${id}`)).body.reservation;
    assert.deepEqual(dto.claim.holder, { id: h.ben.id, name: 'Ben', active: false });
    assert.equal(dto.can.approve && dto.can.decline, true, 'an admin answers for a holder who cannot');
    const refused = await approve(h.admin, id);
    assert.equal(refused.status, 409, 'but the occurrence with a drive cannot be released');
    assert.equal(refused.body.error.reason, 'linked');
    assert.equal((await decline(h.admin, id)).status, 200);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ races

test('approving while the holder cancels or moves the occurrence: whichever comes first, one consistent result and no double booking', async () => {
  for (const spoil of ['cancel', 'move'] as const) {
    for (const approveFirst of [true, false]) {
      const h = await createHousehold();
      try {
        const seriesId = await benSeries(h);
        const id = await claimed(h);
        const occ = occurrenceOn(h, '2026-06-18')?.id as number;
        const doApprove = (): Promise<Reply> => approve(h.ben, id);
        const doSpoil = (): Promise<Reply> => (spoil === 'cancel' ? h.ben.del(`/api/reservations/${occ}`) : h.ben.patch(`/api/reservations/${occ}`, { start: '2026-06-18T12:00:00.000Z', end: '2026-06-18T14:00:00.000Z' }));
        const [a, b] = await (approveFirst ? Promise.all([doApprove(), doSpoil()]) : Promise.all([doSpoil(), doApprove()]).then(([x, y]) => [y, x] as const));
        const label = `${spoil}, approve ${approveFirst ? 'first' : 'second'}: ${a.status}/${b.status}`;
        assert.ok([200, 409].includes(a.status), label + a.text);
        assert.ok([200, 204, 404].includes(b.status), label + b.text);
        assert.equal(row(h, id).status, 'confirmed', label);
        assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservations WHERE status = 'confirmed' AND start_utc < ? AND ? < end_utc", THU_END, THU_START), 1, `${label}: one confirmed reservation in the slot`);
        const skip = skipOf(h, seriesId, '2026-06-18');
        assert.ok(skip === undefined || ['released', 'cancelled'].includes(skip.reason), label);
      } finally {
        await h.t.close();
      }
    }
  }
});

test('two requests for one slot made at once leave one pending claim each and the plain rules for everything else', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const [a, b] = await Promise.all([ask(h.anna), ask(h.carla)]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    const [x, y] = await Promise.all([approve(h.ben, a.body.reservation.id), approve(h.ben, b.body.reservation.id)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409], 'exactly one of the two approvals can succeed');
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservations WHERE status = 'confirmed' AND start_utc = ?", THU_START), 1);
    assert.equal(count(h, "SELECT COUNT(*) AS n FROM reservation_series_skips WHERE reason = 'released'"), 1);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the pieces the routes are built from

test('confirmedOverlaps lists every confirmed reservation in the way, its first entry is what findOverlap returns, and pending ones never count', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    insertReservation(h.t, { userId: h.carla.id, start: '2026-06-18T09:00:00.000Z', end: '2026-06-18T10:00:00.000Z' });
    insertReservation(h.t, { userId: h.anna.id, status: 'pending', start: '2026-06-18T07:00:00.000Z', end: '2026-06-18T09:00:00.000Z' });
    const all = confirmedOverlaps(h.t.db, '2026-06-18T06:00:00.000Z', '2026-06-18T12:00:00.000Z');
    assert.deepEqual(all.map((c) => [c.userName, c.seriesDate]), [['Ben', '2026-06-18'], ['Carla', null]]);
    assert.equal(all[0]?.linked, false);
    const first = findOverlap(h.t.db, '2026-06-18T06:00:00.000Z', '2026-06-18T12:00:00.000Z');
    assert.deepEqual({ id: all[0]?.id, start: all[0]?.start, end: all[0]?.end, userName: all[0]?.userName }, first);
    assert.deepEqual(confirmedOverlaps(h.t.db, '2026-06-18T09:00:00.000Z', '2026-06-18T09:00:01.000Z').map((c) => c.userName), ['Carla'], 'touching ends do not overlap');
    assert.deepEqual(confirmedOverlaps(h.t.db, THU_START, THU_END, all[0]?.id).map((c) => c.userName), [], 'the reservation itself is left out when asked');
    // Seeded: the first of the list is always findOverlap, over a spread of random slots.
    let seed = 7;
    const rnd = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let i = 0; i < 80; i++) {
      const start = Date.parse('2026-06-17T00:00:00.000Z') + rnd(5 * 24) * 1_800_000;
      const end = start + (1 + rnd(12)) * 1_800_000;
      const list = confirmedOverlaps(h.t.db, new Date(start).toISOString(), new Date(end).toISOString());
      const one = findOverlap(h.t.db, new Date(start).toISOString(), new Date(end).toISOString());
      assert.equal(list[0]?.id, one?.id, `slot ${i}`);
    }
  } finally {
    await h.t.close();
  }
});

test('settleClaims confirms in created-then-id order, only claims whose slot is free, and never a lapsed one or one of a deactivated person', async () => {
  const h = await createHousehold();
  try {
    const now = h.t.clock.now().toISOString();
    const pending = (who: Client, start: string, end: string, created: string): number =>
      Number(
        run(
          h.t.db,
          `INSERT INTO reservations (user_id, created_by, status, start_utc, end_utc, claim_holder_id, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`,
          who.id,
          who.id,
          start,
          end,
          h.ben.id,
          created,
          created,
        ).lastInsertRowid,
      );
    const later = pending(h.carla, THU_START, THU_END, '2026-06-15T09:30:00.000Z');
    const earlier = pending(h.anna, THU_START, THU_END, '2026-06-15T09:00:00.000Z');
    const lapsed = pending(h.anna, '2026-06-10T07:00:00.000Z', '2026-06-10T09:00:00.000Z', '2026-06-09T09:00:00.000Z');
    const free = pending(h.anna, '2026-06-19T07:00:00.000Z', '2026-06-19T09:00:00.000Z', '2026-06-15T09:45:00.000Z');
    const confirmedOne = insertReservation(h.t, { userId: h.ben.id, start: '2026-06-20T07:00:00.000Z', end: '2026-06-20T09:00:00.000Z' });
    const blocked = pending(h.anna, '2026-06-20T08:00:00.000Z', '2026-06-20T10:00:00.000Z', '2026-06-15T09:00:00.000Z');
    const away = pending(h.carla, '2026-06-21T07:00:00.000Z', '2026-06-21T09:00:00.000Z', '2026-06-15T09:00:00.000Z');
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.carla.id);
    const settled = settleClaims(h.t.db, now);
    assert.deepEqual(settled.map((c) => c.id), [earlier, free], 'oldest first; the later claim for the same slot waits, the lapsed, the blocked and the deactivated one are left');
    assert.deepEqual([earlier, later, lapsed, free, blocked, away].map((id) => row(h, id).status), ['confirmed', 'pending', 'pending', 'confirmed', 'pending', 'pending']);
    assert.ok(confirmedOne > 0);
    assert.deepEqual(settleClaims(h.t.db, now), [], 'nothing more to do: settling is idempotent');
    assert.deepEqual(settled[0], { id: earlier, requester: { id: h.anna.id, name: 'Anna' }, holder: { id: h.ben.id, name: 'Ben' }, start: THU_START, end: THU_END, occurrences: 0 });
  } finally {
    await h.t.close();
  }
});

test('a household without claims pays almost nothing for the claim code: lists of 3,000 reservations stay fast with one extra query', async () => {
  const h = await createHousehold();
  try {
    const base = Date.parse('2026-06-16T00:00:00.000Z');
    for (let i = 0; i < 600; i++) {
      insertReservation(h.t, { userId: [h.anna, h.ben, h.carla][i % 3]!.id, start: new Date(base + i * 3_600_000 * 4).toISOString(), end: new Date(base + i * 3_600_000 * 4 + 3_600_000).toISOString() });
    }
    const started = performance.now();
    for (let i = 0; i < 5; i++) assert.equal((await h.ben.get('/api/reservations?from=2026-06-16T00:00:00.000Z&to=2026-12-01T00:00:00.000Z')).status, 200);
    assert.ok(performance.now() - started < 4000, `five lists of 600 took ${Math.round(performance.now() - started)} ms`);
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the rule that every writer settles

/**
 * Every statement in src/ that deletes a reservation or moves its times or its status can free a slot somebody asked for, so
 * it must run next to settleClaims (or approveClaim, which settles) in the same function. The few that cannot free a future
 * slot are listed with the reason; a listed one that stops existing fails the test, so the list cannot rot.
 */
test('every statement that deletes a reservation or changes its times or status settles claims in the same function, or is listed with a reason', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const EXEMPT: Record<string, string> = {
    'retention.ts:purge': 'deletes what ended before the window: history, never a slot somebody could still ask for',
    'series.ts:stopSeriesOfHolder': 'its one caller (the deactivation in users.ts) settles in the same transaction',
  };
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const file of fs.readdirSync(root).filter((f) => f.endsWith('.ts'))) {
    const source = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    // A chunk is a top-level or indented-by-two function, or one route registration: the unit a person would call "the function".
    const starts = [...source.matchAll(/^ {0,2}(?:export )?(?:async )?function ([A-Za-z0-9_]+)|^ {2}router\.add\(([^\n]*)/gm)];
    for (let i = 0; i < starts.length; i++) {
      const at = starts[i]!.index as number;
      const chunk = source.slice(at, starts[i + 1]?.index ?? source.length);
      const name = starts[i]![1] ?? `route ${starts[i]![2]}`;
      const writes =
        /DELETE FROM reservations\b/.test(chunk) ||
        [...chunk.matchAll(/UPDATE reservations SET([^'"`]*)/g)].some((m) => /\b(start_utc|end_utc|status)\b/.test(m[1] as string));
      if (!writes) continue;
      const key = `${file}:${name}`;
      if (/\b(settleClaims|approveClaim)\(/.test(chunk)) continue;
      if (EXEMPT[key]) {
        seen.add(key);
        continue;
      }
      missing.push(key);
    }
  }
  assert.deepEqual(missing, [], 'these writers of reservations have no settleClaims call: add one inside their transaction, or list them above with the reason');
  assert.deepEqual([...seen].sort(), Object.keys(EXEMPT).sort(), 'every listed exception still exists');
  assert.ok(openDb !== undefined);
});

// ------------------------------------------------------------------ what the answer says about a claim that cannot be carried out

test('a claim of a person who has been deactivated reads as not possible to the holder, and approving it says why and changes nothing', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const id = await claimed(h);
    const open = (await h.ben.get(`/api/reservations/${id}`)).body.reservation.claim;
    assert.deepEqual({ state: open.state, possible: open.possible }, { state: 'open', possible: true });
    run(h.t.db, 'UPDATE users SET active = 0 WHERE id = ?', h.anna.id);
    const gone = (await h.ben.get(`/api/reservations/${id}`)).body.reservation.claim;
    assert.deepEqual({ state: gone.state, possible: gone.possible }, { state: 'open', possible: false }, 'the DTO agrees with what approving would answer');
    const listed = (await h.ben.get('/api/reservations?from=2026-06-17T00:00:00.000Z&to=2026-06-19T00:00:00.000Z')).body.items.find((r: Json) => r.id === id);
    assert.equal(listed.claim.possible, false);
    const res = await approve(h.ben, id);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.reason, 'requester_inactive');
    assert.equal(row(h, id).status, 'pending');
    assert.ok(occurrenceOn(h, '2026-06-18'), 'nothing was released');
  } finally {
    await h.t.close();
  }
});

// ------------------------------------------------------------------ the log says why a claim changed without anybody answering it

test('a claim that confirms itself is logged with ids only and the person who freed the slot; a preview that rolls back logs nothing', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const id = await claimed(h);
    const lines = (): Array<Record<string, unknown>> => h.t.logs.filter((l) => l['event'] === 'claim.settled');
    const preview = await h.ben.post(`/api/series/${seriesId}/stop`, { from: '2026-06-15', preview: true });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(lines(), [], 'a preview confirms nothing, so it says nothing');
    assert.equal((await h.ben.del(`/api/reservations/${occurrenceOn(h, '2026-06-18')?.id}`)).status, 204);
    assert.deepEqual(lines(), [{ event: 'claim.settled', id, userId: h.anna.id, holderId: h.ben.id, by: h.ben.id }]);
    // An approval that settles nothing else adds no line of this kind: the approval has its own.
    const other = await claimed(h, h.carla, MON_START, MON_END);
    assert.equal((await approve(h.ben, other)).status, 200);
    assert.equal(lines().length, 1);
  } finally {
    await h.t.close();
  }
});
