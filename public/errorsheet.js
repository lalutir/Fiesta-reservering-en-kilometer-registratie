// The sheet "Er ging iets mis": the bug report of an error, shown exactly as it will be sent. The person sees the summary,
// the numbered steps (each can be left out, and then it is absent from the request), the technical details and the context,
// the things the server adds on its own, a note they may add, and a plain line that the report is public. Nothing is
// sent before they press Melden, and the sheet is closed with Niet nu. A failed send keeps the sheet open with a sentence.
// The sheet is kept out of the trail of steps (data-trace="off"): reporting is not one of the steps that led to the error.
import { field, h } from './dom.js';
import { titleOf } from './nav.js';
import { S, errorText } from './strings.js';
import { banner, button, sheet } from './ui.js';
import { codePointLength, counterText } from './views/feedback.js';

export const NOTE_MAX = 1000;

/**
 * A label and its value, for the lists of details.
 * @param {string} term
 * @param {unknown} value a string, or a node
 */
const row = (term, value) => [h('dt', { text: term }), h('dd', {}, value)];

/**
 * How long before the error a step was: "net daarvoor", "42 s eerder", "2 min 5 s eerder".
 * @param {number} seconds
 */
export function agoText(seconds) {
  const E = S.errorReport;
  if (seconds < 1) return E.agoNow;
  return seconds < 60 ? E.agoSeconds(seconds) : E.agoMinutes(Math.floor(seconds / 60), seconds % 60);
}

/**
 * The line a step is shown on: what kind of step, and what it says.
 * @param {import('./trace.js').Step} step
 * @returns {string}
 */
export function stepText(step) {
  const kind = S.errorReport.stepKinds[step.kind];
  if (step.api) return `${kind}: ${step.api.method} ${step.api.path} → ${step.api.status} (${step.api.ms} ms)`;
  return step.text === '' ? kind : `${kind}: ${step.text}`;
}

/**
 * @param {import('./errorreport.js').Problem} problem
 * @returns {HTMLElement}
 */
function detailsList(problem) {
  const D = S.errorReport.detail;
  /** @type {unknown[]} */
  const rows = [];
  if (problem.error) {
    rows.push(
      row(D.error, problem.error.name),
      row(D.message, problem.error.message === '' ? '—' : problem.error.message),
      row(D.where, problem.error.frames.length === 0 ? S.errorReport.noFrames : h('ul', {}, problem.error.frames.map((f) => h('li', { text: f.fn === '' ? f.file : `${f.file} (${f.fn})` })))),
    );
  }
  if (problem.api) {
    rows.push(row(D.request, `${problem.api.method} ${problem.api.path}`), row(D.status, String(problem.api.status)), row(D.requestId, problem.api.requestId));
  }
  if (problem.seen > 1) rows.push(row(D.seen, String(problem.seen)));
  return h('dl', { class: 'error-details' }, rows);
}

/**
 * @param {import('./errorreport.js').Problem} problem
 * @returns {HTMLElement}
 */
function contextList(problem) {
  const C = S.errorReport.ctx;
  const ctx = problem.context;
  const device = /** @type {Record<string, string>} */ (S.errorReport.device);
  return h('dl', { class: 'error-details' }, [
    row(C.screen, titleOf(problem.screen) || problem.screen),
    row(C.device, device[ctx.viewport] ?? S.errorReport.device.unknown),
    row(C.installed, ctx.standalone ? S.errorReport.installed.yes : S.errorReport.installed.no),
    row(C.online, ctx.online ? S.errorReport.connected.yes : S.errorReport.connected.no),
    ctx.cache === '' ? null : row(C.cache, ctx.cache),
  ]);
}

/**
 * Open the sheet.
 * @param {object} o
 * @param {import('./errorreport.js').Problem} o.problem
 * @param {(omitted: ReadonlySet<number>, note: string) => object} o.payloadOf the payload that would be posted now
 * @param {(payload: object) => Promise<void>} o.send posts it; throws an ApiError when it fails
 * @returns {{ close: () => void }}
 */
export function showReportSheet(o) {
  const { problem } = o;
  const E = S.errorReport;
  /** @type {Set<number>} */
  const omitted = new Set();

  // ---- the steps
  const left = h('p', { class: 'hint', role: 'status' });
  const stepEls = problem.steps.map((step, index) => {
    const text = stepText(step);
    const toggle = button({ label: E.omit, small: true, attrs: { 'aria-label': E.omitName(index + 1, text) } });
    const item = h('li', { class: 'error-step' }, [
      h('span', { class: 'step-time', text: agoText(step.t) }),
      h('span', { class: 'step-text', text }),
      h('span', { class: 'step-flag', text: E.omitted, hidden: true }),
      toggle,
    ]);
    toggle.addEventListener('click', () => {
      if (omitted.has(index)) omitted.delete(index);
      else omitted.add(index);
      const off = omitted.has(index);
      item.classList.toggle('omitted', off);
      const flag = item.querySelector('.step-flag');
      if (flag) /** @type {HTMLElement} */ (flag).hidden = !off;
      // The state is in the name (Laat deze stap weg / Weer meenemen). No aria-pressed on top of it: a toggle whose label
      // changes with its state would be read twice ("Weer meenemen, ingedrukt").
      toggle.textContent = off ? E.keep : E.omit;
      toggle.setAttribute('aria-label', off ? E.keepName(index + 1, text) : E.omitName(index + 1, text));
      sync();
    });
    return item;
  });
  const sync = () => {
    left.textContent = problem.steps.length === 0 ? E.noSteps : E.stepsLeft(problem.steps.length - omitted.size);
  };
  sync();

  // ---- the note
  const noteInput = h('textarea', { rows: '3', autocomplete: 'off', name: 'note' });
  const fNote = field(E.noteLabel, noteInput, E.noteHint);
  const counter = h('span', { class: 'counter', text: counterText(0, NOTE_MAX) });
  const hint = fNote.row.querySelector('.hint');
  if (hint) hint.appendChild(counter);
  noteInput.addEventListener('input', () => {
    const n = codePointLength(noteInput.value.trim());
    counter.textContent = counterText(n, NOTE_MAX);
    counter.className = n > NOTE_MAX ? 'counter over' : 'counter';
    fNote.setError(null);
  });

  // The failure is shown in the footer, above the buttons: the body is a long scroll and the person pressed Melden from wherever
  // they were, so a message at the end of the body would be out of sight.
  const failure = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const notNow = button({ label: E.notNow, onclick: () => panel.close() });
  const send = button({ label: E.send, variant: 'primary', onclick: () => void submit() });

  async function submit() {
    // One send at a time: a second press while the first is on its way would post the report twice.
    if (send.disabled) return;
    failure.hidden = true;
    const note = noteInput.value.trim();
    if (codePointLength(note) > NOTE_MAX) {
      fNote.setError('too_long');
      noteInput.focus();
      return;
    }
    send.disabled = true;
    send.textContent = E.sending;
    try {
      await o.send(o.payloadOf(omitted, note));
      panel.close();
    } catch (err) {
      // The report stays exactly as it was: the person can press Melden again, or Niet nu.
      failure.textContent = errorText(/** @type {{ code?: string }} */ (err));
      failure.hidden = false;
      send.disabled = false;
      send.textContent = E.send;
      send.focus();
    }
  }

  const panel = sheet({
    title: E.title,
    untraced: true,
    body: [
      h('p', { class: 'error-what', text: E.what[problem.kind] }),
      h('p', { text: E.intro }),
      // The public line comes before the long list: the body scrolls for pages, and Melden is always in reach.
      banner({ tone: 'info', text: E.notice, extraClass: 'feedback-notice' }),
      h('h3', { text: E.stepsTitle }),
      h('p', { class: 'hint', text: E.stepsHint }),
      // The count sits above the list, where it can be seen while the steps are toggled from the top.
      left,
      problem.steps.length === 0 ? null : h('ol', { class: 'error-steps', role: 'list' }, stepEls),
      h('h3', { text: E.detailsTitle }),
      detailsList(problem),
      h('h3', { text: E.contextTitle }),
      contextList(problem),
      h('p', { class: 'hint', text: E.serverAdds }),
      fNote.row,
    ],
    footer: [failure, notNow, send],
  });
  panel.open();
  return { close: () => panel.close() };
}
