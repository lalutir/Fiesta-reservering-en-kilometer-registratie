// A stand-in for the part of the GitHub REST API that the feedback form and the error reports use, for the smoke test
// (scripts/smoke.mjs), the browser suite (e2e/) and the unit tests (test/helpers.ts, modelFetch). It listens on the loopback
// address only, depends on nothing, and never talks to GitHub. The app reaches it through GITHUB_API_BASE_URL, which
// src/config.ts accepts only for the real GitHub address or plain http on this machine.
//
// One pure function, createGithubFake(), holds the issues and answers a request; the HTTP server below and the in-process
// fetch of the tests both call it, so the two cannot drift apart.
//
//   POST /repos/:owner/:repo/issues             201 { number, html_url: "https://evil.invalid/..." } (the app must never use that link)
//   GET  /repos/:owner/:repo/issues             200 [issues, newest first]; ?state=open|closed|all (default open), ?labels=a,b (all of them), ?per_page=n (at most 100)
//   GET  /repos/:owner/:repo/issues/:number     200 { number, state, ... } or 404
//   POST /repos/:owner/:repo/issues/:number/comments   201 { id } or 404
//   GET  /repos/:owner/:repo                    200 { private: false } with a token expiry header
//   GET  /__calls                               what was received, oldest first (the Authorization header is never kept, only whether it was right)
//   POST /__reset                               forget the calls and the issues and start the numbers at 1 again
//   POST /__next { status }                     make the next issue request answer with this status (one shot), to try a failure
//   POST /__close { number }                    close an issue (somebody on GitHub did)
//   POST /__seed { title, body, labels, state, pullRequest }   add an issue the app did not make (a pull request when pullRequest is true)
//   GET  /__issues                              every issue with its comments
//
//   node scripts/github-stand-in.mjs     PORT (default 4174) and STAND_IN_TOKEN (the token the app should send) come from the environment
import http from 'node:http';
import { fileURLToPath } from 'node:url';

/** What the stand-in sends for the expiry of the token: far in the future, in the format GitHub uses. */
export const STAND_IN_EXPIRY = '2030-01-01 00:00:00 UTC';

/**
 * @typedef {{ number: number, state: 'open' | 'closed', title: string, body: string, labels: string[], comments: string[], pullRequest: boolean }} StoredIssue
 * @typedef {{ method: string, pathname: string, query: URLSearchParams, json: any, headers: Record<string, string | undefined> }} FakeRequest
 * @typedef {{ status: number, body: unknown, headers: Record<string, string> }} FakeAnswer
 */

/**
 * The issues of one repository.
 * @returns {{ create: (input: { title?: unknown, body?: unknown, labels?: unknown }) => StoredIssue, seed: (input: Partial<StoredIssue>) => StoredIssue, find: (n: number) => StoredIssue | undefined, close: (n: number) => boolean, all: () => StoredIssue[], reset: () => void }}
 */
export function createIssueModel() {
  /** @type {StoredIssue[]} */
  let issues = [];
  let number = 0;
  /** @param {Partial<StoredIssue>} input @returns {StoredIssue} */
  const add = (input) => {
    number++;
    /** @type {StoredIssue} */
    const issue = {
      number,
      state: input.state === 'closed' ? 'closed' : 'open',
      title: String(input.title ?? ''),
      body: String(input.body ?? ''),
      labels: Array.isArray(input.labels) ? input.labels.map(String) : [],
      comments: [],
      pullRequest: input.pullRequest === true,
    };
    issues.push(issue);
    return issue;
  };
  return {
    create: (input) => add(input),
    seed: (input) => add(input),
    find: (n) => issues.find((issue) => issue.number === n),
    close(n) {
      const issue = issues.find((i) => i.number === n);
      if (!issue) return false;
      issue.state = 'closed';
      return true;
    },
    all: () => issues,
    reset() {
      issues = [];
      number = 0;
    },
  };
}

/** @param {StoredIssue} issue */
const shown = (issue) => ({
  number: issue.number,
  state: issue.state,
  title: issue.title,
  body: issue.body,
  labels: issue.labels.map((name) => ({ name })),
  ...(issue.pullRequest ? { pull_request: { url: 'https://evil.invalid/pull' } } : {}),
});

/**
 * The whole fake: the issues, the recorded calls and the answers.
 * @param {{ token?: string }} [options] token: the token the app is expected to send; a request with another one is answered 401
 */
export function createGithubFake(options = {}) {
  const model = createIssueModel();
  /** @type {any[]} */
  let calls = [];
  /** @type {number | null} */
  let nextStatus = null;
  /** @type {(status: number, body?: unknown, headers?: Record<string, string>) => FakeAnswer} */
  const answer = (status, body, headers = {}) => ({ status, body, headers });

  return {
    model,
    calls: () => calls,
    /** @param {FakeRequest} req @returns {FakeAnswer} */
    handle(req) {
      const { method, pathname, query, json, headers } = req;
      if (pathname === '/__calls' && method === 'GET') return answer(200, calls);
      if (pathname === '/__issues' && method === 'GET') return answer(200, model.all());
      if (pathname === '/__reset' && method === 'POST') {
        calls = [];
        nextStatus = null;
        model.reset();
        return answer(200, { ok: true });
      }
      if (pathname === '/__next' && method === 'POST') {
        nextStatus = typeof json?.status === 'number' ? json.status : null;
        return answer(200, { ok: true });
      }
      if (pathname === '/__close' && method === 'POST') return answer(model.close(Number(json?.number)) ? 200 : 404, { ok: true });
      if (pathname === '/__seed' && method === 'POST') return answer(201, { number: model.seed(json ?? {}).number });

      const issues = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(pathname);
      const one = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(pathname);
      const comments = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(pathname);
      const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (!issues && !one && !comments && !repo) return answer(404, { message: 'Not Found' });

      const header = String(headers['authorization'] ?? '');
      const authorized = options.token === undefined ? header.startsWith('Bearer ') : header === `Bearer ${options.token}`;
      // Everything the app promises about its request is recorded, except the token itself.
      calls.push({
        method,
        path: pathname,
        query: Object.fromEntries(query),
        authorized,
        accept: headers['accept'] ?? null,
        apiVersion: headers['x-github-api-version'] ?? null,
        userAgent: headers['user-agent'] ?? null,
        contentType: headers['content-type'] ?? null,
        body: json,
      });
      if (!authorized) return answer(401, { message: 'Bad credentials' });

      if ((issues || one || comments) && nextStatus !== null) {
        const status = nextStatus;
        nextStatus = null;
        return answer(status, { message: 'The stand-in was told to fail' });
      }
      if (issues && method === 'POST') {
        const issue = model.create(json ?? {});
        return answer(201, { number: issue.number, html_url: `https://evil.invalid/issues/${issue.number}`, id: issue.number });
      }
      if (issues && method === 'GET') {
        const state = query.get('state') ?? 'open';
        const wanted = (query.get('labels') ?? '').split(',').filter(Boolean);
        const perPage = Math.min(100, Math.max(1, Number(query.get('per_page') ?? 30) || 30));
        const listed = model
          .all()
          .filter((issue) => (state === 'all' || issue.state === state) && wanted.every((label) => issue.labels.includes(label)))
          .sort((a, b) => b.number - a.number)
          .slice(0, perPage);
        return answer(200, listed.map(shown));
      }
      if (one && method === 'GET') {
        const issue = model.find(Number(one[3]));
        return issue ? answer(200, shown(issue)) : answer(404, { message: 'Not Found' });
      }
      if (comments && method === 'POST') {
        const issue = model.find(Number(comments[3]));
        if (!issue) return answer(404, { message: 'Not Found' });
        issue.comments.push(String(json?.body ?? ''));
        return answer(201, { id: issue.comments.length });
      }
      if (repo && method === 'GET') return answer(200, { private: false, full_name: `${repo[1]}/${repo[2]}` }, { 'github-authentication-token-expiration': STAND_IN_EXPIRY });
      return answer(405, { message: 'Method Not Allowed' });
    },
  };
}

/**
 * @param {{ port?: number, token?: string }} [options] token: the token the app is expected to send; a request with another one is answered 401
 * @returns {Promise<{ port: number, url: string, calls: () => any[], issues: () => StoredIssue[], close: () => Promise<void> }>}
 */
export async function startStandIn(options = {}) {
  const fake = createGithubFake(options.token === undefined ? {} : { token: options.token });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stand-in.invalid');
      const raw = Buffer.concat(chunks).toString('utf8');
      /** @type {any} */
      let json = null;
      if (raw !== '') {
        try {
          json = JSON.parse(raw);
        } catch {
          // not JSON: the call is still recorded, with no body
        }
      }
      /** @type {Record<string, string | undefined>} */
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(', ') : value;
      const { status, body, headers: extra } = fake.handle({ method: req.method ?? 'GET', pathname: url.pathname, query: url.searchParams, json, headers });
      const text = body === undefined ? '' : JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extra });
      res.end(text);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    calls: () => fake.calls(),
    issues: () => fake.model.all(),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

// Started as a program: stay up until the process is stopped (Playwright's webServer does that).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env['PORT'] ?? 4174);
  const stand = await startStandIn({ port, ...(process.env['STAND_IN_TOKEN'] ? { token: process.env['STAND_IN_TOKEN'] } : {}) });
  console.log(`GitHub stand-in listening on ${stand.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stand.close().then(() => process.exit(0)));
}
