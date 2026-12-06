// The words around the feedback form that are not code: what docs/DEPLOYMENT.md tells the owner about the token, the label,
// the expiry, a public and a private repository, what README.md and .env.example say, and that every sentence these
// documents quote from the app is a sentence the app really has. The numbers (limits, windows) are pinned in
// test/feedback.test.ts; the Dutch words and the glossary in test/dutch.test.ts.
//
// The documents are read as text with LF line endings (a Windows checkout may have CRLF) and, for sentences, with every
// run of white space as one space, so that a line break in the middle of a sentence does not matter.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { S } from '../public/strings.js';
import { loadConfig } from '../src/config.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const guide = read('docs/DEPLOYMENT.md');

/** The "### Feedback to GitHub" subsection of section 18, up to the next heading. */
function subsection(): string {
  const start = guide.indexOf('### Feedback to GitHub');
  assert.ok(start >= 0, 'the guide has a subsection "Feedback to GitHub"');
  const rest = guide.slice(start + 4);
  const next = rest.search(/^#{2,3} /m);
  return flat(next < 0 ? rest : rest.slice(0, next));
}

/** The table rows (troubleshooting) of the guide that are about the link with GitHub. */
function troubleshootingRows(): string[] {
  return guide.split('\n').filter((line) => /^\|/.test(line) && /GITHUB_(TOKEN|REPO)|feedback|GitHub/.test(line)).map(flat);
}

test('the guide has the feedback setup in section 18, as an update with no migration, and says that the feature is off until both settings are filled in', () => {
  const at = guide.search(/^## 18\. /m);
  assert.ok(at >= 0 && guide.indexOf('### Feedback to GitHub') > at, 'it is part of section 18');
  const text = subsection();
  for (const needle of [/There is no migration/, /no `pre-migrate` copy is written/, /a backup holds nothing of this/, /The feature is \*\*off\*\* until you fill in two settings/]) {
    assert.match(text, needle);
  }
  // It says what the feature does, in the words the code uses: the title, the labels, and what the body holds.
  for (const needle of [/`\{display name\} - \{title\}`/, /`bug` or `enhancement`\s+plus `via-app`/, /never an e-mail address, user name, IP address, session or raw user agent/, /Nothing is stored in the app/]) {
    assert.match(text, needle);
  }
});

test('the guide tells the owner how to make the token: this repository only, Issues read and write and nothing else, with an expiry, and where it goes', () => {
  const text = subsection();
  assert.match(text, /Create a fine-grained token/);
  assert.match(text, /Repository access\*: \*\*Only select repositories\*\*, and pick \*\*this repository only\*\*/);
  assert.match(text, /Repository permissions\*: \*\*Issues: Read and write\*\*\. Nothing else/);
  assert.match(text, /Expiration\*: set one/, 'an expiry is asked for');
  assert.match(text, /The token stops working that day/, 'and what the expiry means');
  assert.match(text, /A token without an expiry is a standing key to your repository/, 'and why');
  // Both settings go in .env on the droplet, and a plain restart does not read them again.
  assert.match(text, /GITHUB_REPO=your-account\/your-repository/);
  assert.match(text, /GITHUB_TOKEN=github_pat_\.\.\./);
  assert.match(text, /docker compose up -d +# recreates the container, so the new \.env is read \(a plain restart is not enough\)/);
  assert.match(text, /Never paste the token into chat, a commit, an issue or a screenshot/);
  assert.match(text, /`GITHUB_REPO` must be written `owner\/name`/);
  assert.match(text, /Exactly one of the two set is a start-up error/);
});

test('the guide says that the label via-app must exist first, and that the app never makes a label', () => {
  const text = subsection();
  assert.match(text, /\*\*1\. Create the label first\.\*\*/);
  assert.match(text, /name `via-app`/);
  assert.match(text, /`bug` and `enhancement` exist in a new repository; the app never creates a label/);
  assert.match(text, /was \*\*not verified\*\*/, 'what GitHub does with a label that does not exist is said to be unverified');
});

test('the guide says what happens when the token expires, in the words a person reads', () => {
  const text = subsection();
  assert.match(text, /\*\*When the token expires or is revoked\.\*\*/);
  assert.match(text, /keep their text in the form/);
  assert.match(text, /Make a new token \(step 2\), replace `GITHUB_TOKEN` in `\.env`, `docker compose up -d`, and revoke the old one on GitHub/);
  // The log line it shows is the one the code writes.
  const feedback = read('src/feedback.ts');
  assert.ok(feedback.includes("event: 'feedback.failed'"), 'the log event the guide names exists');
  assert.match(text, /"event":"feedback\.failed","kind":"bug","reason":"feedback_github_denied","status":401/);
  assert.ok(feedback.includes("'feedback_github_denied'"), 'and so does its reason');
  assert.match(text, /never\s+GitHub's own text or what was typed/);
});

test('the guide says that a public repository makes what people type public, and that a private one is configuration only', () => {
  const text = subsection();
  assert.match(text, /\*\*This repository is public, so what people type is public\.\*\*/);
  assert.match(text, /display name of the person \(not their user name\)\s+is in the issue title/);
  assert.match(text, /The form says so before it is sent/);
  assert.match(text, /\*\*Moving to a private repository is configuration only:\*\* change `GITHUB_REPO`/);
  assert.match(text, /give the token access to that repository/);
  assert.match(text, /Nothing in the app changes/);
  assert.match(text, /The link that people get after sending then opens only for people with access to that repository/);
  assert.match(text, /answered by GitHub with 404/, 'a private repository the token cannot see is a 404');
  // The notice the form shows is neutral, so that what the guide says stays true when the repository is private:
  // it names no repository, does not say "public" as a fact, and says that the text CAN be seen by everybody.
  const notice = S.feedback.notice;
  assert.match(notice, /kunnen voor iedereen zichtbaar zijn/);
  assert.doesNotMatch(notice, /openbaar|publiek|public|github\.com|\//i, 'no claim that is only true of a public repository, and no name of a repository');
  assert.match(notice, /wachtwoorden of privégegevens/);
});

test('the guide says that the limits and the duplicate guard start again at a restart', () => {
  const text = subsection();
  assert.match(text, /all in the memory of the one app process/);
  assert.match(text, /start again at zero after a restart/);
  assert.match(text, /two app\s+containers would each have their own/);
});

test('the guide says what could not be verified', () => {
  const text = subsection();
  assert.match(text, /\*\*Not verified\*\* \(nothing here ran against the real GitHub\)/);
  for (const needle of [
    /that your real token creates an issue/,
    /what GitHub does with a label\s+that does not exist/,
    /whether a title that contains something\s+that looks like a reference is shown as a link/,
    /whether and in which format GitHub sends the token's expiry date/,
    /whether an inaccessible private repository is answered 404 or 401/,
    /on\s+a real phone and with a screen reader/,
  ]) assert.match(text, needle);
  assert.match(text, /No real issue was ever created/);
});

test('the guide has a troubleshooting row for each way the link breaks, and for the half configuration', () => {
  const rows = troubleshootingRows();
  const row = (needle: RegExp): string => {
    const found = rows.find((r) => needle.test(r));
    assert.ok(found, `a troubleshooting row for ${needle}`);
    return found;
  };
  const denied = row(/token refused/);
  assert.match(denied, /Issues: Read and write/);
  assert.match(denied, /docker compose up -d/);
  assert.match(denied, /feedback\.failed/);
  const notFound = row(/repository was not found/);
  assert.match(notFound, /GITHUB_REPO/);
  assert.match(notFound, /private/);
  assert.match(notFound, /404/);
  const halfway = row(/GitHub feedback needs GITHUB_TOKEN and GITHUB_REPO together/);
  assert.match(halfway, /restarting/);
  assert.match(halfway, /Fill in both or empty both/);
  assert.match(halfway, /unset GITHUB_TOKEN/);
});

test('every sentence that the guide quotes from the app is a sentence the app really has', () => {
  // The guide quotes Dutch sentences that people read, the English start-up error, log fields and codes. When the words of
  // the app change (they did: the member sentences were reworded after the guide was written), the guide must follow.
  const corpus = [read('public/strings.js'), ...fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.ts')).map((f) => read(`src/${f}`))].join('\n');
  const text = [subsection(), ...troubleshootingRows()].join('\n');
  const quotes = [...text.matchAll(/"([^"]{4,}?)"/g)].map((m) => m[1] as string);
  const sentences = quotes.filter((q) => /\s/.test(q));
  assert.ok(sentences.length >= 4, `the guide quotes at least four sentences (found ${sentences.length})`);
  for (const sentence of sentences) assert.ok(corpus.includes(sentence), `the guide quotes "${sentence}" but the app has no such sentence`);
  for (const word of quotes.filter((q) => !/\s/.test(q))) assert.ok(corpus.includes(word), `the guide quotes "${word}" but the code never writes it`);
  // The English start-up error is the real one.
  assert.throws(() => loadConfig({ GITHUB_TOKEN: 'a-token-of-some-length' }), /GitHub feedback needs GITHUB_TOKEN and GITHUB_REPO together/);
});

test('the guide has the update and the way back in its checklists, and the switch-off', () => {
  const flatGuide = flat(guide);
  assert.match(flatGuide, /With\s+`GITHUB_TOKEN` and `GITHUB_REPO` still empty there is no \*Feedback\* row under Meer/);
  assert.match(flatGuide, /the admin Retention tab's \*Controleer GitHub-koppeling\* says the link works/);
  assert.match(flatGuide, /appears as an issue `\{your name\} - \{title\}` with the labels `bug` and `via-app`\. Close that test issue/);
  assert.match(flatGuide, /Feedback to GitHub: empty `GITHUB_TOKEN` and `GITHUB_REPO` in `\.env`, then `docker compose up -d`; the row under Meer disappears and nothing is sent\. Then revoke the token on GitHub/);
});

test('README says what the feedback form is, what it is not, and what was not verified', () => {
  const readme = flat(read('README.md'));
  for (const needle of [
    /\*\*Feedback becomes a GitHub issue\.\*\*/,
    /`POST \/repos\/\{owner\}\/\{repo\}\/issues`/,
    /`\{display name\} - \{title\}`/,
    /the label `bug` or `enhancement` plus `via-app`/,
    /never an e-mail address, user name, IP address, session or raw user agent/,
    /It is off until `GITHUB_TOKEN` \(a fine-grained token for this repository only, Issues: Read and write, with an expiry\) and `GITHUB_REPO` \(`owner\/name`\) are both in `\.env`; exactly one of them is a start-up error/,
    /Nothing is stored in the database/,
    /A private repository is `GITHUB_REPO` plus a token and nothing else; the notice before sending is worded so that it stays true/,
    /no GitHub text and no token reaches an answer or a log line, and a failure never answers 401/i,
    /\*\*Feedback\.\*\* Never tried against the real GitHub/,
    /Not verified: that a real token creates the issue, what GitHub does with a label that does not exist \(create `via-app` first\)/,
    /The limits and the duplicate guard are per process and reset at a restart/,
  ]) assert.match(readme, needle);
  assert.match(readme, /\[docs\/DEPLOYMENT\.md\]\(docs\/DEPLOYMENT\.md\), section 18/, 'it points at the guide');
});

test('.env.example explains the two settings, keeps them empty and does not advertise the test-only address', () => {
  const example = read('.env.example');
  const comment = flat(example.slice(example.indexOf('# --- Feedback to GitHub'), example.indexOf('GITHUB_REPO=')).replace(/^# ?/gm, ''));
  for (const needle of [
    /It switches on only when BOTH are filled in; exactly one of them is a start-up error/,
    /Leave both empty and the screen says "not set up" and nothing is ever sent/,
    /fine-grained personal access token for THAT repository only/,
    /Issues: Read and write/,
    /short expiry/,
    /Create the label "via-app" in the repository first/,
    /The names and texts people type land in the repository: public if it is public/,
    /GITHUB_TOKEN is also the name the gh CLI and Codespaces export/,
    /docs\/DEPLOYMENT\.md, section 18/,
  ]) assert.match(comment, needle);
  assert.match(example, /^GITHUB_REPO=$/m);
  assert.match(example, /^GITHUB_TOKEN=$/m);
  assert.doesNotMatch(example, /GITHUB_API_BASE_URL/);
});
