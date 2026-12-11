// The pure rule of a claim on a slot held by a standing reservation (src/claim-rules.ts): what is claimable, in what order the
// reasons are given, how a claim's state is derived and what the 409 tells the browser. No database, no clock: the facts are
// plain objects. test/claims.test.ts runs the same rule through the API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAIM_CODES, claimState, claimableDto, evaluateClaim, type Collider } from '../src/claim-rules.ts';
import { CLAIM_LIMITS } from '../src/series-rule.ts';

const NOW = '2026-06-15T10:00:00.000Z';
const ANN = 1;
const BEN = 2;
const CAL = 3;

let nextId = 100;
/** A confirmed reservation in the way. By default an occurrence of Ben's series that starts tomorrow and has no drive. */
function collider(over: Partial<Collider> = {}): Collider {
  const id = nextId++;
  return {
    id,
    start: '2026-06-21T08:00:00.000Z',
    end: '2026-06-21T10:00:00.000Z',
    userId: BEN,
    userName: 'Ben',
    seriesId: 7,
    seriesDate: '2026-06-21',
    linked: false,
    ...over,
  };
}

test('one other person\'s unstarted occurrences with no drive are claimable, however many days they are', () => {
  const one = evaluateClaim([collider()], ANN, NOW);
  assert.equal(one.ok, true);
  assert.ok(one.ok && one.holder.id === BEN && one.holder.name === 'Ben' && one.occurrences.length === 1);
  const several = evaluateClaim([collider({ seriesDate: '2026-06-21' }), collider({ start: '2026-06-22T08:00:00.000Z', end: '2026-06-22T10:00:00.000Z', seriesDate: '2026-06-22' })], ANN, NOW);
  assert.ok(several.ok && several.occurrences.length === 2, 'a claim over two days of the same holder is one claim');
  const twoSeries = evaluateClaim([collider({ seriesId: 7 }), collider({ seriesId: 8, start: '2026-06-22T08:00:00.000Z', end: '2026-06-22T10:00:00.000Z' })], ANN, NOW);
  assert.ok(twoSeries.ok, 'one holder may own several series: it is the person who answers');
});

test('every other situation is a plain 409, with the reason it is not claimable', () => {
  assert.deepEqual(evaluateClaim([], ANN, NOW), { ok: false, reason: 'none' }, 'a free slot has nothing to ask for');
  assert.deepEqual(evaluateClaim([collider({ seriesId: null, seriesDate: null })], ANN, NOW), { ok: false, reason: 'one_off' }, 'a one-off reservation is not a standing reservation');
  assert.deepEqual(evaluateClaim([collider({ userId: ANN, userName: 'Ann' })], ANN, NOW), { ok: false, reason: 'own' }, 'your own standing reservation is yours to change');
  assert.deepEqual(evaluateClaim([collider(), collider({ userId: CAL, userName: 'Cal', seriesId: 9 })], ANN, NOW), { ok: false, reason: 'several_holders' }, 'two people cannot both answer one question');
  assert.deepEqual(evaluateClaim([collider({ start: '2026-06-15T09:00:00.000Z', end: '2026-06-15T12:00:00.000Z' })], ANN, NOW), { ok: false, reason: 'started' }, 'a started occurrence is history');
  assert.deepEqual(evaluateClaim([collider({ start: NOW })], ANN, NOW), { ok: false, reason: 'started' }, 'starting this very moment has started');
  assert.deepEqual(evaluateClaim([collider({ linked: true })], ANN, NOW), { ok: false, reason: 'linked' }, 'a drive is linked to it (a draft included)');
});

test('one thing in the way that is not claimable makes the whole slot not claimable', () => {
  const oneOff = collider({ seriesId: null, seriesDate: null, userId: CAL, userName: 'Cal' });
  assert.equal(evaluateClaim([collider(), oneOff], ANN, NOW).ok, false, 'an occurrence and a one-off together');
  assert.equal(evaluateClaim([collider(), collider({ linked: true })], ANN, NOW).ok, false, 'an occurrence and a linked one');
  assert.equal(evaluateClaim([collider(), collider({ userId: ANN, userName: 'Ann' })], ANN, NOW).ok, false, 'an occurrence of the holder and one of your own');
});

test('the reasons are given worst first, so the answer does not depend on the order of the list', () => {
  const oneOff = collider({ seriesId: null, seriesDate: null });
  const own = collider({ userId: ANN, userName: 'Ann' });
  const started = collider({ start: '2026-06-15T09:00:00.000Z' });
  assert.equal((evaluateClaim([started, oneOff], ANN, NOW) as { reason: string }).reason, 'one_off');
  assert.equal((evaluateClaim([oneOff, started], ANN, NOW) as { reason: string }).reason, 'one_off');
  assert.equal((evaluateClaim([started, own], ANN, NOW) as { reason: string }).reason, 'own');
  assert.equal((evaluateClaim([collider({ linked: true }), collider({ userId: CAL })], ANN, NOW) as { reason: string }).reason, 'several_holders');
});

test('the approval names the holder: the same colliders of somebody else are another_holder, and a free slot stays free', () => {
  assert.ok(evaluateClaim([collider()], ANN, NOW, BEN).ok);
  assert.deepEqual(evaluateClaim([collider({ userId: CAL, userName: 'Cal' })], ANN, NOW, BEN), { ok: false, reason: 'other_holder' }, 'the occurrence now belongs to somebody else');
  assert.deepEqual(evaluateClaim([], ANN, NOW, BEN), { ok: false, reason: 'none' });
  assert.deepEqual(evaluateClaim([collider({ seriesId: null, seriesDate: null })], ANN, NOW, BEN), { ok: false, reason: 'one_off' }, 'an occurrence that was detached into a one-off is not claimable any more');
});

test('the rule does not change the list it is given, and the claimable DTO has exactly what the browser needs', () => {
  const list = [collider(), collider({ seriesDate: '2026-06-22', start: '2026-06-22T08:00:00.000Z', end: '2026-06-22T10:00:00.000Z' })];
  const copy = JSON.stringify(list);
  const verdict = evaluateClaim(list, ANN, NOW);
  assert.equal(JSON.stringify(list), copy);
  assert.ok(verdict.ok);
  assert.notEqual(verdict.occurrences, list, 'a copy, so the caller cannot be surprised by a later change');
  const dto = claimableDto(verdict);
  assert.deepEqual(Object.keys(dto), ['holder', 'occurrences']);
  assert.deepEqual(dto.holder, { id: BEN, name: 'Ben' });
  assert.deepEqual(dto.occurrences[0], { id: list[0]!.id, seriesId: 7, date: '2026-06-21', start: '2026-06-21T08:00:00.000Z', end: '2026-06-21T10:00:00.000Z' });
  assert.deepEqual(Object.keys(dto.occurrences[0]!), ['id', 'seriesId', 'date', 'start', 'end'], 'no linked flag, no names of other people');
});

test('a claim is open until its start, then lapsed, like a suggestion; confirmed and declined are what they say', () => {
  const row = (status: 'confirmed' | 'pending' | 'declined', start_utc: string) => ({ status, start_utc });
  assert.equal(claimState(row('pending', '2026-06-21T08:00:00.000Z'), NOW), 'open');
  assert.equal(claimState(row('pending', '2026-06-15T10:00:00.001Z'), NOW), 'open', 'one millisecond before its start');
  assert.equal(claimState(row('pending', NOW), NOW), 'expired', 'at its start it has lapsed');
  assert.equal(claimState(row('pending', '2026-06-15T09:00:00.000Z'), NOW), 'expired');
  assert.equal(claimState(row('confirmed', '2026-06-21T08:00:00.000Z'), NOW), 'confirmed');
  assert.equal(claimState(row('confirmed', '2026-06-01T08:00:00.000Z'), NOW), 'confirmed', 'a confirmed claim never lapses');
  assert.equal(claimState(row('declined', '2026-06-21T08:00:00.000Z'), NOW), 'declined');
});

test('the claim constants live in one table and the error codes are four distinct words', () => {
  assert.equal(CLAIM_LIMITS.maxOpenPerRequester, 5);
  assert.deepEqual(Object.values(CLAIM_CODES).sort(), ['claim_duplicate', 'claim_limit', 'claim_no_longer_possible', 'claim_not_editable']);
});
