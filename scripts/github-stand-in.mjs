// A stand-in for the part of the GitHub REST API that the feedback form uses, for the smoke test (scripts/smoke.mjs)
// and the browser suite (e2e/). It listens on the loopback address only, depends on nothing, and never talks to GitHub.
// The app reaches it through GITHUB_API_BASE_URL, which src/config.ts accepts only for the real GitHub address or plain
// http on this machine.
//
//   POST /repos/:owner/:repo/issues   201 { number, html_url: "https://evil.invalid/..." } (the app must never use that link)
//   GET  /repos/:owner/:repo          200 { private: false } with a token expiry header
//   GET  /__calls                     what was received, oldest first (the Authorization header is never kept, only whether it was right)
//   POST /__reset                     forget the calls and start the issue numbers at 1 again
//   POST /__next { status }           make the next issue request answer with this status (one shot), to try a failure
//
//   node scripts/github-stand-in.mjs     PORT (default 4174) and STAND_IN_TOKEN (the token the app should send) come from the environment
import http from 'node:http';
import { fileURLToPath } from 'node:url';

/** What the stand-in sends for the expiry of the token: far in the future, in the format GitHub uses. */
export const STAND_IN_EXPIRY = '2030-01-01 00:00:00 UTC';

/**
 * @param {{ port?: number, token?: string }} [options] token: the token the app is expected to send; a request with another one is answered 401
 * @returns {Promise<{ port: number, url: string, calls: () => any[], close: () => Promise<void> }>}
 */
export async function startStandIn(options = {}) {
  /** @type {any[]} */
  let calls = [];
  let number = 0;
  /** @type {number | null} */
  let nextStatus = null;

  const send = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };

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

      if (url.pathname === '/__calls' && req.method === 'GET') return send(res, 200, calls);
      if (url.pathname === '/__reset' && req.method === 'POST') {
        calls = [];
        number = 0;
        nextStatus = null;
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/__next' && req.method === 'POST') {
        nextStatus = typeof json?.status === 'number' ? json.status : null;
        return send(res, 200, { ok: true });
      }

      const issues = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(url.pathname);
      const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (!issues && !repo) return send(res, 404, { message: 'Not Found' });

      const header = String(req.headers['authorization'] ?? '');
      const authorized = options.token === undefined ? header.startsWith('Bearer ') : header === `Bearer ${options.token}`;
      // Everything the app promises about its request is recorded, except the token itself.
      calls.push({
        method: req.method,
        path: url.pathname,
        authorized,
        accept: req.headers['accept'] ?? null,
        apiVersion: req.headers['x-github-api-version'] ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        contentType: req.headers['content-type'] ?? null,
        body: json,
      });
      if (!authorized) return send(res, 401, { message: 'Bad credentials' });

      if (issues && req.method === 'POST') {
        if (nextStatus !== null) {
          const status = nextStatus;
          nextStatus = null;
          return send(res, status, { message: 'The stand-in was told to fail' });
        }
        number++;
        return send(res, 201, { number, html_url: `https://evil.invalid/issues/${number}`, id: number });
      }
      if (repo && req.method === 'GET') return send(res, 200, { private: false, full_name: `${repo[1]}/${repo[2]}` }, { 'github-authentication-token-expiration': STAND_IN_EXPIRY });
      return send(res, 405, { message: 'Method Not Allowed' });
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
    calls: () => calls,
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
