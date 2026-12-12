// The one line of an error report that is written in Dutch: the generated part of the issue title, "Fout op Ritten:
// POST /api/usage/:id gaf 500". The title of the issue is "{display name} - {this}", like the feedback form's (the name
// first, so the owner sees whose phone it was).
//
// It is made ONLY from a fixed vocabulary: a label per screen (the table below, tied to the titles of the places of the
// app by test/error-report-text.test.ts), the name of an error class from a short list, a file name that passed
// isAppFileName, and a route pattern and status the server worked out itself. Nothing a person typed and nothing a
// client could choose freely ever gets into it, so the title cannot carry a mention, a link or a reference.
// Everything else in the issue is English (src/error-report-text.ts), the language of the repository.

/** The Dutch name of each screen a report can come from: what the page is called in the app (public/nav.js titleOf). */
export const SCREEN_LABELS: Readonly<Record<string, string>> = {
  home: 'Start',
  agenda: 'Agenda',
  reserve: 'Boeken',
  series: 'Vaste reserveringen',
  inbox: 'Inbox',
  usage: 'Ritten',
  fuel: 'Brandstof en kosten',
  tickets: 'Verkeersboetes',
  stats: 'Statistieken',
  history: 'Historie',
  car: 'Auto',
  account: 'Account',
};

/** The names of error classes a report may carry. Anything else (a name somebody set to a sentence) is just "Error". */
export const ERROR_NAMES: readonly string[] = ['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'DOMException'];

export interface TitleFacts {
  kind: 'error' | 'rejection' | 'shell' | 'api' | 'shape';
  /** A screen name, or anything else for "unknown". */
  screen: string;
  /** A name from ERROR_NAMES. */
  errorName: string;
  /** The file of the first frame of the app, when there is one (already validated). */
  file: string | null;
  /** The request, for a failed or odd answer of the server: the method, the route pattern the server found, the status. */
  api: { method: string; template: string; status: number } | null;
}

/** "Fout op Ritten: POST /api/usage/:id gaf 500", "Fout op Boeken: TypeError in views/reserve.js", "Fout in de app: Error". */
export function generatedTitle(facts: TitleFacts): string {
  const label = SCREEN_LABELS[facts.screen];
  const where = label === undefined ? 'Fout in de app' : `Fout op ${label}`;
  if (facts.api !== null) {
    const request = `${facts.api.method} ${facts.api.template}`;
    return `${where}: ${request} ${facts.kind === 'shape' ? 'gaf een onverwacht antwoord' : `gaf ${facts.api.status}`}`;
  }
  return `${where}: ${facts.errorName}${facts.file !== null ? ` in ${facts.file}` : ''}`;
}
