// Vaste reserveringen: the screen that lists them, and the sheets that change or stop one. The sheets are also opened from a
// reservation card of the Agenda (the scope sheet asks how far a change reaches) and from the admin page, so they take a small
// "host" (the time zone, a toast and a way to redraw) instead of the whole app.
//
// Every change and every stop is first shown as a dry run (the same request with preview: true), so the person sees what will
// happen before they confirm. The server decides; nothing here works out a date.
import { get, patch, post } from '../api.js';
import { actionBar, field, fmtWhen, focusFirstInvalid, formatDateKey, h, localDateKey, setBusy } from '../dom.js';
import { askPreview, livePreview, previewPanel, ruleSentence, saveErrorText, seriesFields } from '../seriesform.js';
import { S } from '../strings.js';
import { button, emptyState, linkButton, sheet } from '../ui.js';

// A list of what the person has: shown again when they come back to the page.
export const live = true;

/** @typedef {import('../api.js').ApiError} ApiError */

/**
 * What the sheets need from whoever opens them.
 * @typedef {object} SeriesHost
 * @property {string} tz household time zone
 * @property {(message: string, isError?: boolean) => void} toast
 * @property {() => unknown} refresh redraw what is behind the sheet
 */

/** @typedef {{ id: number, rule: import('../api.js').SeriesRule }} SeriesRef */

/**
 * Change a series from a day on ("deze en alle volgende").
 * @param {SeriesHost} host
 * @param {SeriesRef} series
 * @param {string} from the rule date the change starts at (YYYY-MM-DD)
 */
export function openChangeSheet(host, series, from) {
  const fields = seriesFields({ tz: host.tz, firstDay: false, rule: series.rule });
  const note = h('input', { type: 'text', name: 'note', maxlength: '500', value: series.rule.note, autocomplete: 'off' });
  const noteField = field(S.reserve.note, note, S.noteHint);
  const overwrite = h('input', { type: 'checkbox', name: 'overwriteEdited' });
  const panel = previewPanel('change');
  const formError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const path = `/api/series/${series.id}`;

  /** @returns {Record<string, unknown> | null} */
  const body = (mark = false) => {
    const rule = fields.read(mark);
    return rule === null ? null : { ...rule, from, note: note.value, overwriteEdited: overwrite.checked };
  };
  const preview = livePreview({
    ask: (signal) => {
      const b = body();
      return b === null ? null : askPreview('PATCH', path, b, signal);
    },
    panel,
    context: () => ({ endDate: /** @type {string | null} */ (body()?.['endDate'] ?? null) }),
  });
  fields.onChange(preview.schedule);
  note.addEventListener('input', preview.schedule);
  overwrite.addEventListener('change', preview.schedule);

  const save = button({
    label: S.series.editSheet.save,
    variant: 'primary',
    onclick: async (/** @type {Event} */ event) => {
      const bar = actionBar(event);
      formError.hidden = true;
      fields.showErrors(null);
      const b = body(true);
      if (b === null) {
        // The sheet scrolls and the button stays in view: take the person to the field that is missing.
        focusFirstInvalid(fields.el);
        return;
      }
      if (bar) setBusy(bar, true);
      try {
        await patch(path, b);
        dialog.close();
        host.toast(S.series.editSheet.saved);
        await host.refresh();
      } catch (err) {
        const apiErr = /** @type {ApiError} */ (err);
        fields.showErrors(apiErr.fields);
        formError.textContent = saveErrorText(apiErr);
        formError.hidden = false;
        focusFirstInvalid(fields.el);
        if (bar) setBusy(bar, false);
      }
    },
  });
  const dialog = sheet({
    title: S.series.editSheet.title,
    kind: 'drawer',
    body: [
      h('p', { class: 'sheet-message', text: S.series.editSheet.from(formatDateKey(from)) }),
      fields.el,
      noteField.row,
      h('label', { class: 'check' }, [overwrite, h('span', { text: S.series.editSheet.overwrite })]),
      h('p', { class: 'hint', text: S.series.editSheet.overwriteHint }),
      panel.el,
      formError,
    ],
    footer: [button({ label: S.cancel, onclick: () => dialog.close() }), save],
    onClose: () => preview.stop(),
    focus: () => fields.el.querySelector('input'),
  });
  dialog.open();
  void preview.now();
}

/**
 * Stop a series from a day on ("serie stoppen").
 * @param {SeriesHost} host
 * @param {SeriesRef} series
 * @param {string} from the first rule date that is cancelled (YYYY-MM-DD)
 */
export function openStopSheet(host, series, from) {
  const cancelEdited = h('input', { type: 'checkbox', name: 'cancelEdited' });
  const panel = previewPanel('stop');
  const formError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const path = `/api/series/${series.id}/stop`;
  const body = () => ({ from, cancelEdited: cancelEdited.checked });
  const preview = livePreview({ ask: (signal) => askPreview('POST', path, body(), signal), panel, context: () => ({ endDate: null }) });
  cancelEdited.addEventListener('change', preview.schedule);

  const cancel = button({ label: S.cancel, onclick: () => dialog.close() });
  const confirm = button({
    label: S.series.stopSheet.confirm,
    variant: 'danger',
    onclick: async (/** @type {Event} */ event) => {
      const bar = actionBar(event);
      formError.hidden = true;
      if (bar) setBusy(bar, true);
      try {
        await post(path, body());
        dialog.close();
        host.toast(S.series.stopSheet.stopped);
        await host.refresh();
      } catch (err) {
        formError.textContent = saveErrorText(/** @type {ApiError} */ (err));
        formError.hidden = false;
        if (bar) setBusy(bar, false);
      }
    },
  });
  const dialog = sheet({
    title: S.series.stopSheet.title,
    body: [
      h('p', { class: 'sheet-message', text: ruleSentence(series.rule) }),
      h('p', { text: S.series.stopSheet.from(formatDateKey(from)) }),
      h('label', { class: 'check' }, [cancelEdited, h('span', { text: S.series.stopSheet.cancelEdited })]),
      h('p', { class: 'hint', text: S.series.stopSheet.cancelEditedHint }),
      panel.el,
      formError,
    ],
    footer: [cancel, confirm],
    onClose: () => preview.stop(),
    // The safe answer takes focus, like every question in the app.
    focus: () => cancel,
  });
  dialog.open();
  void preview.now();
}

/**
 * One of the choices of the scope sheet: a title and what it does.
 * @param {string} label
 * @param {string} hint
 * @param {() => void} onclick
 * @param {boolean} [danger]
 */
function scopeOption(label, hint, onclick, danger = false) {
  return h('button', { class: `btn scope-option${danger ? ' danger' : ''}`, type: 'button', onclick }, [h('span', { class: 'scope-label', text: label }), h('span', { class: 'scope-hint', text: hint })]);
}

/**
 * A reservation of a series is about to be changed or cancelled: ask how far that reaches. "Alleen deze" is left to the
 * caller (it is the ordinary edit page or the ordinary cancel); the other two are the bulk sheets.
 * @param {SeriesHost} host
 * @param {import('../api.js').Reservation} reservation an occurrence (it has `series`)
 * @param {'edit' | 'cancel'} intent
 * @param {() => void} onlyThis what "Alleen deze" does
 */
export function openScopeSheet(host, reservation, intent, onlyThis) {
  const series = reservation.series;
  if (!series) return;
  const can = reservation.seriesCan ?? { edit: false, stop: false };
  const ref = { id: series.id, rule: series.rule };
  const choose = (/** @type {() => void} */ run) => () => {
    dialog.close();
    run();
  };
  const dialog = sheet({
    title: S.series.scope.title,
    body: [
      h('p', { class: 'sheet-message', text: (intent === 'edit' ? S.series.scope.editIntro : S.series.scope.cancelIntro)(ruleSentence(series.rule)) }),
      h('div', { class: 'scope-options' }, [
        scopeOption(S.series.scope.only, intent === 'edit' ? S.series.scope.onlyEditHint : S.series.scope.onlyCancelHint, choose(onlyThis)),
        intent === 'edit' && can.edit ? scopeOption(S.series.scope.following, S.series.scope.followingHint, choose(() => openChangeSheet(host, ref, series.date))) : null,
        can.stop ? scopeOption(S.series.scope.stopHere, S.series.scope.stopHereHint, choose(() => openStopSheet(host, ref, series.date)), true) : null,
      ]),
    ],
    footer: [button({ label: S.cancel, onclick: () => dialog.close() })],
  });
  dialog.open();
}

// ---------------------------------------------------------------------------------------------------- the screen

/**
 * @param {import('../api.js').App} app
 * @param {import('../api.js').Series} s
 */
function seriesCard(app, s) {
  const today = localDateKey(new Date(), app.tz);
  const isAdmin = app.session.user.role === 'admin';
  const ref = { id: s.id, rule: s.rule };
  return h('section', { class: 'card series-card' }, [
    isAdmin ? h('p', { class: 'holder', text: S.series.holder(s.userName) }) : null,
    h('p', { class: 'rule', text: ruleSentence(s.rule) }),
    h('p', { class: 'through', text: s.bookedThrough ? S.series.bookedThrough(formatDateKey(s.bookedThrough)) : S.series.nothingBooked }),
    s.next.length > 0 ? h('p', { class: 'upcoming', text: S.series.nextDates(s.next.map((n) => fmtWhen(n.start, app.tz)).join('; ')) }) : null,
    s.edited > 0 ? h('p', { class: 'edited', text: S.series.editedCount(s.edited) }) : null,
    h('div', { class: 'actions' }, [
      s.can.edit ? button({ label: S.series.edit, onclick: () => openChangeSheet(app, ref, today) }) : null,
      s.can.stop ? button({ label: S.series.stop, variant: 'danger', onclick: () => openStopSheet(app, ref, today) }) : null,
    ]),
  ]);
}

/**
 * @param {import('../api.js').App} app
 * @returns {Promise<HTMLElement>}
 */
export async function render(app) {
  /** @type {{ items: import('../api.js').Series[], limits: { maxActivePerPerson: number } }} */
  const { items, limits } = await get('/api/series');
  const isAdmin = app.session.user.role === 'admin';
  const mine = items.filter((s) => s.userId === app.session.user.id).length;
  // At the limit the form could only refuse: the way in stays, but it stops being the main action of the screen.
  const full = mine >= limits.maxActivePerPerson;
  const create = linkButton({ label: S.series.create, href: '#/reserve?mode=weekly', variant: full ? 'secondary' : 'primary', icon: 'repeat' });
  return h('div', { class: 'series' }, [
    h('h2', { text: S.series.title }),
    h('p', { class: 'hint', text: S.series.intro }),
    h('p', { class: 'hint', text: S.series.howMany(mine, limits.maxActivePerPerson) }),
    items.length === 0 ? emptyState({ text: isAdmin ? S.series.noneAdmin : S.series.none }) : items.map((s) => seriesCard(app, s)),
    h('div', { class: 'actions' }, [create]),
  ]);
}
