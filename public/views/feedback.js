// Feedback: a bug or an idea, sent to the owner of the app as an issue on GitHub. The server makes the issue while the
// person waits (src/feedback.ts); nothing here talks to GitHub or decides what the issue looks like. What lives here is the
// form, the same length and reference rules as the server (so a mistake shows before anything is sent), and what is
// shown afterwards. Reached from the page Meer, and only where the server can send it (session.feedback).
import { post } from '../api.js';
import { field, focusFirstInvalid, h, setContent, showFieldErrors } from '../dom.js';
import { persistForm, restoredLine } from '../drafts.js';
import { S, errorText } from '../strings.js';
import { banner, button, emptyState } from '../ui.js';

// Contains a form, so it is not re-rendered in the background.
export const live = false;

// The same limits as the server (src/feedback-text.ts); test/feedback-view.test.ts keeps the two equal.
export const TITLE_MIN = 3;
export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 5000;

/** What is taken out of a text: control and format characters (zero-width, bidi), separators, lone surrogates, four blank letters. */
const REMOVED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu;
const LINE_BREAKS = /\r\n?|[\u{85}\u{2028}\u{2029}]/gu;

/**
 * Length in Unicode code points, the way a person counts characters (an emoji is one, not two).
 * @param {string} text
 * @returns {number}
 */
export function codePointLength(text) {
  return [...text].length;
}

/**
 * One line: all white space is one space, nothing invisible, composed, trimmed.
 * @param {string} raw
 * @returns {string}
 */
function tidyLine(raw) {
  return raw
    .replace(/[\t\n\v\f\r\u{85}\u{2028}\u{2029}\p{Zs}]+/gu, ' ')
    .replace(REMOVED, '')
    .replace(/ {2,}/g, ' ')
    .normalize('NFC')
    .trim();
}

/**
 * The description as the server will read it: line breaks and tabs kept, everything invisible removed, trimmed.
 * @param {string} raw
 * @returns {string}
 */
function tidyText(raw) {
  return raw
    .replace(LINE_BREAKS, '\n')
    .replace(REMOVED, (ch) => (ch === '\n' || ch === '\t' ? ch : ''))
    .normalize('NFC')
    .trim();
}

/**
 * Would this title ping or cross-link on GitHub ("@name", "#123", "GH-123")? Such a title is refused, so the title stays
 * exactly what the person typed.
 * @param {string} title
 * @returns {boolean}
 */
export function hasReference(title) {
  return /@[\p{L}\p{N}]|#[0-9]|\bgh-[0-9]/iu.test(title);
}

/**
 * The title a person typed, checked the way the server checks it.
 * @param {string} raw
 * @returns {{ ok: true, value: string } | { ok: false, code: 'required' | 'too_short' | 'too_long' | 'has_reference' }}
 */
export function readTitle(raw) {
  const value = tidyLine(raw);
  const length = codePointLength(value);
  if (length === 0) return { ok: false, code: 'required' };
  if (length < TITLE_MIN) return { ok: false, code: 'too_short' };
  if (length > TITLE_MAX) return { ok: false, code: 'too_long' };
  if (hasReference(value)) return { ok: false, code: 'has_reference' };
  return { ok: true, value };
}

/**
 * The description a person typed, checked the way the server checks it.
 * @param {string} raw
 * @returns {{ ok: true, value: string } | { ok: false, code: 'required' | 'too_long' }}
 */
export function readDescription(raw) {
  const value = tidyText(raw);
  const length = codePointLength(value);
  if (length === 0) return { ok: false, code: 'required' };
  if (length > DESCRIPTION_MAX) return { ok: false, code: 'too_long' };
  return { ok: true, value };
}

/**
 * The counter under a field: how many characters it holds of the most it may have; over the limit it says by how many.
 * @param {number} length
 * @param {number} max
 * @returns {string}
 */
export function counterText(length, max) {
  return length > max ? S.feedback.counterOver(length, max, length - max) : S.feedback.counter(length, max);
}

/**
 * Only an address on github.com is ever made a link (the server builds it from the configured repository; this is a second look).
 * @param {unknown} url
 * @returns {url is string}
 */
export function isGithubLink(url) {
  return typeof url === 'string' && /^https:\/\/github\.com\/[^\s]+$/.test(url);
}

/**
 * @param {import('../api.js').App} app
 * @returns {Promise<HTMLElement>}
 */
export async function render(app) {
  if (app.session.feedback !== true) {
    return h('div', { class: 'feedback-view' }, [h('h2', { text: S.feedback.title }), emptyState({ title: S.feedback.notConfigured, text: S.feedback.notConfiguredHint })]);
  }
  const me = app.session.user;

  const type = h('select', { name: 'type' }, [h('option', { value: 'bug', text: S.feedback.types.bug }), h('option', { value: 'idea', text: S.feedback.types.idea })]);
  // "next" on the phone's keyboard: Enter in the title goes to the description (see below) and never sends a public report.
  const title = h('input', { type: 'text', autocomplete: 'off', enterkeyhint: 'next', value: '' });
  const description = h('textarea', { rows: '6', autocomplete: 'off' });
  const fType = field(S.feedback.type, type, S.feedback.typeHint.bug);
  const fTitle = field(S.feedback.titleLabel, title, S.feedback.titleHint);
  const fDescription = field(S.feedback.description, description, S.feedback.descriptionHint);

  /**
   * The hint of a field with the counter under it, on a line of its own (it stays part of the hint, which the field points to).
   * Over the limit the counter turns red and says by how many; the words carry it too.
   * @param {{ row: HTMLElement }} f
   * @param {string} hint
   * @param {number} length
   * @param {number} max
   */
  const writeHint = (f, hint, length, max) => {
    const el = f.row.querySelector('.hint');
    if (el) setContent(el, hint, ' ', h('span', { class: length > max ? 'counter over' : 'counter', text: counterText(length, max) }));
  };
  /** The counters and the line under the type follow what is typed. */
  const syncHints = () => {
    fType.setHint(S.feedback.typeHint[type.value === 'idea' ? 'idea' : 'bug']);
    writeHint(fTitle, S.feedback.titleHint, codePointLength(tidyLine(title.value)), TITLE_MAX);
    writeHint(fDescription, S.feedback.descriptionHint, codePointLength(tidyText(description.value)), DESCRIPTION_MAX);
  };
  for (const control of [type, title, description]) control.addEventListener('input', syncHints);
  type.addEventListener('change', syncHints);
  // A mistake that was pointed out goes away as soon as that field is touched, so a red "Verplicht." never stands next to a filled field.
  title.addEventListener('input', () => fTitle.setError(null));
  description.addEventListener('input', () => fDescription.setError(null));
  // Enter in the title moves on to the description. Sending is public and cannot be taken back: only the button does it.
  title.addEventListener('keydown', (e) => {
    const key = /** @type {KeyboardEvent} */ (e);
    if (key.key !== 'Enter' || key.isComposing) return;
    e.preventDefault();
    description.focus();
  });

  const formError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = button({ label: S.feedback.send, variant: 'primary', block: true, type: 'submit' });
  // Unsent text stays when the person leaves and comes back, and also when sending fails: it is only dropped after a send that worked.
  const unsent = persistForm({ userId: me.id, name: 'feedback', controls: { type, title, description }, onReset: syncHints });
  syncHints();

  // After a send that worked: what happened and a link to the issue. Replaced by the next send. A send ends here: the person
  // pressed the button at the bottom of a long form, and this is at the top (focus() also scrolls it into view).
  const result = h('div', { class: 'feedback-result', hidden: true, tabindex: '-1' });
  // The next report is being written: what the last send said no longer belongs next to it.
  for (const control of [type, title, description]) control.addEventListener('input', () => void (result.hidden = true));

  /** @param {{ number: number, url: unknown, duplicate?: boolean }} sent */
  const showSent = (sent) => {
    const message = sent.duplicate ? S.feedback.sentAgain : S.feedback.sent;
    const link = isGithubLink(sent.url) ? sent.url : null;
    result.replaceChildren(
      banner({
        tone: 'ok',
        text: h('p', {}, [
          `${message} `,
          link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: S.feedback.view }) : null,
        ]),
      }),
    );
    result.hidden = false;
    app.toast(message, false, link ? { label: S.feedback.view, run: () => void window.open(link, '_blank', 'noopener,noreferrer') } : undefined);
  };

  const form = h(
    'form',
    {
      class: 'card',
      novalidate: true,
      onsubmit: async (/** @type {Event} */ e) => {
        e.preventDefault();
        // One send at a time: Enter in a field must not start a second one while the first is still on its way.
        if (submit.disabled) return;
        for (const f of [fTitle, fDescription]) f.setError(null);
        formError.hidden = true;
        const t = readTitle(title.value);
        const d = readDescription(description.value);
        if (!t.ok) fTitle.setError(t.code);
        if (!d.ok) fDescription.setError(d.code);
        if (!t.ok || !d.ok) {
          focusFirstInvalid(form);
          return;
        }
        // A disabled button lets go of keyboard focus (the page falls back to <body>): remember it, to give it back.
        const pressed = document.activeElement === submit;
        submit.disabled = true;
        submit.textContent = S.feedback.sending;
        let sentOk = false;
        try {
          const sent = await post('/api/feedback', { type: type.value, title: title.value, description: description.value, screen: app.lastScreen ?? '' });
          // The form is empty again and nothing is kept: the text has left.
          unsent.discard();
          showSent(sent);
          sentOk = true;
        } catch (err) {
          const apiErr = /** @type {import('../api.js').ApiError} */ (err);
          // The typed text stays in the form (and in the unsent input): the person only has to press the button again.
          showFieldErrors({ title: fTitle, description: fDescription }, apiErr);
          formError.textContent = errorText(apiErr);
          formError.hidden = false;
        } finally {
          submit.disabled = false;
          submit.textContent = S.feedback.send;
        }
        if (sentOk) {
          result.focus();
        } else {
          focusFirstInvalid(form);
          // No field is wrong (GitHub is busy, a limit was reached): focus returns to the button, ready for another try.
          if (pressed && !form.contains(document.activeElement)) submit.focus();
        }
      },
    },
    [
      restoredLine(unsent),
      fType.row,
      fTitle.row,
      fDescription.row,
      banner({ tone: 'info', text: S.feedback.notice, extraClass: 'feedback-notice' }),
      formError,
      h('div', { class: 'actions' }, [submit]),
    ],
  );

  return h('div', { class: 'feedback-view' }, [h('h2', { text: S.feedback.title }), h('p', { class: 'hint', text: S.feedback.intro }), result, form]);
}
