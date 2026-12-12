// What the trail of steps (public/trace.js) may call a control. A report of an error goes to a PUBLIC repository, so a step may
// carry the name of a button only when that name is a sentence of the app itself (public/strings.js): "Boeken", "Rit opslaan".
// Anything else a control can be called is somebody's data: a note, another person's name, an amount ("Annuleer de
// reservering van Anna van 14:00"). Such a name never leaves the page; the trail then says what kind of control it was and on
// which screen, nothing more.
//
// The policy is built once from the dictionary:
//  - a static string (at most 80 characters) is a label;
//  - a function of the dictionary is a template: it is rendered with sentinels (private-use characters nobody types) for its
//    arguments, which gives the text around the gaps ("Annuleer de reservering van … van …"). A name that matches the
//    template is recorded as THE TEMPLATE, never with what stood in the gaps.
//  - a function that throws, ignores its arguments, or leaves almost nothing of its own in the text (an identity such as
//    `(name) => name`, which would match any name at all) is not a template. The floor is four letters of literal text.
// Pure and without side effects apart from the one-time walk over the dictionary; nothing here reads the page.
import { S } from './strings.js';

/** The longest static string that is a label: a longer one is a sentence of explanation, not the name of a control. */
export const STATIC_MAX = 80;
/** A template needs at least this many letters of its own text, or it would match nearly anything. */
export const MIN_LITERAL_LETTERS = 4;
/** The most a gap of a template may hold: longer than any name of a person or a note that fits on a button. */
const GAP_MAX = 200;
/** One sentinel per argument: private-use characters (U+E000 and up), which a person does not type and a name never holds. */
const SENTINELS = [0xe000, 0xe001, 0xe002, 0xe003, 0xe004].map((code) => String.fromCodePoint(code));
const SENTINEL_CLASS = `[${SENTINELS.join('')}]+`;
const GAP = '…';

/**
 * @typedef {object} Template
 * @property {string} text what is recorded: the literal text with a gap mark where the dynamic parts stand
 * @property {RegExp} pattern an anchored pattern that a name must match as a whole
 * @property {number} letters how many letters of literal text there are
 */

/**
 * One line: white space collapsed, trimmed. Names of controls are compared like this.
 * @param {string} text
 * @returns {string}
 */
export function plain(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/** @param {string} text */
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The template of one function of the dictionary, or null when it is not one.
 * @param {(...args: any[]) => unknown} fn
 * @returns {Template | null}
 */
function templateOf(fn) {
  const arity = Math.max(1, Math.min(fn.length, SENTINELS.length));
  /** @type {unknown} */
  let out;
  try {
    out = fn(...SENTINELS.slice(0, arity));
  } catch {
    return null;
  }
  if (typeof out !== 'string') return null;
  if (/undefined|NaN|\[object|Infinity/.test(out)) return null;
  // It must really use its arguments: a function that returns the same text whatever it is given is a static string in disguise.
  if (!new RegExp(SENTINEL_CLASS, 'u').test(out)) return null;
  const sentinels = new RegExp(SENTINEL_CLASS, 'gu');
  const literal = out.split(sentinels).map(plain);
  const letters = literal.join('').match(/\p{L}/gu)?.length ?? 0;
  if (letters < MIN_LITERAL_LETTERS) return null;
  const text = plain(out.replace(sentinels, GAP));
  if (text.length > 160) return null;
  const parts = out.split(sentinels).map((part) => escapeRe(part).replace(/\s+/g, '\\s+'));
  return { text, pattern: new RegExp(`^${parts.join(`.{0,${GAP_MAX}}?`)}$`, 'su'), letters };
}

/**
 * @typedef {object} Policy
 * @property {Set<string>} labels
 * @property {Template[]} templates longest literal text first
 * @property {(name: string | null | undefined) => string | null} nameOf the recordable name, or null for "say only what kind of control"
 */

/**
 * Build the policy from a dictionary (the real one is S; a test hands in its own).
 * @param {unknown} dictionary
 * @returns {Policy}
 */
export function buildPolicy(dictionary) {
  /** @type {Set<string>} */
  const labels = new Set();
  /** @type {Map<string, Template>} */
  const found = new Map();
  /** @type {Set<unknown>} */
  const seen = new Set();
  /** @param {unknown} node */
  const walk = (node) => {
    if (typeof node === 'string') {
      const line = plain(node);
      if (line !== '' && line.length <= STATIC_MAX) labels.add(line);
    } else if (typeof node === 'function') {
      const template = templateOf(/** @type {(...args: any[]) => unknown} */ (node));
      if (template && !found.has(template.text)) found.set(template.text, template);
    } else if (node !== null && typeof node === 'object' && !seen.has(node)) {
      seen.add(node);
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(dictionary);
  const templates = [...found.values()].sort((a, b) => b.letters - a.letters);
  return {
    labels,
    templates,
    nameOf(name) {
      if (typeof name !== 'string') return null;
      const line = plain(name);
      if (line === '' || line.length > STATIC_MAX + GAP_MAX * 2) return null;
      if (labels.has(line)) return line;
      for (const template of templates) if (template.pattern.test(line)) return template.text;
      return null;
    },
  };
}

const policy = buildPolicy(S);

/**
 * The name a control may be recorded under: its own text when that is a sentence of the app, the template when it is a sentence
 * with gaps, null otherwise (then the trail says only the role and the screen).
 * @param {string | null | undefined} name the accessible name of the control
 * @returns {string | null}
 */
export const nameOf = (name) => policy.nameOf(name);
