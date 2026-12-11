import { get } from '../api.js';
import { h } from '../dom.js';
import { S } from '../strings.js';
import { emptyState } from '../ui.js';
import { reservationCard } from './agenda.js';

export const live = true;

/**
 * Suggestions waiting for my answer, and the ones I sent to others.
 * @param {import('../api.js').App} app
 * @returns {Promise<HTMLElement>}
 */
export async function render(app) {
  /** @type {import('../api.js').InboxAnswer} */
  const { incoming, outgoing, claimsIn = [], claimsOut = [] } = await get('/api/inbox');
  return h('div', { class: 'inbox' }, [
    // Aanvragen for my vaste reserveringen come first: each one takes a date away when I agree.
    claimsIn.length === 0 ? null : [h('h2', { text: S.inbox.claimsIn }), h('div', { class: 'cols' }, claimsIn.map((r) => reservationCard(app, r, false)))],
    h('h2', { text: S.inbox.incoming }),
    incoming.length === 0 ? emptyState({ text: claimsIn.length === 0 ? S.inbox.nothingIncoming : S.inbox.nothingElseIncoming }) : h('div', { class: 'cols' }, incoming.map((r) => reservationCard(app, r, false))),
    // What I wait for comes after what waits for me. My aanvragen come before the (often empty) list of suggestions, so the one
    // I just sent is on screen when the form brings me here, also on a 320 px phone.
    claimsOut.length === 0 ? null : [h('h2', { text: S.inbox.claimsOut }), h('div', { class: 'cols' }, claimsOut.map((r) => reservationCard(app, r, r.status === 'declined' || r.status === 'expired')))],
    h('h2', { text: S.inbox.outgoing }),
    outgoing.length === 0 ? emptyState({ text: S.inbox.nothingOutgoing }) : h('div', { class: 'cols' }, outgoing.map((r) => reservationCard(app, r, r.status === 'expired' || r.status === 'declined'))),
  ]);
}
