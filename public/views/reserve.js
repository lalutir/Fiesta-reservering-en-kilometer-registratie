import { get, patch, post } from '../api.js';
import { claimDates, dateTimeField, driverSelect, field, focusFirstInvalid, h, nextFullHour, readRange, saveErrorText, showFieldErrors } from '../dom.js';
import { persistForm, restoredLine } from '../drafts.js';
import { askPreview, livePreview, previewPanel, saveErrorText as seriesErrorText, seriesFields } from '../seriesform.js';
import { S } from '../strings.js';
import { button, linkButton, segmented } from '../ui.js';

// A form: never re-rendered in the background, so typing is not lost.
export const live = false;

/**
 * New reservation / suggestion, or (with an id in the route) edit one. A new one is a single reservation (Eenmalig) or a
 * weekly rule (Wekelijks, a vaste reservering) for yourself; #/reserve?mode=weekly opens the second.
 * @param {import('../api.js').App} app
 * @param {{ arg: string | undefined, query?: URLSearchParams }} route
 * @returns {Promise<HTMLElement>}
 */
export async function render(app, route) {
  const me = app.session.user;
  const editId = route.arg ? Number(route.arg) : null;
  /** @type {import('../api.js').Reservation | null} */
  let existing = null;
  if (editId) {
    existing = (await get(`/api/reservations/${editId}`)).reservation;
    if (!existing?.can.edit) {
      return h('div', { class: 'card' }, [h('p', { text: S.errors.not_editable }), linkButton({ label: S.back, href: '#/' })]);
    }
  }

  const driver = driverSelect(app.users, me.id, existing !== null);
  driver.value = String(existing?.userId ?? me.id);

  const firstStart = nextFullHour(new Date());
  const start = dateTimeField(S.reserve.start, existing?.start ?? firstStart.toISOString(), app.tz);
  const end = dateTimeField(S.reserve.end, existing?.end ?? new Date(firstStart.getTime() + 2 * 3_600_000).toISOString(), app.tz);
  const note = h('input', { type: 'text', name: 'note', maxlength: '500', value: existing?.note ?? '', autocomplete: 'off' });
  const driverField = field(S.reserve.driver, driver);
  const noteField = field(S.reserve.note, note, S.noteHint);
  const submit = button({ label: S.reserve.submit, variant: 'primary', block: true, type: 'submit' });
  const hint = h('p', { class: 'hint', text: S.reserve.suggestionHint, hidden: true });
  const formError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  // When the time is held by a vaste reservering of one other person the server says so, and this panel offers to ask them.
  const offer = h('div', { class: 'claim-offer', role: 'status', hidden: true });
  // The offer is about exactly the times and note that were sent. Any change to the form takes it back (and brings the normal
  // button back), so the person never asks for a time that is no longer the one on the screen.
  const hideOffer = () => {
    offer.hidden = true;
    submit.hidden = false;
  };

  // Wekelijks: the rule fields and what the server says a save would do. Only a new reservation can be weekly.
  const weekly = seriesFields({ tz: app.tz, firstDay: true });
  const panel = previewPanel('create');
  const weeklyGroup = h('div', { class: 'series-group', hidden: true }, [weekly.el, panel.el]);
  const mode = h('input', { type: 'hidden', name: 'mode', value: route.query?.get('mode') === 'weekly' ? 'weekly' : 'once' });
  const isWeekly = () => !existing && mode.value === 'weekly';
  const preview = livePreview({
    ask: (signal) => {
      const rule = weekly.read();
      return rule === null ? null : askPreview('POST', '/api/series', { ...rule, note: note.value }, signal);
    },
    panel,
    context: () => ({ endDate: /** @type {string | null} */ (weekly.read()?.['endDate'] ?? null) }),
  });
  weekly.onChange(() => isWeekly() && preview.schedule());
  note.addEventListener('input', () => isWeekly() && preview.schedule());

  const isOther = () => Number(driver.value) !== me.id;
  const syncLabels = () => {
    hideOffer();
    const weeklyNow = isWeekly();
    submit.textContent = existing ? S.reserve.saveChanges : weeklyNow ? S.series.form.submit : isOther() ? S.reserve.submitSuggestion : S.reserve.submit;
    hint.hidden = existing !== null || weeklyNow || !isOther();
    driverField.row.hidden = weeklyNow;
    start.row.hidden = weeklyNow;
    end.row.hidden = weeklyNow;
    weeklyGroup.hidden = !weeklyNow;
    modeSwitch?.set(mode.value);
    if (weeklyNow) void preview.now();
    else preview.stop();
  };
  driver.addEventListener('change', syncLabels);
  start.onInput(hideOffer);
  end.onInput(hideOffer);
  note.addEventListener('input', hideOffer);
  const modeSwitch = existing
    ? null
    : segmented({
        label: S.reserve.repeatLabel,
        options: [
          { value: 'once', label: S.reserve.modeOnce },
          { value: 'weekly', label: S.reserve.modeWeekly },
        ],
        value: mode.value,
        onChange: (next) => {
          mode.value = next;
          // Tell the unsent-input store: it listens for a change of its controls.
          mode.dispatchEvent(new Event('change'));
          syncLabels();
        },
      });

  // A new reservation keeps what was typed when the person leaves (to check the Agenda, say) and comes back.
  // A change to an existing one always shows what the server has.
  // The rule has its own start and end time; under the same names they would replace the one-off times, so they get a prefix.
  const weeklyControls = Object.fromEntries(Object.entries(weekly.controls).map(([key, control]) => [`weekly:${key}`, control]));
  const unsent = existing
    ? null
    : persistForm({
        userId: me.id,
        name: 'reservation',
        controls: { mode, driver, startDate: start.controls.date, startTime: start.controls.time, endDate: end.controls.date, endTime: end.controls.time, note, ...weeklyControls },
        onReset: () => syncLabels(),
      });
  // A link that says "weekly" wins over what was left behind.
  if (route.query?.get('mode') === 'weekly') mode.value = 'weekly';
  syncLabels();

  /** @param {string | null} message */
  const showFormError = (message) => {
    formError.textContent = message ?? '';
    formError.hidden = !message;
  };

  /**
   * The 409 carried an offer: show who holds the time and a button that asks them (the same request with claim: true).
   * The server decides again, so a stale offer only ever ends in the plain "taken" message.
   * @param {{ holder: { id: number, name: string }, occurrences: Array<{ start: string, end: string }> }} claimable
   * @param {Record<string, unknown>} body
   */
  function showOffer(claimable, body) {
    const name = claimable.holder.name;
    const ask = button({
      label: S.reserve.claimAsk(name),
      variant: 'primary',
      block: true,
      onclick: async () => {
        ask.disabled = true;
        try {
          await post('/api/reservations', { ...body, claim: true });
          unsent?.clear();
          app.toast(S.reserve.claimSent(name));
          app.navigate('#/inbox');
        } catch (err) {
          const apiErr = /** @type {import('../api.js').ApiError} */ (err);
          hideOffer();
          showFormError(saveErrorText(apiErr, app.tz, S.reserve.overlap));
          submit.disabled = false;
          submit.focus();
        }
      },
      // Focus lands here, so the button carries what the panel says: a screen reader reads who holds the time with it.
      attrs: { 'aria-describedby': 'claim-offer-text' },
    });
    offer.replaceChildren(
      h('strong', { text: S.reserve.claimOfferTitle(name) }),
      h('p', { id: 'claim-offer-text', text: S.reserve.claimOfferText(name, claimDates(claimable.occurrences, app.tz)) }),
      ask,
    );
    // One main button at a time: while the offer stands, the ask is it ("Reserveren" would only be refused again).
    submit.hidden = true;
    offer.hidden = false;
    ask.focus();
  }

  /** Save a weekly rule: the series is made and the dates that are free are booked at once. */
  async function saveWeekly() {
    const rule = weekly.read(true);
    if (rule === null) {
      // On a phone the missing field is far above the button: take the person to it.
      focusFirstInvalid(form);
      return;
    }
    submit.disabled = true;
    try {
      const answer = await post('/api/series', { ...rule, note: note.value });
      unsent?.clear();
      const skipped = answer.result.skipped.length;
      app.toast(`${S.series.form.created(answer.result.booked)}${skipped > 0 ? S.series.form.createdSkipped(skipped) : ''}`);
      app.navigate('#/series');
    } catch (err) {
      const apiErr = /** @type {import('../api.js').ApiError} */ (err);
      weekly.showErrors(apiErr.fields);
      showFieldErrors({ note: noteField }, apiErr);
      showFormError(seriesErrorText(apiErr));
      focusFirstInvalid(form);
      submit.disabled = false;
    }
  }

  const form = h(
    'form',
    {
      class: 'card',
      novalidate: true,
      onsubmit: async (/** @type {Event} */ e) => {
        e.preventDefault();
        for (const f of [driverField, start, end, noteField]) f.setError(null);
        weekly.showErrors(null);
        showFormError(null);
        hideOffer();
        if (isWeekly()) {
          await saveWeekly();
          return;
        }
        const range = readRange(start, end);
        if (!range) return;
        const body = /** @type {Record<string, unknown>} */ ({ ...range, note: note.value });
        if (!existing && isOther()) body['userId'] = Number(driver.value);
        submit.disabled = true;
        try {
          if (existing) await patch(`/api/reservations/${existing.id}`, body);
          else await post('/api/reservations', body);
          unsent?.clear();
          const saved = existing ? S.reserve.updated : isOther() ? S.reserve.suggested : S.reserve.created;
          // A note is recommended, never required: an empty one only earns a friendly tip.
          app.toast(note.value.trim() === '' ? `${saved} ${S.noteTip}` : saved);
          app.navigate('#/');
        } catch (err) {
          const apiErr = /** @type {import('../api.js').ApiError} */ (err);
          // The time is held by a vaste reservering of one other person: offer to ask them, instead of only saying it is taken.
          const claimable = !existing && !isOther() && apiErr.code === 'overlap' ? apiErr.body['claimable'] : null;
          if (claimable) {
            showOffer(claimable, body);
            submit.disabled = false;
            return;
          }
          showFieldErrors({ start, end, note: noteField, userId: driverField }, apiErr);
          showFormError(saveErrorText(apiErr, app.tz, S.reserve.overlap));
          submit.disabled = false;
        }
      },
    },
    [
      unsent ? restoredLine(unsent) : null,
      modeSwitch?.el,
      driverField.row,
      hint,
      start.row,
      end.row,
      weeklyGroup,
      noteField.row,
      h('p', { class: 'hint', text: S.reserve.tzNote(app.tz) }),
      formError,
      offer,
      submit,
    ],
  );

  return h('div', { class: 'reserve' }, [
    h('h2', { text: existing ? S.reserve.editTitle : S.reserve.newTitle }),
    existing ? null : h('p', {}, [linkButton({ label: S.reserve.seriesLink, href: '#/series', small: true, icon: 'repeat' })]),
    form,
  ]);
}
