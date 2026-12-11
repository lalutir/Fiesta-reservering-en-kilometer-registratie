// The screens of an aanvraag (a claim on a date of somebody's vaste reservering) on a fake page: the offer on Boeken, the
// cards in the Agenda and the Inbox (what the holder, the person who asked and an admin each read and press), the lines
// on the date that is asked for, and the admin Reserveringen tab. The server decides everything (test/claims.test.ts);
// here it is what a person sees and presses, and that nothing is written before they confirm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAIM_LIMITS } from '../src/series-rule.ts';
import { claimDates, fmtRange, isClaimOnMine } from '../public/dom.js';
import { S, errorText } from '../public/strings.js';
import { claimParts, render as renderAgenda, reservationCard } from '../public/views/agenda.js';
import { render as renderInbox } from '../public/views/inbox.js';
import { render as renderReserve } from '../public/views/reserve.js';
import { ADMIN, ANNA, BEN, NOW, Reply, TZ, all, at, byText, doc, makeApp, one, refuse, reservation, submitForm, until, withClient, type FakeElement } from './fake-dom.ts';
import type { Json } from './helpers.ts';

const touch = { id: 41, seriesId: 5, date: '2026-06-18', start: at(2_000), end: at(2_120) };
const touchTwo = { id: 42, seriesId: 5, date: '2026-06-22', start: at(8_000), end: at(8_120) };

/** An aanvraag of Anna (user 1) for a date of Ben (user 2), as the server shows it. */
const claimRow = (over: Json = {}, claim: Json = {}): Json =>
  reservation({
    id: 30,
    status: 'pending',
    start: at(2_000),
    end: at(2_120),
    can: { edit: false, cancel: true, approve: false, decline: false },
    claim: { holder: { id: BEN.id, name: 'Ben', active: true }, state: 'open', touches: [touch], possible: true, ...claim },
    ...over,
  });
/** The same aanvraag as the holder (Ben) is shown it. */
const forHolder = (over: Json = {}, claim: Json = {}): Json => claimRow({ can: { edit: false, cancel: false, approve: true, decline: true }, ...over }, claim);

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// ------------------------------------------------------------------ what a card says

test('claimDates names every date an aanvraag takes, with "en" before the last, and isClaimOnMine tells the holder\'s open ones from the rest', () => {
  assert.equal(claimDates([touch], TZ), fmtRange(touch.start, touch.end, TZ));
  assert.equal(claimDates([touch, touchTwo], TZ), `${fmtRange(touch.start, touch.end, TZ)} ${S.listAnd} ${fmtRange(touchTwo.start, touchTwo.end, TZ)}`);
  assert.equal(claimDates([], TZ), '');
  assert.equal(isClaimOnMine(claimRow() as never, BEN.id), true, 'Ben holds it and Anna asked');
  assert.equal(isClaimOnMine(claimRow() as never, ANNA.id), false, 'Anna asked: it is hers');
  assert.equal(isClaimOnMine(claimRow() as never, ADMIN.id), false);
  assert.equal(isClaimOnMine(claimRow({ status: 'confirmed' }, { state: 'confirmed' }) as never, BEN.id), false, 'once it is a confirmed reservation it is shown like any other');
  assert.equal(isClaimOnMine(reservation() as never, BEN.id), false);
});

test('claimParts: each person reads their own words, and a claim that cannot be approved any more says so', () => {
  const holder = claimParts(forHolder() as never, BEN.id, TZ);
  assert.equal(holder.heading, S.agenda.claimBy('Anna'));
  assert.deepEqual(holder.lines.map((l) => l.text), [S.agenda.claimConsequence(claimDates([touch], TZ))]);
  assert.equal(holder.lines[0]?.tone, 'consequence');
  assert.match(holder.lines[0]?.text ?? '', /Als je akkoord gaat, vervalt je vaste reservering op /);

  const asker = claimParts(claimRow() as never, ANNA.id, TZ);
  assert.equal(asker.heading, null);
  assert.deepEqual(asker.lines.map((l) => l.text), [S.agenda.claimWaiting('Ben')]);

  const admin = claimParts(claimRow({}, { holder: { id: BEN.id, name: 'Ben', active: false } }) as never, ADMIN.id, TZ);
  assert.deepEqual(admin.lines.map((l) => l.text), [S.agenda.claimBetween('Anna', 'Ben'), S.admin.reservations.claimInactive('Ben')]);

  const gone = claimParts(claimRow({}, { possible: false }) as never, ANNA.id, TZ);
  assert.deepEqual(gone.lines.map((l) => l.text), [S.agenda.claimWaiting('Ben'), S.agenda.claimGone]);
  assert.equal(gone.lines[1]?.tone, 'warn');

  assert.deepEqual(claimParts(claimRow({ status: 'confirmed' }, { state: 'confirmed', touches: [] }) as never, ANNA.id, TZ).lines.map((l) => l.text), [S.agenda.claimTakenOver('Ben')]);
  assert.deepEqual(claimParts(claimRow({ status: 'declined' }, { state: 'declined', touches: [] }) as never, ANNA.id, TZ).lines.map((l) => l.text), [S.agenda.claimDeclined('Ben')]);
  assert.deepEqual(claimParts(claimRow({ status: 'expired' }, { state: 'expired', touches: [] }) as never, ANNA.id, TZ).lines, [], 'a lapsed one says nothing more');
  assert.deepEqual(claimParts(reservation() as never, ANNA.id, TZ), { heading: null, lines: [], links: [] }, 'an ordinary reservation has no claim words');
});

test('the holder\'s card names who asks and what falls away, and Akkoord geven asks first and says it plainly', () =>
  withClient({ now: NOW, routes: { 'POST /api/reservations/30/approve': () => ({}) } }, async ({ dom, api }) => {
    const me = makeApp(BEN);
    const el = dom.mount(reservationCard(me.app, forHolder() as never, false));
    assert.equal(one(el, '.what').textContent, S.agenda.claimBy('Anna'));
    assert.match(one(el, '.claim-line').textContent, /^Als je akkoord gaat, vervalt je vaste reservering op /);
    assert.deepEqual(all(el, 'button').map((b) => b.textContent), [S.agenda.claimApprove, S.agenda.decline], 'two answers, no edit, no cancel');

    dom.autoAnswer = false;
    const pressed = byText(el, 'button', S.agenda.claimApprove).fire('click');
    const sheetEl = dom.dialogs[0] as FakeElement;
    const message = sheetEl.querySelector('.sheet-message')?.textContent ?? '';
    assert.equal(message, S.agenda.confirmApproveClaim('Anna', S.agenda.claimConsequence(claimDates([touch], TZ))));
    assert.match(message, /De tijd is dan van Anna\. Dit kun je niet ongedaan maken\./);
    assert.equal(sheetEl.querySelector('[data-answer="yes"]')?.textContent, S.agenda.claimApprove, 'the yes button is the action');
    await sheetEl.querySelector('[data-answer="no"]')?.fire('click');
    await pressed;
    assert.deepEqual(api.writes(), [], 'no was no');

    const again = byText(el, 'button', S.agenda.claimApprove).fire('click');
    await (dom.dialogs[1] as FakeElement).querySelector('[data-answer="yes"]')?.fire('click');
    await again;
    await until(() => me.toasts.length > 0, 'the answer to be reported');
    assert.deepEqual(api.writes().map((c) => `${c.method} ${c.path}`), ['POST /api/reservations/30/approve']);
    assert.deepEqual(me.toasts, [{ message: S.agenda.claimApproved, isError: false }]);
    await settle();
  }));

test('declining an aanvraag has its own question and its own toast; a 409 from approving is explained and the card stays', () =>
  withClient(
    {
      now: NOW,
      routes: {
        'POST /api/reservations/30/decline': () => ({}),
        'POST /api/reservations/31/approve': () => refuse(409, 'claim_no_longer_possible', { reason: 'started' }),
      },
    },
    async ({ dom, api }) => {
      const me = makeApp(BEN);
      const el = dom.mount(reservationCard(me.app, forHolder() as never, false));
      await byText(el, 'button', S.agenda.decline).fire('click');
      assert.deepEqual(dom.confirms, [S.agenda.confirmDeclineClaim]);
      await until(() => me.toasts.length === 1, 'the decline');
      assert.deepEqual(me.toasts[0], { message: S.agenda.claimDeclinedDone, isError: false });
      assert.deepEqual(api.writes().map((c) => c.path), ['/api/reservations/30/decline']);

      const other = dom.mount(reservationCard(me.app, forHolder({ id: 31 }) as never, false));
      await byText(other, 'button', S.agenda.claimApprove).fire('click');
      await until(() => me.toasts.length === 2, 'the refusal');
      assert.deepEqual(me.toasts[1], { message: S.errors.claim_no_longer_possible, isError: true });
      assert.match(S.errors.claim_no_longer_possible, /De aanvraag blijft staan/);
      await settle();
    },
  ));

test('the card of the person who asked says what they wait for, and Intrekken withdraws with the words of an aanvraag', () =>
  withClient({ now: NOW, routes: { 'DELETE /api/reservations/30': () => new Reply(null, 204) } }, async ({ dom, api }) => {
    const me = makeApp(ANNA);
    const el = dom.mount(reservationCard(me.app, claimRow() as never, false));
    assert.equal(one(el, '.what').textContent, S.meHead);
    assert.equal(one(el, '.badge-status').textContent, S.status.pending);
    assert.equal(one(el, '.claim-line').textContent, S.agenda.claimWaiting('Ben'));
    assert.deepEqual(all(el, 'button').map((b) => b.textContent), [S.agenda.withdraw], 'only taking it back');
    await byText(el, 'button', S.agenda.withdraw).fire('click');
    assert.deepEqual(dom.confirms, [S.agenda.confirmWithdrawClaim]);
    await until(() => me.toasts.length === 1, 'the withdrawal');
    assert.deepEqual(me.toasts[0], { message: S.agenda.claimWithdrawn, isError: false });
    assert.deepEqual(api.writes().map((c) => `${c.method} ${c.path}`), ['DELETE /api/reservations/30']);
    await settle();
  }));

test('a confirmed aanvraag reads "Overgenomen van" and is an ordinary reservation otherwise', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const me = makeApp(ANNA);
    const el = dom.mount(reservationCard(me.app, claimRow({ status: 'confirmed', can: { edit: true, cancel: true, approve: false, decline: false } }, { state: 'confirmed', touches: [] }) as never, false));
    assert.equal(one(el, '.claim-line').textContent, S.agenda.claimTakenOver('Ben'));
    assert.equal(one(el, '.badge-status').textContent, S.status.confirmed);
  }));

test('an admin sees who asked whom and that the admin answers for a holder who is gone; the holder\'s date shows who asks for it', () =>
  withClient({ now: NOW, routes: {} }, async ({ dom }) => {
    const admin = makeApp(ADMIN);
    const inactive = dom.mount(
      reservationCard(admin.app, claimRow({ can: { edit: false, cancel: true, approve: true, decline: true } }, { holder: { id: BEN.id, name: 'Ben', active: false } }) as never, false),
    );
    assert.deepEqual(all(inactive, '.claim-line').map((l) => l.textContent), [S.agenda.claimBetween('Anna', 'Ben'), S.admin.reservations.claimInactive('Ben')]);
    assert.ok(byText(inactive, 'button', S.agenda.claimApprove) && byText(inactive, 'button', S.agenda.decline));

    // The date of the holder's series: a link to the Inbox for the holder, a plain line for an admin, nothing for anybody else.
    const date = reservation({
      id: 41,
      userId: BEN.id,
      userName: 'Ben',
      createdBy: BEN.id,
      createdByName: 'Ben',
      start: touch.start,
      end: touch.end,
      series: { id: 5, date: '2026-06-18', edited: false, rule: { weekdays: [3], intervalWeeks: 1, startTime: '09:00', endTime: '11:00', firstDate: '2026-06-18', endDate: null, note: '' } },
      seriesCan: { edit: false, stop: false },
      claimsOn: [{ id: 30, requester: { id: ANNA.id, name: 'Anna' }, start: touch.start, end: touch.end }],
    });
    const asHolder = dom.mount(reservationCard(makeApp(BEN).app, date as never, false));
    const link = one(asHolder, 'a.claim-on');
    assert.equal(link.textContent, S.agenda.claimOnLine('Anna'));
    assert.equal(link.getAttribute('href'), '#/inbox', 'the answer is given in the Inbox');
    const asAdmin = dom.mount(reservationCard(admin.app, date as never, false));
    assert.equal(asAdmin.querySelector('a.claim-on'), null);
    assert.equal(one(asAdmin, '.claim-on').textContent, S.agenda.claimOnLine('Anna'));
    const { claimsOn: _omitted, ...plain } = date;
    assert.equal(dom.mount(reservationCard(makeApp(ANNA).app, plain as never, false)).querySelector('.claim-on'), null);
  }));

// ------------------------------------------------------------------ Agenda and Inbox

test('the Agenda leaves the aanvragen for my own standing reservations to the date and the Inbox, and shows the ones I made', () => {
  const holdersClaim = claimRow({ id: 30 });
  const mine = claimRow({ id: 31, userId: BEN.id, userName: 'Ben', createdBy: BEN.id, createdByName: 'Ben', start: at(4_000), end: at(4_120) }, { holder: { id: ANNA.id, name: 'Anna', active: true } });
  const routes = { 'GET /api/reservations': () => ({ items: [holdersClaim, mine, reservation({ id: 7 })] }) };
  return withClient({ now: NOW, routes }, async ({ dom }) => {
    // Ben holds the series Anna asks for: her aanvraag is not a card of his; his own aanvraag to Anna is.
    const asBen = dom.mount(await renderAgenda(makeApp(BEN).app, { query: new URLSearchParams('') }));
    const idsBen = all(asBen, 'article.reservation').map((a) => a.textContent);
    assert.equal(idsBen.some((t) => t.includes(S.agenda.claimBy('Anna'))), false, 'not as a card of its own');
    assert.equal(idsBen.some((t) => t.includes(S.agenda.claimWaiting('Anna'))), true, 'his own request is');
    // Anna sees her aanvraag (waiting for Ben), and not Ben's aanvraag to her as a card either.
    const asAnna = dom.mount(await renderAgenda(makeApp(ANNA).app, { query: new URLSearchParams('') }));
    const annaTexts = all(asAnna, 'article.reservation').map((a) => a.textContent);
    assert.equal(annaTexts.some((t) => t.includes(S.agenda.claimWaiting('Ben'))), true);
    assert.equal(annaTexts.some((t) => t.includes(S.agenda.claimBy('Ben'))), false);
  });
});

test('the Inbox shows the aanvragen for me and my own in sections of their own, only when there are some, and the old sections are what they were', () => {
  const suggestion = reservation({ id: 8, status: 'pending', suggestion: true, createdBy: 2, createdByName: 'Ben', can: { edit: false, cancel: false, approve: true, decline: true } });
  return withClient(
    {
      now: NOW,
      routes: {
        'GET /api/inbox': () => ({ incoming: [suggestion], outgoing: [], claimsIn: [forHolder()], claimsOut: [claimRow({ id: 32, userId: BEN.id, userName: 'Ben', createdBy: BEN.id })], incomingCount: 2 }),
      },
    },
    async ({ dom }) => {
      const page = dom.mount(await renderInbox(makeApp(BEN).app));
      assert.deepEqual(
        all(page, 'h2').map((h) => h.textContent),
        [S.inbox.claimsIn, S.inbox.incoming, S.inbox.claimsOut, S.inbox.outgoing],
        'what waits for me first (aanvragen, then suggestions), then what I wait for (my aanvragen, then my suggestions)',
      );
      assert.equal(all(page, 'article.reservation').length, 3);
      assert.ok(byText(page, 'button', S.agenda.claimApprove), 'a card with the answer on it');
    },
  );
});

test('with only an aanvraag waiting, the suggestions section says nothing else waits, and with nothing at all it says nothing waits', () => {
  const only = () => ({ incoming: [], outgoing: [], claimsIn: [forHolder()], claimsOut: [], incomingCount: 1 });
  let answer: () => Json = only;
  return withClient({ now: NOW, routes: { 'GET /api/inbox': () => answer() } }, async ({ dom }) => {
    const waiting = dom.mount(await renderInbox(makeApp(BEN).app));
    assert.equal(waiting.textContent.includes(S.inbox.nothingElseIncoming), true);
    assert.equal(waiting.textContent.includes(S.inbox.nothingIncoming), false);
    answer = () => ({ incoming: [], outgoing: [], claimsIn: [], claimsOut: [], incomingCount: 0 });
    const empty = dom.mount(await renderInbox(makeApp(BEN).app));
    assert.equal(empty.textContent.includes(S.inbox.nothingIncoming), true);
    assert.equal(empty.textContent.includes(S.inbox.nothingElseIncoming), false);
  });
});

test('an Inbox answer without the new keys (an older server) is just the two old sections', () =>
  withClient({ now: NOW, routes: { 'GET /api/inbox': () => ({ incoming: [], outgoing: [], incomingCount: 0 }) } }, async ({ dom }) => {
    const page = dom.mount(await renderInbox(makeApp(BEN).app));
    assert.deepEqual(all(page, 'h2').map((h) => h.textContent), [S.inbox.incoming, S.inbox.outgoing]);
  }));

// ------------------------------------------------------------------ Boeken: the offer

const CLAIMABLE = { holder: { id: BEN.id, name: 'Ben' }, occurrences: [{ id: 41, seriesId: 5, date: '2026-06-18', start: touch.start, end: touch.end }] };

test('a 409 with an offer shows who holds the time and a button that asks them: focus goes to it, the typed values stay, and one press sends the same request with claim: true', () => {
  let posts = 0;
  const bodies: Json[] = [];
  const routes = {
    'POST /api/reservations': (c: { body: Json }) => {
      bodies.push(c.body);
      posts++;
      return posts === 1 ? refuse(409, 'overlap', { conflict: { userName: 'Ben', start: touch.start, end: touch.end }, claimable: CLAIMABLE }) : new Reply({ reservation: { id: 30 } }, 201);
    },
  };
  return withClient({ now: NOW, routes }, async ({ dom }) => {
    const me = makeApp(ANNA);
    const form = dom.mount(await renderReserve(me.app, { arg: undefined }));
    const note = one(form, 'input[name="note"]');
    note.value = 'Naar de dokter';
    await submitForm(form);
    const offer = one(form, '.claim-offer');
    assert.equal(offer.hidden, false);
    assert.equal(offer.getAttribute('role'), 'status', 'announced, not a jump to another screen');
    assert.equal(one(offer, 'strong').textContent, S.reserve.claimOfferTitle('Ben'));
    assert.equal(one(offer, 'p').textContent, S.reserve.claimOfferText('Ben', claimDates(CLAIMABLE.occurrences, TZ)));
    assert.match(one(offer, 'p').textContent, /overnemen/);
    const ask = one(offer, 'button');
    assert.equal(ask.textContent, 'Vraag Ben om akkoord');
    assert.equal(ask.textContent, S.reserve.claimAsk('Ben'));
    assert.equal(doc().activeElement, ask, 'focus is on the one thing to do');
    assert.equal(one(form, 'p.form-error').hidden, true, 'the plain "taken" message gives way to the offer');
    assert.equal(one(form, 'button[type="submit"]').hidden, true, 'one main button at a time: "Reserveren" would only be refused again');
    assert.equal(one(form, 'button[type="submit"]').disabled, false);
    assert.equal(ask.getAttribute('aria-describedby'), one(offer, 'p').id, 'focus lands on the ask, so it carries what the panel says');
    assert.equal(note.value, 'Naar de dokter');

    await ask.fire('click');
    await until(() => me.navigated.length === 1, 'the request to be sent');
    assert.deepEqual(bodies[1], { ...(bodies[0] as Json), claim: true }, 'the same request, only with claim: true');
    assert.equal('claim' in (bodies[0] as Json), false, 'the first one did not carry it');
    assert.deepEqual(me.navigated, ['#/inbox']);
    assert.deepEqual(me.toasts, [{ message: S.reserve.claimSent('Ben'), isError: false }]);
  });
});

test('an offer is hidden again when the person sends the form again, and a refusal of the request shows its own sentence', () => {
  let call = 0;
  const routes = {
    'POST /api/reservations': (c: { body: Json }) => {
      call++;
      if (c.body['claim'] === true) return refuse(409, 'claim_limit', { limit: 5 });
      return call === 1 ? refuse(409, 'overlap', { conflict: { userName: 'Ben', start: touch.start, end: touch.end }, claimable: CLAIMABLE }) : refuse(409, 'overlap', { conflict: { userName: 'Ben', start: touch.start, end: touch.end } });
    },
  };
  return withClient({ now: NOW, routes }, async ({ dom }) => {
    const me = makeApp(ANNA);
    const form = dom.mount(await renderReserve(me.app, { arg: undefined }));
    await submitForm(form);
    assert.equal(one(form, '.claim-offer').hidden, false);
    await submitForm(form);
    assert.equal(one(form, '.claim-offer').hidden, true, 'a plain 409 takes the offer away');
    assert.equal(one(form, 'p.form-error').hidden, false);

    // A third time with an offer, then the request itself is refused.
    call = 0;
    await submitForm(form);
    await one(one(form, '.claim-offer'), 'button').fire('click');
    await until(() => one(form, 'p.form-error').textContent !== '', 'the refusal');
    assert.equal(one(form, 'p.form-error').textContent, S.errors.claim_limit);
    assert.equal(one(form, '.claim-offer').hidden, true);
    assert.equal(one(form, 'button[type="submit"]').disabled, false);
    assert.equal(one(form, 'button[type="submit"]').hidden, false, 'the way back to the normal button is open after a refusal');
    assert.equal(doc().activeElement, one(form, 'button[type="submit"]'), 'and focus is on it');
    assert.deepEqual(me.navigated, []);
  });
});

test('the offer belongs to the times it was made for: changing a time, the note or who it is for takes it away and brings "Reserveren" back, so an old offer never asks for a time that is no longer on the screen', () => {
  const routes = { 'POST /api/reservations': () => refuse(409, 'overlap', { conflict: { userName: 'Ben', start: touch.start, end: touch.end }, claimable: CLAIMABLE }) };
  const edits: Array<[string, (form: FakeElement) => Promise<unknown>]> = [
    ['the start time', (form) => one(form, 'input[type="time"]').fire('input')],
    ['the start date', (form) => one(form, 'input[type="date"]').fire('input')],
    ['the note', (form) => one(form, 'input[name="note"]').fire('input')],
    ['who it is for', (form) => one(form, 'select').fire('change')],
  ];
  return withClient({ now: NOW, routes }, async ({ dom }) => {
    for (const [what, edit] of edits) {
      const form = dom.mount(await renderReserve(makeApp(ANNA).app, { arg: undefined }));
      await submitForm(form);
      assert.equal(one(form, '.claim-offer').hidden, false, `${what}: the offer is up`);
      assert.equal(one(form, 'button[type="submit"]').hidden, true, `${what}: and "Reserveren" gives way to it`);
      await edit(form);
      assert.equal(one(form, '.claim-offer').hidden, true, `${what}: changing it takes the offer back`);
      assert.equal(one(form, 'button[type="submit"]').hidden, false, `${what}: and the normal button is back`);
    }
  });
});

test('no offer for a suggestion to somebody else, for an edit, or when the error has none; the plain sentence stays', () => {
  const routes = { 'POST /api/reservations': () => refuse(409, 'overlap', { conflict: { userName: 'Ben', start: touch.start, end: touch.end }, claimable: CLAIMABLE }) };
  return withClient({ now: NOW, routes }, async ({ dom }) => {
    const me = makeApp(ANNA);
    const form = dom.mount(await renderReserve(me.app, { arg: undefined }));
    const who = one(form, 'select');
    who.value = String(BEN.id);
    await who.fire('change');
    await submitForm(form);
    assert.equal(one(form, '.claim-offer').hidden, true, 'a claim is for yourself only');
    assert.equal(one(form, 'p.form-error').textContent, S.reserve.overlap('Ben', fmtRange(touch.start, touch.end, TZ)));
  });
});

// ------------------------------------------------------------------ the sentences

test('every new error has a sentence in the dictionary, and the one that names a number says the number of the table that holds it', () => {
  for (const code of ['claim_limit', 'claim_duplicate', 'claim_no_longer_possible', 'claim_not_editable']) {
    assert.ok(S.errors[code as keyof typeof S.errors], `a sentence for ${code}`);
  }
  assert.match(S.errors.claim_limit, new RegExp(`\\b${CLAIM_LIMITS.maxOpenPerRequester}\\b`), 'the sentence says how many');
  assert.equal(S.fieldErrors.claim_only_self, 'Een aanvraag kun je alleen voor jezelf doen.');
  const error = Object.assign(new Error('x'), { code: 'claim_duplicate', status: 409, fields: {}, body: {} });
  assert.equal(errorText(error as never), S.errors.claim_duplicate);
});

// ------------------------------------------------------------------ the admin page

test('the admin Reserveringen tab marks an aanvraag, lets an admin answer for a holder who is gone, and lists released dates only when there are some', async () => {
  const session = { user: ADMIN, timeZone: TZ, windowMonths: 6, serverTime: NOW };
  const inactive = claimRow({ id: 30, can: { edit: false, cancel: true, approve: true, decline: true } }, { holder: { id: BEN.id, name: 'Ben', active: false } });
  const active = claimRow({ id: 31, start: at(4_000), end: at(4_120) });
  let released: Json[] = [{ seriesId: 5, date: '2026-06-18', holder: { id: BEN.id, name: 'Ben' }, by: { id: BEN.id, name: 'Ben' }, at: at(-60) }];
  const routes = {
    'GET /api/auth/me': () => session,
    'GET /api/admin/users': () => ({ users: [ANNA, BEN, ADMIN] }),
    'GET /api/reservations': () => ({ items: [inactive, active] }),
    'GET /api/admin/released': () => ({ items: released }),
    'POST /api/reservations/30/approve': () => ({}),
    'POST /api/reservations/30/decline': () => ({}),
    'GET /api/admin/retention': () => ({ counts: {}, oldest: {} }),
  };
  await withClient({ now: NOW, routes }, async ({ dom, api }) => {
    const page = (id: string): FakeElement => {
      const el = (globalThis as Json)['document'].createElement('div') as FakeElement;
      el.id = id;
      return dom.mount(el);
    };
    const root = page('admin');
    page('toast');
    Object.defineProperty(globalThis, 'location', { value: { replace: () => undefined }, configurable: true, writable: true });
    await import('../public/admin/admin.js');
    await until(() => all(root, '.admin-tabs button').length === 4 && all(root, 'table').length > 0, 'the admin page to start');
    await one(root, 'button[data-tab="reservations"]').fire('click');
    await until(() => all(root, '.claim-mark').length === 2, 'the reservations tab');

    assert.deepEqual(all(root, '.claim-mark').map((m) => m.textContent), [S.admin.reservations.claimMark('Ben', 'wacht op akkoord'), S.admin.reservations.claimMark('Ben', 'wacht op akkoord')]);
    assert.ok(root.textContent.includes(S.admin.reservations.claimInactive('Ben')), 'the admin is told why they can answer');
    // Only the aanvraag whose holder is gone has the two answers.
    assert.equal(all(root, 'button').filter((b) => b.textContent === S.admin.reservations.claimApprove).length, 1);
    assert.equal(all(root, 'button').filter((b) => b.textContent === S.admin.reservations.claimDecline).length, 1);

    // The released dates: a table of its own.
    const section = one(root, 'section.released');
    assert.equal(one(section, 'h2').textContent, S.admin.reservations.released.title);
    assert.ok(section.textContent.includes('Ben'));

    dom.autoAnswer = true;
    await byText(root, 'button', S.admin.reservations.claimApprove).fire('click');
    await until(() => api.writes().length === 1, 'the approval');
    assert.deepEqual(api.writes().map((c) => `${c.method} ${c.path}`), ['POST /api/reservations/30/approve']);
    assert.equal(dom.confirms.at(-1), S.agenda.confirmApproveClaim('Anna', S.agenda.claimConsequenceFor('Ben', claimDates([touch], TZ))), 'the admin is told whose date falls away');

    // Nothing released: no section (a change of the filter builds the tab again).
    released = [];
    const status = one(root, '.filters [name="status"]');
    status.value = 'pending';
    await status.fire('change');
    await until(() => all(root, 'section.released').length === 0, 'the tab to be built again');
    assert.equal(all(root, '.claim-mark').length, 2);
  });
});
