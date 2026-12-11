// Edges of the claims on a slot held by a standing reservation that test/claims.test.ts does not reach. Each test is
// one rule of the request that had no test of its own: what the assumptions say about an individually edited
// occurrence, a claim that covers only part of an occurrence ("no shortening or splitting"), a holder with more than one
// standing reservation, a draft as the linked drive, the request shapes around `claim`, and what happens to a date that
// was given away after the person who took it cancels again.
//
// The clock is 12:00 on Monday 15 June 2026 in Amsterdam (10:00 UTC, summer time). Ben holds Mondays and Thursdays
// 09:00 to 11:00 local; his first occurrence is Thursday 18 June (07:00 to 09:00 UTC), then Monday 22 June.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { one } from '../src/db.ts';
import { extendSeries } from '../src/series.ts';
import { createHousehold, insertDraft, type Client, type Household, type Json, type Reply } from './helpers.ts';

const MON = 0;
const THU = 3;
const THU_START = '2026-06-18T07:00:00.000Z';
const THU_END = '2026-06-18T09:00:00.000Z';

const seriesBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ weekdays: [MON, THU], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-15', ...over });

async function benSeries(h: Household, over: Record<string, unknown> = {}): Promise<number> {
  const res = await h.ben.post('/api/series', seriesBody(over));
  assert.equal(res.status, 201, res.text);
  return res.body.series.id as number;
}

const occurrenceOn = (h: Household, date: string, seriesId?: number): { id: number; start_utc: string; end_utc: string; series_edited: number } | undefined =>
  seriesId === undefined
    ? one(h.t.db, 'SELECT id, start_utc, end_utc, series_edited FROM reservations WHERE series_date = ?', date)
    : one(h.t.db, 'SELECT id, start_utc, end_utc, series_edited FROM reservations WHERE series_date = ? AND series_id = ?', date, seriesId);
const row = (h: Household, id: number): Json => one(h.t.db, 'SELECT * FROM reservations WHERE id = ?', id);
const skipOf = (h: Household, seriesId: number, date: string): { reason: string; by_user_id: number | null } | undefined =>
  one(h.t.db, 'SELECT reason, by_user_id FROM reservation_series_skips WHERE series_id = ? AND series_date = ?', seriesId, date);
const ask = (who: Client, start: string, end: string, extra: Record<string, unknown> = {}): Promise<Reply> => who.post('/api/reservations', { start, end, claim: true, ...extra });
const approve = (who: Client, id: number): Promise<Reply> => who.post(`/api/reservations/${id}/approve`, {});

async function claimed(who: Client, start: string, end: string): Promise<number> {
  const res = await ask(who, start, end);
  assert.equal(res.status, 201, res.text);
  return res.body.reservation.id as number;
}

test('an individually edited occurrence ("aangepast") can be claimed and is released like any other, at the time it was moved to', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const before = occurrenceOn(h, '2026-06-18');
    assert.ok(before);
    // Ben moves this one Thursday by an hour: it is "individueel aangepast" now, and still an occurrence of the series.
    const moved = await h.ben.patch(`/api/reservations/${before.id}`, { start: '2026-06-18T08:00:00.000Z', end: '2026-06-18T10:00:00.000Z' });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(occurrenceOn(h, '2026-06-18')?.series_edited, 1, 'the edited mark is set');
    // The offer names the occurrence as it is now.
    const offer = await h.anna.post('/api/reservations', { start: '2026-06-18T08:00:00.000Z', end: '2026-06-18T10:00:00.000Z' });
    assert.equal(offer.status, 409);
    assert.deepEqual(offer.body.error.claimable.occurrences.map((o: Json) => [o.date, o.start, o.end]), [['2026-06-18', '2026-06-18T08:00:00.000Z', '2026-06-18T10:00:00.000Z']]);
    const id = await claimed(h.anna, '2026-06-18T08:00:00.000Z', '2026-06-18T10:00:00.000Z');
    const res = await approve(h.ben, id);
    assert.equal(res.status, 200, res.text);
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined, 'the edited occurrence is gone too');
    assert.deepEqual(skipOf(h, seriesId, '2026-06-18'), { reason: 'released', by_user_id: h.ben.id }, 'and its date is a release, not a cancellation');
    assert.equal(row(h, id).status, 'confirmed');
  } finally {
    await h.t.close();
  }
});

test('a claim that covers only part of an occurrence still releases the whole occurrence: nothing is shortened, split or rebooked', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    // Ben's Thursday is 07:00 to 09:00 UTC; Anna asks for 08:00 to 10:00, which runs past its end.
    const start = '2026-06-18T08:00:00.000Z';
    const end = '2026-06-18T10:00:00.000Z';
    const offer = await h.anna.post('/api/reservations', { start, end });
    assert.equal(offer.status, 409);
    assert.deepEqual(offer.body.error.claimable.occurrences.map((o: Json) => [o.start, o.end]), [[THU_START, THU_END]], 'the offer shows the whole occurrence, not the overlap');
    const id = await claimed(h.anna, start, end);
    assert.equal((await approve(h.ben, id)).status, 200);
    const mine = row(h, id);
    assert.deepEqual([mine.status, mine.start_utc, mine.end_utc], ['confirmed', start, end], 'the claim keeps exactly the times that were asked');
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined, 'no leftover of Ben\'s 07:00 to 09:00, shortened or otherwise');
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released');
    // The hour before the claim, which was Ben's, is simply free now: an ordinary reservation fits, nothing was split off for Ben.
    const early = await h.carla.post('/api/reservations', { start: THU_START, end: start });
    assert.equal(early.status, 201, early.text);
    assert.equal(early.body.reservation.status, 'confirmed');
    // And neither the top-up nor a change of the series books Ben's date again.
    extendSeries(h.t.ctx);
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined);
    const edit = await h.ben.patch(`/api/series/${seriesId}`, { from: '2026-06-17', note: 'changed' });
    assert.equal(edit.status, 200, edit.text);
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined);
  } finally {
    await h.t.close();
  }
});

test('one holder with two standing reservations: a claim over both is one claim, and approving releases a date of each, in its own series', async () => {
  const h = await createHousehold();
  try {
    const morning = await benSeries(h);
    // Ben's second standing reservation follows the first on Thursdays: 11:00 to 13:00 local (09:00 to 11:00 UTC).
    const afternoon = await benSeries(h, { weekdays: [THU], startTime: '11:00', endTime: '13:00' });
    assert.notEqual(morning, afternoon);
    const start = '2026-06-18T08:00:00.000Z';
    const end = '2026-06-18T10:00:00.000Z';
    const offer = await h.anna.post('/api/reservations', { start, end });
    assert.equal(offer.status, 409);
    assert.deepEqual(offer.body.error.claimable.holder, { id: h.ben.id, name: 'Ben' });
    assert.deepEqual(
      offer.body.error.claimable.occurrences.map((o: Json) => [o.seriesId, o.date]),
      [
        [morning, '2026-06-18'],
        [afternoon, '2026-06-18'],
      ],
      'both series of the one holder are listed',
    );
    const id = await claimed(h.anna, start, end);
    assert.equal(one<{ n: number }>(h.t.db, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL')?.n, 1, 'one claim');
    const res = await approve(h.ben, id);
    assert.equal(res.status, 200, res.text);
    assert.equal(occurrenceOn(h, '2026-06-18', morning), undefined);
    assert.equal(occurrenceOn(h, '2026-06-18', afternoon), undefined);
    assert.deepEqual(skipOf(h, morning, '2026-06-18'), { reason: 'released', by_user_id: h.ben.id });
    assert.deepEqual(skipOf(h, afternoon, '2026-06-18'), { reason: 'released', by_user_id: h.ben.id });
    assert.ok(occurrenceOn(h, '2026-06-25', afternoon), 'the next Thursday of each series stays');
    assert.ok(occurrenceOn(h, '2026-06-22', morning));
    // A slot that also touches somebody else's standing reservation is not one holder's: the plain 409.
    const carla = await h.carla.post('/api/series', seriesBody({ weekdays: [THU], startTime: '13:00', endTime: '15:00' }));
    assert.equal(carla.status, 201, carla.text);
    const mixed = await h.anna.post('/api/reservations', { start: '2026-06-25T08:00:00.000Z', end: '2026-06-25T12:00:00.000Z' });
    assert.equal(mixed.status, 409);
    assert.equal('claimable' in mixed.body.error, false, 'Ben and Carla in one slot: nobody to ask');
  } finally {
    await h.t.close();
  }
});

test('a draft counts as a linked drive: the occurrence it hangs on cannot be asked for, and a claim made earlier cannot be approved', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    const occ = occurrenceOn(h, '2026-06-18');
    assert.ok(occ);
    const id = await claimed(h.anna, THU_START, THU_END);
    // Ben starts a draft on the occurrence (he is driving a day early, as a draft linked to it).
    insertDraft(h.t, { userId: h.ben.id, start: '2026-06-15T08:00:00.000Z', reservationId: occ.id });
    const refused = await approve(h.ben, id);
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.body.error.code, 'claim_no_longer_possible');
    assert.equal(refused.body.error.reason, 'linked');
    assert.equal(row(h, id).status, 'pending');
    assert.ok(occurrenceOn(h, '2026-06-18'), 'the occurrence is still there');
    // A new request for the same slot is the plain 409 now.
    const plain = await h.carla.post('/api/reservations', { start: THU_START, end: THU_END });
    assert.equal(plain.status, 409);
    assert.equal('claimable' in plain.body.error, false);
  } finally {
    await h.t.close();
  }
});

test('the shapes of claim: false is the plain offer, your own id is still yours, and a slot that only touches an occurrence is just free', async () => {
  const h = await createHousehold();
  try {
    await benSeries(h);
    // claim: false is the same question as no claim at all: the 409 with the offer, and nothing created.
    const no = await h.anna.post('/api/reservations', { start: THU_START, end: THU_END, claim: false });
    assert.equal(no.status, 409);
    assert.equal(no.body.error.code, 'overlap');
    assert.ok(no.body.error.claimable, 'the offer is there');
    assert.equal(one<{ n: number }>(h.t.db, 'SELECT COUNT(*) AS n FROM reservations WHERE claim_holder_id IS NOT NULL')?.n, 0);
    // Naming yourself as the person is not "for somebody else".
    const own = await ask(h.anna, THU_START, THU_END, { userId: h.anna.id });
    assert.equal(own.status, 201, own.text);
    assert.equal(own.body.reservation.status, 'pending');
    assert.equal(own.body.reservation.claim.holder.id, h.ben.id);
    // Touching ends are not an overlap: the hour after and the hour before Ben's occurrence are free, claim or not.
    for (const [start, end] of [
      [THU_END, '2026-06-18T10:00:00.000Z'],
      ['2026-06-18T06:00:00.000Z', THU_START],
    ] as const) {
      const free = await ask(h.carla, start, end);
      assert.equal(free.status, 201, free.text);
      assert.equal(free.body.reservation.status, 'confirmed', 'nothing in the way: a reservation, not a claim');
      assert.equal('claim' in free.body.reservation, false);
    }
  } finally {
    await h.t.close();
  }
});

test('a date that was given away stays given away when the person who took it cancels it, and the next claim for that slot confirms by itself', async () => {
  const h = await createHousehold();
  try {
    const seriesId = await benSeries(h);
    const first = await claimed(h.anna, THU_START, THU_END);
    h.t.clock.advance(60_000);
    const second = await claimed(h.carla, THU_START, THU_END);
    assert.equal((await approve(h.ben, first)).status, 200);
    assert.equal(row(h, second).status, 'pending', 'the slot is Anna\'s now');
    // Anna does not need the time after all and cancels her taken-over reservation (an ordinary cancel).
    const cancel = await h.anna.del(`/api/reservations/${first}`);
    assert.equal(cancel.status, 204);
    // The slot is free, so the claim that waited for it is confirmed in the same change: nobody has to approve it again.
    assert.equal(row(h, second).status, 'confirmed');
    assert.equal(row(h, second).user_id, h.carla.id);
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released', 'Anna\'s cancel did not turn the release into a cancellation');
    // Carla cancels too. The slot is free and Ben's date is still not booked again: it was given away once.
    assert.equal((await h.carla.del(`/api/reservations/${second}`)).status, 204);
    extendSeries(h.t.ctx);
    assert.equal(occurrenceOn(h, '2026-06-18'), undefined);
    assert.equal(skipOf(h, seriesId, '2026-06-18')?.reason, 'released');
    assert.equal((await h.anna.post('/api/reservations', { start: THU_START, end: THU_END })).status, 201, 'an ordinary reservation can have it now');
  } finally {
    await h.t.close();
  }
});
