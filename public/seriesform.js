// The pieces of the weekly form (a vaste reservering) that Boeken and the screen of vaste reserveringen share: the
// weekday chips, the step in weeks, the times, the first and last day, and the preview under the form.
//
// The server decides everything (src/series.ts); this file only collects the rule and shows what a dry run answers.
// A preview is the real write path rolled back, so it answers 200 even when the rule is refused: the refusal is data and
// shows in the panel, not as an error of the page.
import { api } from './api.js';
import { field, formatDateKey, h, localDateKey, setContent } from './dom.js';
import { S, errorText, fieldErrorText } from './strings.js';

/** The steps in weeks the form offers. test/series-view.test.ts ties this to SERIES_LIMITS in src/series-rule.ts. */
export const INTERVALS = [1, 2, 3, 4];
/** How long after the last change a preview is asked for (a keystroke each time would lock the database for nothing). */
export const PREVIEW_DELAY_MS = 400;
/** Lines of a list in the preview before it says "en nog N dagen". */
const LIST_MAX = 6;
/** Gives the message under the weekday chips an id of its own (several forms can be on a page: a sheet over Boeken). */
let seq = 0;

/** @typedef {import('./api.js').SeriesRule} SeriesRule */
/** @typedef {import('./api.js').SeriesResult} SeriesResult */
/** @typedef {import('./api.js').SeriesPreview} SeriesPreview */

/** @param {string[]} names */
function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} ${S.series.and} ${names[names.length - 1]}`;
}

/**
 * The rule as one Dutch sentence: "Elke week op dinsdag en donderdag, 09:00 – 11:00, vanaf 3 nov 2026, tot nader order".
 * @param {SeriesRule} rule
 * @returns {string}
 */
export function ruleSentence(rule) {
  const days = joinNames(rule.weekdays.map((d) => S.series.weekdayNames[d] ?? ''));
  return S.series.sentence(
    S.series.every(rule.intervalWeeks, days),
    S.series.times(rule.startTime, rule.endTime, rule.endTime < rule.startTime),
    S.series.period(formatDateKey(rule.firstDate), rule.endDate === null ? null : formatDateKey(rule.endDate)),
  );
}

/** @typedef {import('./drafts.js').FormControl} FormControl */

/**
 * The rule fields. With `firstDay` the form also asks for the first day (making a series); without it a change starts at a
 * day the caller names.
 * @param {object} o
 * @param {string} o.tz household time zone
 * @param {boolean} o.firstDay
 * @param {SeriesRule} [o.rule] the values to start with (changing a series)
 */
export function seriesFields(o) {
  const rule = o.rule;
  const today = localDateKey(new Date(), o.tz);

  const chosen = new Set(rule?.weekdays ?? []);
  const dayInputs = S.agenda.weekdays.map((_, i) =>
    h('input', { type: 'checkbox', name: `weekday-${i}`, value: String(i), checked: chosen.has(i), 'aria-label': S.series.weekdayNames[i] }),
  );
  const daysErrorId = `weekday-error-${++seq}`;
  const chips = h('fieldset', { class: 'weekday-set' }, [
    h('legend', { text: S.series.form.days }),
    h('div', { class: 'weekday-chips' }, dayInputs.map((input, i) => h('label', { class: 'weekday-chip' }, [input, h('span', { text: S.agenda.weekdays[i] })]))),
    h('span', { class: 'field-error', role: 'alert', id: daysErrorId }),
  ]);
  const daysError = /** @type {HTMLElement} */ (chips.querySelector('.field-error'));
  /**
   * The group has no single control to mark, so the first day carries the mark: it is where focus goes after a refused save
   * (focusFirstInvalid), and a screen reader reads the message with it.
   * @param {string | null | undefined} code
   */
  const setDaysError = (code) => {
    daysError.textContent = code ? fieldErrorText(code) : '';
    const first = dayInputs[0];
    if (!first) return;
    if (code) {
      first.setAttribute('aria-invalid', 'true');
      first.setAttribute('aria-describedby', daysErrorId);
    } else {
      first.removeAttribute('aria-invalid');
      first.removeAttribute('aria-describedby');
    }
  };

  const interval = h('select', { name: 'interval' }, INTERVALS.map((n) => h('option', { value: String(n), text: S.series.form.intervalOption(n) })));
  interval.value = String(rule?.intervalWeeks ?? 1);
  const intervalField = field(S.series.form.interval, interval);

  const startTime = h('input', { type: 'time', name: 'startTime', step: '60', value: rule?.startTime ?? '09:00' });
  const endTime = h('input', { type: 'time', name: 'endTime', step: '60', value: rule?.endTime ?? '11:00' });
  const startField = field(S.series.form.start, startTime);
  const endField = field(S.series.form.end, endTime);

  const firstDate = h('input', { type: 'date', name: 'firstDate', value: rule?.firstDate ?? today });
  const firstField = field(S.series.form.firstDate, firstDate);

  const openEnded = h('input', { type: 'checkbox', name: 'openEnded', checked: rule ? rule.endDate === null : true });
  const lastDate = h('input', { type: 'date', name: 'lastDate', value: rule?.endDate ?? '' });
  const lastField = field(S.series.form.lastDate, lastDate);
  const syncEnd = () => {
    lastField.row.hidden = openEnded.checked;
  };
  openEnded.addEventListener('change', syncEnd);
  syncEnd();

  const el = h('div', { class: 'series-fields' }, [
    chips,
    intervalField.row,
    h('div', { class: 'series-times' }, [startField.row, endField.row]),
    h('p', { class: 'hint', text: S.series.form.timeHint }),
    o.firstDay ? firstField.row : null,
    h('label', { class: 'check' }, [openEnded, h('span', { text: S.series.form.openEnded })]),
    lastField.row,
  ]);

  /** @type {Record<string, FormControl>} */
  const controls = Object.fromEntries(dayInputs.map((input, i) => [`weekday${i}`, input]));
  Object.assign(controls, { interval, startTime, endTime, openEnded, lastDate });
  if (o.firstDay) controls['firstDate'] = firstDate;

  /** @returns {number[]} */
  const days = () => dayInputs.flatMap((input, i) => (input.checked ? [i] : []));

  /**
   * What the server takes as a rule, or null while something is missing. With `mark` the missing parts show "Verplicht".
   * @param {boolean} [mark]
   * @returns {Record<string, unknown> | null}
   */
  function read(mark = false) {
    const missing = {
      days: days().length === 0,
      start: startTime.value === '',
      end: endTime.value === '',
      first: o.firstDay && firstDate.value === '',
      last: !openEnded.checked && lastDate.value === '',
    };
    if (mark) {
      setDaysError(missing.days ? 'required' : null);
      startField.setError(missing.start ? 'required' : null);
      endField.setError(missing.end ? 'required' : null);
      firstField.setError(missing.first ? 'required' : null);
      lastField.setError(missing.last ? 'required' : null);
    }
    if (Object.values(missing).some(Boolean)) return null;
    return {
      weekdays: days(),
      intervalWeeks: Number(interval.value),
      startTime: startTime.value,
      endTime: endTime.value,
      endDate: openEnded.checked ? null : lastDate.value,
      ...(o.firstDay ? { firstDate: firstDate.value } : {}),
    };
  }

  /**
   * Show the field codes of a refusal (or of a failed save) under the right fields.
   * @param {Record<string, string> | null | undefined} fields
   */
  function showErrors(fields) {
    const f = fields ?? {};
    setDaysError(f['weekdays']);
    intervalField.setError(f['intervalWeeks']);
    startField.setError(f['startTime']);
    endField.setError(f['endTime']);
    firstField.setError(f['firstDate']);
    lastField.setError(f['endDate']);
  }

  /** @param {() => void} fn runs after every change of any of the fields */
  function onChange(fn) {
    for (const control of [...dayInputs, interval, startTime, endTime, firstDate, openEnded, lastDate]) {
      control.addEventListener('input', fn);
      control.addEventListener('change', fn);
    }
  }

  return { el, controls, read, showErrors, onChange };
}

// ------------------------------------------------------------------------------------------------ the preview

/**
 * A list of lines that stops after a few, so a long run of conflicts does not push the form off the screen.
 * @param {string[]} lines
 */
function lineList(lines) {
  const shown = lines.slice(0, LIST_MAX);
  const rest = lines.length - shown.length;
  return h('ul', {}, [shown.map((line) => h('li', { text: line })), rest > 0 ? h('li', { text: S.series.preview.more(rest) }) : null]);
}

/** @param {SeriesResult} result */
function skippedLines(result) {
  const P = S.series.preview;
  return result.skipped.map((s) => P.line(formatDateKey(s.date), s.reason === 'invalid_time' ? P.whyInvalid : P.whyConflict(s.with ?? '')));
}

/** @param {SeriesResult} result */
function keptLines(result) {
  const P = S.series.preview;
  return result.kept.map((k) =>
    P.line(formatDateKey(k.date), k.reason === 'edited' ? P.whyEdited : k.reason === 'linked' ? P.whyLinked : P.whyKeptConflict(k.with ?? '')),
  );
}

/**
 * What a refusal says, in words.
 * @param {NonNullable<SeriesPreview['refusal']>} refusal
 */
function refusalText(refusal) {
  const P = S.series.preview;
  const extra = refusal.extra ?? {};
  if (refusal.code === 'series_clash' && extra['conflict']) {
    const c = extra['conflict'];
    return P.clash(String(c.userName ?? ''), formatDateKey(String(c.date ?? '')), c.own === true);
  }
  if (refusal.code === 'series_limit') return P.limit(Number(extra['limit'] ?? 3));
  const first = Object.values(refusal.fields ?? {})[0];
  return first ? fieldErrorText(first) : errorText({ code: refusal.code });
}

/**
 * The panel under a form that says what will happen. A status region: a screen reader hears each new answer.
 * @param {'create' | 'change' | 'stop'} mode
 */
export function previewPanel(mode) {
  const P = S.series.preview;
  const el = h('div', { class: 'series-preview waiting', role: 'status', 'aria-live': 'polite' });

  /**
   * @param {HTMLElement[]} children
   * @param {'ok' | 'refused' | 'waiting'} [tone]
   */
  const put = (children, tone = 'ok') => {
    el.className = `series-preview${tone === 'ok' ? '' : ` ${tone}`}`;
    setContent(el, h('h3', { class: 'sr-only', text: P.title }), children);
  };

  return {
    el,
    pick: () => put([h('p', { text: P.pickDays })], 'waiting'),
    loading: () => {
      if (!el.hasChildNodes()) put([h('p', { text: P.loading })], 'waiting');
    },
    failed: () => put([h('p', { text: P.failed })], 'waiting'),
    /**
     * @param {SeriesPreview} answer
     * @param {{ endDate: string | null }} ctx
     */
    show(answer, ctx) {
      if (!answer.ok || !answer.result) {
        put([h('p', { text: answer.refusal ? refusalText(answer.refusal) : P.failed })], 'refused');
        return;
      }
      const r = answer.result;
      /** @type {HTMLElement[]} */
      const parts = [];
      const counts = [
        r.booked > 0 ? P.booked(r.booked) : '',
        r.updated > 0 ? P.updated(r.updated) : '',
        r.removed > 0 ? P.removed(r.removed) : '',
        r.detached > 0 ? P.detached(r.detached) : '',
      ].filter(Boolean);
      if (counts.length === 0) parts.push(h('p', { class: 'through', text: P.nothing }));
      for (const text of counts) parts.push(h('p', { class: 'through', text: r.first && r.last && mode === 'create' ? `${text}, ${P.range(formatDateKey(r.first), formatDateKey(r.last))}.` : `${text}.` }));
      if (mode !== 'stop' && r.bookedThrough) parts.push(h('p', { text: ctx.endDate === null ? P.through(formatDateKey(r.bookedThrough)) : P.throughEnd(formatDateKey(r.bookedThrough)) }));
      if (r.kept.length > 0) parts.push(h('h4', { text: P.keptTitle }), lineList(keptLines(r)));
      if (r.skipped.length > 0) parts.push(h('h4', { text: P.skippedTitle(r.skipped.length) }), lineList(skippedLines(r)));
      put(parts);
    },
  };
}

/**
 * Ask for a preview after the last change, one at a time: a newer question cancels the older one, and an answer that
 * arrives late for an older question is ignored.
 * @param {object} o
 * @param {(signal: AbortSignal) => Promise<SeriesPreview> | null} o.ask the question, or null while the form is incomplete
 * @param {ReturnType<typeof previewPanel>} o.panel
 * @param {() => { endDate: string | null }} o.context what the answer is shown against
 * @param {number} [o.delay]
 */
export function livePreview(o) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {AbortController | null} */
  let controller = null;
  let ticket = 0;

  async function now() {
    clearTimeout(timer);
    controller?.abort();
    const mine = ++ticket;
    const next = new AbortController();
    controller = next;
    const asked = o.ask(next.signal);
    if (asked === null) {
      o.panel.pick();
      return;
    }
    o.panel.loading();
    try {
      const answer = await asked;
      if (mine === ticket) o.panel.show(answer, o.context());
    } catch {
      if (mine === ticket) o.panel.failed();
    }
  }

  return {
    now,
    /** A change was made: ask once the person stops. */
    schedule() {
      clearTimeout(timer);
      timer = setTimeout(() => void now(), o.delay ?? PREVIEW_DELAY_MS);
    },
    /** The form is gone: nothing more to ask or show. */
    stop() {
      clearTimeout(timer);
      controller?.abort();
      ticket++;
    },
  };
}

/**
 * Ask what a write would do, without doing it: the same request with `preview: true`.
 * @param {'POST' | 'PATCH'} method
 * @param {string} path
 * @param {Record<string, unknown>} body
 * @param {AbortSignal} signal
 * @returns {Promise<SeriesPreview>}
 */
export const askPreview = (method, path, body, signal) => api(method, path, { ...body, preview: true }, { signal });

/**
 * The sentence for a write that was really refused. A clash and the limit say more than the generic sentence; anything
 * else is the sentence of its code (the fields themselves are marked by seriesFields().showErrors).
 * @param {import('./api.js').ApiError} err
 */
export function saveErrorText(err) {
  if (err.code === 'series_clash' || err.code === 'series_limit') return refusalText({ status: err.status, code: err.code, fields: err.fields, extra: err.body });
  return errorText(err);
}
