// Build the project, start the BUILT server (dist/src/server.js, the same layout
// the Docker image uses) on a free port with a throw-away data directory, and
// check the basics over real HTTP. This is what catches "works in dev, breaks in
// the image" problems such as the public/ and shared/ directories not being found.
//   npm run smoke
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = { username: 'smoke', password: 'smoke-test-password-1' };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const failures = [];
let checks = 0;
async function check(name, fn) {
  checks++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${err instanceof Error ? err.message : err}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

console.log('Building...');
execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
});

const port = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-smoke-'));
const env = { ...process.env };
// public/ and shared/ must be found from dist/src without any override. The push and payment
// settings are cleared too: the smoke test must never send anything to a push service or to Tikkie.
for (const key of [
  'PUBLIC_DIR',
  'SHARED_DIR',
  'TRUST_PROXY',
  'HOUSEHOLD_TZ',
  'BACKUP_KEEP_DAYS',
  'STATS_RETENTION_MONTHS',
  'SCRYPT_R',
  'DOMAIN',
  'PUSH_CONTACT',
  'PUSH_ENABLED',
  'TIKKIE_PAYMENT_REQUEST_URL',
  'TIKKIE_API_KEY',
  'TIKKIE_ACCESS_TOKEN',
  // The feedback form talks to GitHub only when these are set, and never from the smoke test except to the loopback
  // stand-in of the third server below. GITHUB_TOKEN is also what the gh CLI and Codespaces export: clear it.
  'GITHUB_TOKEN',
  'GITHUB_REPO',
  'GITHUB_API_BASE_URL',
  // Error reports follow the same settings: on by default, and only ever sent to that stand-in.
  'ERROR_REPORTS',
]) {
  delete env[key];
}
Object.assign(env, {
  PORT: String(port),
  BIND_HOST: '127.0.0.1',
  DATA_DIR: dataDir,
  COOKIE_SECURE: 'false',
  ADMIN_USERNAME: ADMIN.username,
  ADMIN_PASSWORD: ADMIN.password,
  SCRYPT_N: '1024',
  SCRYPT_P: '1',
});

const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join('dist', 'src', 'server.js')], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));
let exited = false;
const exitPromise = new Promise((resolve) =>
  child.on('exit', (code) => {
    exited = true;
    resolve(code);
  }),
);

const base = `http://127.0.0.1:${port}`;

async function waitUntilUp() {
  for (let i = 0; i < 100; i++) {
    if (exited) throw new Error(`server exited early:\n${output}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server did not start:\n${output}`);
}

try {
  console.log(`Starting dist/src/server.js on port ${port}...`);
  await waitUntilUp();

  await check('GET /api/health is ok', async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status === 200, `status ${res.status}`);
    expect((await res.json()).status === 'ok', 'body');
  });
  await check('GET / serves the app shell from public/', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status === 200, `status ${res.status}`);
    expect((res.headers.get('content-type') ?? '').startsWith('text/html'), 'content-type');
    const html = await res.text();
    expect(html.includes('rel="manifest"') && html.includes('/app.js') && html.includes('<html lang="nl">'), 'index.html content (Dutch)');
  });
  await check('GET /shared/time.js and /shared/format.js serve the shared modules', async () => {
    const res = await fetch(`${base}/shared/time.js`);
    expect(res.status === 200, `status ${res.status}`);
    expect((res.headers.get('content-type') ?? '').startsWith('text/javascript'), 'content-type');
    expect((await res.text()).includes('addCalendarMonths'), 'content');
    const format = await fetch(`${base}/shared/format.js`);
    expect(format.status === 200 && (format.headers.get('content-type') ?? '').startsWith('text/javascript'), `format.js gave ${format.status}`);
    expect((await format.text()).includes('formatEuro'), 'format.js content');
  });
  await check('manifest, service worker and icons are served', async () => {
    const manifest = await fetch(`${base}/manifest.webmanifest`);
    expect(manifest.status === 200 && (await manifest.json()).display === 'standalone', 'manifest');
    expect((await fetch(`${base}/sw.js`)).status === 200, 'sw.js');
    const icon = await fetch(`${base}/icons/icon-192.png`);
    expect(icon.status === 200 && icon.headers.get('content-type') === 'image/png', 'icon');
  });
  await check('anonymous /admin redirects to / and its assets are forbidden', async () => {
    const page = await fetch(`${base}/admin`, { redirect: 'manual' });
    expect(page.status === 302 && page.headers.get('location') === '/', `page ${page.status} ${page.headers.get('location')}`);
    const asset = await fetch(`${base}/admin/admin.js`, { redirect: 'manual' });
    expect(asset.status === 403, `asset ${asset.status}`);
  });
  await check('anonymous API call is 401', async () => {
    expect((await fetch(`${base}/api/reservations`)).status === 401, 'status');
  });

  let cookie = '';
  await check('login round trip (bootstrap admin from env)', async () => {
    const bad = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN.username, password: 'definitely-wrong-password' }),
    });
    expect(bad.status === 401, `wrong password gave ${bad.status}`);
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ADMIN),
    });
    expect(res.status === 200, `login ${res.status}`);
    const setCookie = res.headers.getSetCookie()[0] ?? '';
    expect(/HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), `cookie flags: ${setCookie}`);
    cookie = setCookie.split(';')[0];
    const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
    expect(me.status === 200 && (await me.json()).user.role === 'admin', 'me');
  });
  await check('signed-in admin reaches /admin/ and a reservation round trip works', async () => {
    const noSlash = await fetch(`${base}/admin`, { redirect: 'manual', headers: { Cookie: cookie } });
    expect(noSlash.status === 302 && noSlash.headers.get('location') === '/admin/', 'redirect to /admin/');
    const page = await fetch(`${base}/admin/`, { headers: { Cookie: cookie } });
    expect(page.status === 200, `admin page ${page.status}`);
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const end = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const made = await fetch(`${base}/api/reservations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ start, end }),
    });
    expect(made.status === 201, `create ${made.status}`);
    const clash = await fetch(`${base}/api/reservations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ start, end }),
    });
    expect(clash.status === 409, `overlap ${clash.status}`);
  });
  await check('reminders: the key endpoint needs a login and reports push as off without a configured address', async () => {
    expect((await fetch(`${base}/api/push/key`)).status === 401, 'anonymous');
    const res = await fetch(`${base}/api/push/key`, { headers: { Cookie: cookie } });
    expect(res.status === 200, `status ${res.status}`);
    expect((await res.json()).enabled === false, 'push should be off here');
  });
  await check('startup log says why reminders are off when no https address is configured', async () => {
    expect(output.includes('"event":"server.warning"') && output.includes('Reminders are off'), 'no "Reminders are off" warning in the startup log');
    expect(!output.includes('mailto:') && !output.includes('BEGIN'), 'the warning must not echo any address or key');
  });
  await check('a drive can be started as a draft and shows up as km to register, then finishes', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const started = await fetch(`${base}/api/usage`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ status: 'draft', start: new Date().toISOString(), odometerStart: 1000 }),
    });
    expect(started.status === 201, `draft ${started.status}`);
    const draft = (await started.json()).usage;
    expect(draft.status === 'draft' && draft.end === null, 'draft shape');
    const pending = await (await fetch(`${base}/api/usage/pending`, { headers: { Cookie: cookie } })).json();
    expect(pending.count === 1, `pending count ${pending.count}`);
    const finished = await fetch(`${base}/api/usage/${draft.id}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ status: 'completed', end: new Date().toISOString(), odometerEnd: 1042 }),
    });
    expect(finished.status === 200, `finish ${finished.status}`);
    expect((await finished.json()).usage.distanceKm === 42, 'distance');
    const after = await (await fetch(`${base}/api/usage/pending`, { headers: { Cookie: cookie } })).json();
    expect(after.count === 0, `pending count after finishing ${after.count}`);
  });
  await check('kilometres for another person need a note, the fuel share follows them (the admin pays none), and the debtor can say "I have paid"', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    const password = 'smoke-ben-password-1';
    const made = await fetch(`${base}/api/admin/users`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'smokeben', displayName: 'Ben', password }) });
    expect(made.status === 201, `create user ${made.status}`);
    const ben = (await made.json()).user;

    const drive = (start, end, odometerStart, odometerEnd, extra = {}) =>
      fetch(`${base}/api/usage`, { method: 'POST', headers: json, body: JSON.stringify({ start: hoursAgo(start), end: hoursAgo(end), odometerStart, odometerEnd, ...extra }) });
    expect((await drive(10, 9, 2000, 2100)).status === 201, 'the admin\'s own drive');
    const noNote = await drive(8, 7, 2100, 2150, { kmFor: 'person', kmUserId: ben.id });
    expect(noNote.status === 422 && (await noNote.json()).error.fields.note === 'required', `a drive for somebody else without a note gave ${noNote.status}`);
    const forBen = await drive(8, 7, 2100, 2150, { kmFor: 'person', kmUserId: ben.id, note: 'Took Ben to the station' });
    expect(forBen.status === 201, `the drive for Ben ${forBen.status}`);
    expect((await forBen.json()).usage.kmUserName === 'Ben', 'the answer names whose kilometres they are');

    const summary = await (await fetch(`${base}/api/usage/summary`, { headers: { Cookie: cookie } })).json();
    const bens = summary.items.find((i) => i.userId === ben.id);
    expect(bens?.km === 50 && summary.together.km === 0, `summary: Ben ${bens?.km}, together ${summary.together?.km}`);

    const fuel = await fetch(`${base}/api/fuel`, { method: 'POST', headers: json, body: JSON.stringify({ at: hoursAgo(1), millilitres: 40000, totalCents: 6000, odometer: 2150 }) });
    expect(fuel.status === 201, `fill-up ${fuel.status}`);
    const fuelId = (await fuel.json()).fuel.id;

    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'smokeben', password }) });
    expect(login.status === 200, `Ben signs in ${login.status}`);
    const benCookie = (login.headers.getSetCookie()[0] ?? '').split(';')[0];
    const listed = await (await fetch(`${base}/api/fuel`, { headers: { Cookie: benCookie } })).json();
    const share = listed.items.find((f) => f.id === fuelId)?.shares.find((s) => s.userId === ben.id);
    // The admin's own kilometres (the 100 km above) do not count: Ben, whose 50 km the admin drove, pays the whole 60.00.
    expect(share?.dueCents === 6000 && share.can.selfPaid === true, `Ben's share ${JSON.stringify(share)}`);
    const shares = listed.items.find((f) => f.id === fuelId)?.shares ?? [];
    expect(shares.length === 1 && shares[0].userId === ben.id, `only Ben has a share, the admin has none: ${JSON.stringify(shares.map((s) => s.userName))}`);
    const paid = await fetch(`${base}/api/fuel/${fuelId}/requests/${ben.id}/paid`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: benCookie }, body: JSON.stringify({ paid: true }) });
    expect(paid.status === 200, `I have paid ${paid.status}`);
    const after = await (await fetch(`${base}/api/fuel`, { headers: { Cookie: benCookie } })).json();
    expect(after.balances.length === 0, `balances after paying ${JSON.stringify(after.balances)}`);
  });
  // Relies on the two drives the previous check logged: 10 to 9 hours ago (the admin's own kilometres)
  // and 8 to 7 hours ago (the admin drove, the kilometres are Ben's).
  await check('a traffic ticket is matched to whoever drove at that moment, also when the kilometres are someone else\'s, and the list is newest first', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    expect((await fetch(`${base}/api/tickets`)).status === 401, 'anonymous gets 401');
    const adminId = (await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })).json()).user.id;
    const add = async (hours, extra = {}) => {
      const res = await fetch(`${base}/api/tickets`, { method: 'POST', headers: json, body: JSON.stringify({ at: hoursAgo(hours), ...extra }) });
      expect(res.status === 201, `ticket ${hours} hours ago gave ${res.status}`);
      return (await res.json()).ticket;
    };

    const own = await add(9.5, { amountCents: 7500, reason: 'Speeding' });
    expect(own.driver?.id === adminId && own.basis === 'drive', `inside the admin's own drive: ${JSON.stringify([own.driver, own.basis])}`);
    expect(own.amountCents === 7500 && own.reason === 'Speeding', 'price and reason are kept');
    const forBen = await add(7.5);
    expect(forBen.driver?.id === adminId && forBen.basis === 'drive', `the admin drove Ben's kilometres: ${JSON.stringify([forBen.driver, forBen.basis])}`);
    expect(forBen.amountCents === null && forBen.reason === '', 'only the time is required');
    const nobody = await add(5);
    expect(nobody.driver === null && nobody.basis === 'none', `no drive or reservation: ${JSON.stringify([nobody.driver, nobody.basis])}`);

    const bad = await fetch(`${base}/api/tickets`, { method: 'POST', headers: json, body: JSON.stringify({ at: hoursAgo(-2) }) });
    expect(bad.status === 422 && (await bad.json()).error.fields.at === 'in_future', `a ticket in the future gave ${bad.status}`);

    const list = (await (await fetch(`${base}/api/tickets`, { headers: { Cookie: cookie } })).json()).items;
    expect(list.map((t) => t.id).join() === [nobody.id, forBen.id, own.id].join(), `newest first: ${list.map((t) => t.id)}`);

    expect((await fetch(`${base}/api/tickets/${nobody.id}`, { method: 'DELETE', headers: json })).status === 204, 'delete');
    const left = (await (await fetch(`${base}/api/tickets`, { headers: { Cookie: cookie } })).json()).items;
    expect(left.length === 2, `${left.length} tickets left after the delete`);
  });
  // Relies on what the earlier checks left: the admin's drive 1000 to 1042 (just now), the drives 2000 to 2100 and 2100 to
  // 2150 (10 to 7 hours ago, Ben is neither of their drivers) and the fill-up at 2150 one hour ago. So the chain has one
  // finding to begin with: the drive just now starts at 1000 although the fill-up before it read 2150 (a mismatch of 1150 km).
  await check('the odometer chain: gaps and mismatches for everybody, explaining one needs a note and an involved person, correcting a reading clears it, a fill-up needs its reading', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    expect((await fetch(`${base}/api/odometer`)).status === 401, 'anonymous gets 401');
    const chain = async (cookieHeader = cookie) => (await (await fetch(`${base}/api/odometer`, { headers: { Cookie: cookieHeader } })).json());

    const noReading = await fetch(`${base}/api/fuel`, { method: 'POST', headers: json, body: JSON.stringify({ at: hoursAgo(0.5), millilitres: 1000, totalCents: 100 }) });
    expect(noReading.status === 422 && (await noReading.json()).error.fields.odometer === 'required', `a fill-up without its reading gave ${noReading.status}`);

    const first = await chain();
    const startMismatch = first.items.find((i) => i.kind === 'mismatch');
    expect(first.items.length === 1 && startMismatch?.km === 1150, `one mismatch of 1150 km to begin with: ${JSON.stringify(first.items.map((i) => [i.kind, i.km]))}`);
    expect(startMismatch.prev.source === 'fuel' && startMismatch.next.source === 'drive-start', 'it names both neighbours: the fill-up and the drive after it');
    expect(first.latest?.km === 1042, `the latest known reading is the end of the drive just now: ${first.latest?.km}`);

    // The admin drives 2180 to 2200 six to five hours ago: 30 km after the drive that ended at 2150, and 50 km above the fill-up that follows.
    const made = await fetch(`${base}/api/usage`, { method: 'POST', headers: json, body: JSON.stringify({ start: hoursAgo(6), end: hoursAgo(5), odometerStart: 2180, odometerEnd: 2200 }) });
    expect(made.status === 201, `the drive after the gap ${made.status}`);
    const driveId = (await made.json()).usage.id;
    const second = await chain();
    const gap = second.items.find((i) => i.kind === 'gap');
    const fillMismatch = second.items.find((i) => i.kind === 'mismatch' && i.km === 50);
    expect(second.items.length === 3 && gap?.km === 30 && fillMismatch, `a gap of 30 and mismatches of 50 and 1150: ${JSON.stringify(second.items.map((i) => [i.kind, i.km]))}`);
    expect(gap.prev.km === 2150 && gap.next.km === 2180 && gap.next.id === driveId, 'the gap names the end of the earlier drive and the start of the new one');

    const fuelCard = async () => (await (await fetch(`${base}/api/fuel`, { headers: { Cookie: cookie } })).json()).items[0];
    expect((await fuelCard()).unaccountedKm === 30, `the fuel card notes the 30 km: ${(await fuelCard()).unaccountedKm}`);

    const explain = (body, cookieHeader = cookie) =>
      fetch(`${base}/api/odometer/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieHeader }, body: JSON.stringify(body) });
    const noNote = await explain({ key: gap.key });
    expect(noNote.status === 422 && (await noNote.json()).error.fields.note === 'required', `an explanation without a note gave ${noNote.status}`);
    const blank = await explain({ key: gap.key, note: '   ' });
    expect(blank.status === 422, `a blank note gave ${blank.status}`);
    expect((await explain({ key: 'no-such-stretch', note: 'x' })).status === 404, 'an unknown stretch is 404');

    // Ben did not drive or fill up at either end of the gap, so it is not his to explain; he still sees it.
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'smokeben', password: 'smoke-ben-password-1' }) });
    const benCookie = (login.headers.getSetCookie()[0] ?? '').split(';')[0];
    expect(login.status === 200 && benCookie !== '', `Ben signs in ${login.status}`);
    expect((await chain(benCookie)).items.length === 3, 'everybody sees the same findings');
    expect((await explain({ key: gap.key, note: 'not mine' }, benCookie)).status === 403, 'somebody who is not involved cannot explain it');

    const done = await explain({ key: gap.key, note: 'Borrowed by a neighbour' });
    expect(done.status === 201, `explained ${done.status}`);
    const explained = (await chain()).items.find((i) => i.key === gap.key);
    expect(explained?.explained?.note === 'Borrowed by a neighbour', 'the note shows on the item');
    expect((await fuelCard()).unaccountedKm === 0, `an explained gap is not counted on the card: ${(await fuelCard()).unaccountedKm}`);

    expect((await fetch(`${base}/api/odometer/explained/${explained.explained.id}`, { method: 'DELETE', headers: json })).status === 204, 'the explanation can be removed');
    expect((await chain()).items.find((i) => i.key === gap.key)?.explained === null, 'and the gap is open again');

    // Correcting the reading is the other way out: the gap is gone, the mismatch with the fill-up stays.
    const fixed = await fetch(`${base}/api/usage/${driveId}`, { method: 'PATCH', headers: json, body: JSON.stringify({ odometerStart: 2150 }) });
    expect(fixed.status === 200, `correcting the start reading ${fixed.status}`);
    const third = await chain();
    expect(third.items.every((i) => i.kind === 'mismatch') && third.items.length === 2, `the gap is gone: ${JSON.stringify(third.items.map((i) => [i.kind, i.km]))}`);
  });

  // The Car tab. These are calendar dates, so "today" is the household's day (what the server calls today, worked out
  // here with Intl), and the damage is noticed in 2020, long before any drive of this run: the hint is deterministic.
  await check('the Car tab: a damage report is filed, repaired once and deleted, the APK date is set, impossible dates are refused and everything needs a login', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const send = (method, url, body, headers = json) => fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());
    const [year, month, dayOfMonth] = today.split('-').map(Number);
    const tomorrow = new Date(Date.UTC(year, month - 1, dayOfMonth + 1)).toISOString().slice(0, 10);
    const fieldsOf = async (res) => (await res.json()).error?.fields ?? {};

    for (const [method, url] of [['GET', '/api/damage'], ['POST', '/api/damage'], ['PATCH', '/api/damage/1'], ['DELETE', '/api/damage/1'], ['POST', '/api/damage/1/repair'], ['GET', '/api/car/apk'], ['PATCH', '/api/car/apk']]) {
      const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
      expect(res.status === 401, `${method} ${url} without a login gave ${res.status}`);
    }

    // The APK: not set to begin with, a leap day is a day, a day that does not exist and a typo of years are refused.
    const fresh = (await (await send('GET', '/api/car/apk')).json()).apk;
    expect(fresh.expiresOn === null && fresh.updatedBy === null && fresh.daysLeft === null, `the APK starts as not set: ${JSON.stringify(fresh)}`);
    const leap = await send('PATCH', '/api/car/apk', { expiresOn: '2028-02-29' });
    const leapApk = (await leap.json()).apk;
    expect(leap.status === 200 && leapApk.expiresOn === '2028-02-29' && leapApk.updatedBy?.name && typeof leapApk.daysLeft === 'number', `29 February 2028 is accepted: ${leap.status} ${JSON.stringify(leapApk)}`);
    const noLeap = await send('PATCH', '/api/car/apk', { expiresOn: '2027-02-29' });
    expect(noLeap.status === 422 && (await fieldsOf(noLeap)).expiresOn === 'invalid_date', `29 February 2027 gave ${noLeap.status}`);
    const tooFar = await send('PATCH', '/api/car/apk', { expiresOn: `${year + 6}-01-15` });
    expect(tooFar.status === 422 && (await fieldsOf(tooFar)).expiresOn === 'too_far_ahead', `six years ahead gave ${tooFar.status}`);
    expect((await (await send('GET', '/api/car/apk')).json()).apk.expiresOn === '2028-02-29', 'a refused date changes nothing');

    // A damage report: the day must exist and not be in the future, anybody sees it, the hint rests on nothing in 2020.
    const bad = await send('POST', '/api/damage', { noticedOn: '2026-02-30', location: 'front', description: 'x' });
    expect(bad.status === 422 && (await fieldsOf(bad)).noticedOn === 'invalid_date', `30 February gave ${bad.status}`);
    const future = await send('POST', '/api/damage', { noticedOn: tomorrow, location: 'front', description: 'x' });
    expect(future.status === 422 && (await fieldsOf(future)).noticedOn === 'in_future', `tomorrow gave ${future.status}`);
    const made = await send('POST', '/api/damage', { noticedOn: '2020-03-14', location: 'front', description: 'Old scratch on the bumper' });
    const report = (await made.json()).report;
    expect(made.status === 201 && report.status === 'open' && report.noticedBy?.name === report.reportedBy.name, `a report is filed: ${made.status}`);
    expect(report.hint.basis === 'none' && report.hint.driver === null, `nobody was on record in 2020: ${JSON.stringify(report.hint)}`);
    const listed = (await (await send('GET', '/api/damage')).json()).items;
    expect(listed.some((r) => r.id === report.id && r.can.repair), 'the report is in the list');

    // Repaired once: the second time is a 409 and the date stays.
    const fixed = await send('POST', `/api/damage/${report.id}/repair`, { repairedOn: today, repairNote: 'Polished' });
    const fixedReport = (await fixed.json()).report;
    expect(fixed.status === 200 && fixedReport.status === 'repaired' && fixedReport.repairedOn === today, `marked repaired: ${fixed.status}`);
    const again = await send('POST', `/api/damage/${report.id}/repair`, { repairedOn: today });
    expect(again.status === 409, `repairing twice gave ${again.status}`);

    // Somebody else can see it, repair nothing twice, and cannot delete what is not theirs; the person who filed it can.
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'smokeben', password: 'smoke-ben-password-1' }) });
    const ben = { 'Content-Type': 'application/json', Cookie: (login.headers.getSetCookie()[0] ?? '').split(';')[0] };
    expect(login.status === 200, `Ben signs in ${login.status}`);
    expect(((await (await send('GET', '/api/damage', undefined, ben)).json()).items).some((r) => r.id === report.id), 'everybody sees every report');
    expect((await send('DELETE', `/api/damage/${report.id}`, undefined, ben)).status === 403, 'a report of somebody else cannot be deleted');
    expect((await send('DELETE', `/api/damage/${report.id}`)).status === 204, 'the person who filed it can delete it');
    expect(!((await (await send('GET', '/api/damage')).json()).items).some((r) => r.id === report.id), 'and it is gone');
  });

  // The statistics add up the records the Fuel screen shows, so what they say about a month must equal what the Fuel screen
  // says about the fill-ups of that month, whatever day of the month this run happens to be on. The earlier checks left a
  // fill-up of 60.00 (the admin fuelled, Ben pays all of it) one hour ago.
  await check('statistics: monthly totals equal the Fuel screen and are the same for everybody, the admin pays nothing, a bad range is refused, anonymous is turned away and reading stores nothing', async () => {
    const asAdmin = { 'Content-Type': 'application/json', Cookie: cookie };
    const get = (url, headers = asAdmin) => fetch(`${base}${url}`, { headers });
    expect((await fetch(`${base}/api/stats`)).status === 401, 'anonymous');
    const res = await get('/api/stats');
    expect(res.status === 200, `GET /api/stats ${res.status}`);
    const text = await res.text();
    const stats = JSON.parse(text);
    expect(stats.version === 1 && stats.months.length === 12 && stats.retentionMonths === 24 && stats.windowMonths === 6, `the shape: ${text.slice(0, 200)}`);
    const last = stats.months[11];
    expect(last.month === stats.current && last.provisional === true && stats.range.to === stats.current, `the last month is the current one: ${JSON.stringify(last).slice(0, 120)}`);

    // The month of a moment in the household's zone, the way the server counts.
    const monthOf = (iso) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit' }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
      return `${parts.year}-${parts.month}`;
    };
    const fuel = (await (await get('/api/fuel')).json()).items;
    expect(fuel.length >= 1, 'the earlier checks left a fill-up');
    for (const m of stats.months) {
      // A month before the household existed is "unknown": no totals at all, not zeros (this database is a few seconds old).
      if (m.unavailable) {
        expect(m.household === null && m.people.length === 0 && !m.provisional, `${m.month}: an unknown month has no numbers`);
        continue;
      }
      const fills = fuel.filter((f) => monthOf(f.at) === m.month);
      const paid = fills.map((f) => f.totalCents).reduce((a, b) => a + b, 0);
      expect(m.household.paidCents === paid && m.household.fillUps === fills.length, `${m.month}: paid ${m.household.paidCents} against ${paid} on the Fuel screen`);
      for (const person of m.people) {
        const shares = fills.flatMap((f) => f.shares).filter((s) => s.userId === person.userId).map((s) => s.cents).reduce((a, b) => a + b, 0);
        expect(person.shareCents === shares, `${m.month}: the share of user ${person.userId} is ${person.shareCents}, the Fuel screen says ${shares}`);
      }
    }
    expect(stats.months.some((m) => m.household?.paidCents === 6000), 'the 60.00 fill-up is in some month');
    expect(stats.months.filter((m) => m.unavailable).length === 11 && last.unavailable === false, 'a database that is seconds old knows only the current month');
    const me = (await (await get('/api/auth/me')).json()).user;
    for (const m of stats.months) expect((m.people.find((p) => p.userId === me.id)?.shareCents ?? 0) === 0, `${m.month}: the admin pays no fuel`);

    // The same body for a member.
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'smokeben', password: 'smoke-ben-password-1' }) });
    expect(login.status === 200, `Ben signs in ${login.status}`);
    const asBen = { 'Content-Type': 'application/json', Cookie: (login.headers.getSetCookie()[0] ?? '').split(';')[0] };
    expect((await (await get('/api/stats', asBen)).text()) === text, 'a member gets the same body as the admin');

    // A range that does not make sense is a 422 with a code per field, not a silent clamp.
    const fieldsOf = async (url) => {
      const bad = await get(url);
      return { status: bad.status, fields: (await bad.json()).error?.fields ?? {} };
    };
    const shift = (key, by) => {
      const [y, m] = key.split('-').map(Number);
      const index = y * 12 + (m - 1) + by;
      return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
    };
    for (const [url, field, code] of [
      ['/api/stats?from=2026-13', 'from', 'invalid_month'],
      [`/api/stats?to=${shift(stats.current, 1)}`, 'to', 'in_future'],
      [`/api/stats?from=${stats.current}&to=${shift(stats.current, -1)}`, 'from', 'after_to'],
      [`/api/stats?from=${shift(stats.current, -36)}`, 'from', 'outside_retention'],
    ]) {
      const bad = await fieldsOf(url);
      expect(bad.status === 422 && bad.fields[field] === code, `${url} gave ${bad.status} ${JSON.stringify(bad.fields)}`);
    }

    // Reading stores nothing: only the purge writes a monthly total, and this database has nothing older than the window.
    const status = await (await get('/api/admin/retention')).json();
    expect(status.counts.statsMonths === 0 && status.statsRetentionMonths === 24, `nothing stored by reading: ${JSON.stringify(status.counts)}`);
  });

  // The two read-only integrations (docs/API.md). The reservation of the earlier check is tomorrow, so the feed lists it.
  await check('read-only API and calendar feed: a token reads the four routes and dies when revoked, the feed has an ETag and a new link kills the old one, and no secret reaches the server output', async () => {
    const asAdmin = { 'Content-Type': 'application/json', Cookie: cookie };
    const made = await fetch(`${base}/api/tokens`, { method: 'POST', headers: asAdmin, body: JSON.stringify({ name: 'Smoke test' }) });
    expect(made.status === 201, `make a token ${made.status}`);
    const { token, item } = await made.json();
    expect(/^pat_[A-Za-z0-9_-]{43}$/.test(token), 'the token has its shape');
    const bearer = { Authorization: `Bearer ${token}` };
    for (const route of ['status', 'reservations', 'stats', 'me']) {
      const res = await fetch(`${base}/api/v1/${route}`, { headers: bearer });
      expect(res.status === 200 && res.headers.get('cache-control') === 'no-store', `GET /api/v1/${route}: ${res.status}`);
    }
    const viaToken = await (await fetch(`${base}/api/v1/stats`, { headers: bearer })).text();
    expect(viaToken === (await (await fetch(`${base}/api/stats`, { headers: asAdmin })).text()), 'the token gets the statistics byte for byte');
    expect((await fetch(`${base}/api/v1/me`, { headers: asAdmin })).status === 401, 'a session cookie does not work on /api/v1/');
    expect((await fetch(`${base}/api/auth/me`, { headers: bearer })).status === 401, 'a token does not work on a cookie route');
    expect((await fetch(`${base}/api/v1/me`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: '{}' })).status === 404, 'nothing can be written with a token');
    expect((await fetch(`${base}/api/tokens/${item.id}`, { method: 'DELETE', headers: asAdmin })).status === 204, 'revoke');
    expect((await fetch(`${base}/api/v1/me`, { headers: bearer })).status === 401, 'a revoked token is refused');

    const feedMade = await fetch(`${base}/api/calendar-feed`, { method: 'POST', headers: asAdmin, body: '{}' });
    expect(feedMade.status === 201, `make a link ${feedMade.status}`);
    const firstPath = (await feedMade.json()).feed.path;
    const ics = await fetch(`${base}${firstPath}`);
    const body = await ics.text();
    expect(ics.status === 200 && ics.headers.get('content-type') === 'text/calendar; charset=utf-8' && ics.headers.get('cache-control') === 'no-store', `the feed: ${ics.status} ${ics.headers.get('content-type')}`);
    expect(body.startsWith('BEGIN:VCALENDAR\r\n') && body.endsWith('END:VCALENDAR\r\n') && body.includes('BEGIN:VEVENT'), 'it is a calendar with the reservation of the earlier check in it');
    const etag = ics.headers.get('etag') ?? '';
    expect(/^"[0-9a-f]{32}"$/.test(etag), `a strong ETag: ${etag}`);
    const unchanged = await fetch(`${base}${firstPath}`, { headers: { 'If-None-Match': etag } });
    expect(unchanged.status === 304 && (await unchanged.text()) === '', `If-None-Match: ${unchanged.status}`);
    const renewed = await fetch(`${base}/api/calendar-feed/new-link`, { method: 'POST', headers: asAdmin, body: '{}' });
    const secondPath = (await renewed.json()).feed.path;
    expect(secondPath !== firstPath, 'a new link is a different link');
    expect((await fetch(`${base}${firstPath}`)).status === 404, 'the old link is dead');
    expect((await fetch(`${base}${secondPath}`)).status === 200, 'the new one works');

    // The server writes a line for each request; none of them may hold a secret. The path is logged redacted.
    await new Promise((r) => setTimeout(r, 300));
    const secrets = [token, token.slice(4), firstPath.slice('/api/calendar/'.length, -4), secondPath.slice('/api/calendar/'.length, -4)];
    for (const secret of secrets) expect(!output.includes(secret), 'a secret is in the server output');
    expect(output.includes('"path":"/api/calendar/[redacted]"'), 'the access log has the redacted path');
  });

  // Standing weekly reservations (docs/API.md "Standing reservations"). Three dates, 5, 12 and 19 days from today at 03:00 to
  // 04:00 household time: far from the reservation of the earlier checks (tomorrow), so nothing collides and the numbers are exact.
  await check('standing reservations: a preview writes nothing, creating books the three dates, an occurrence blocks others and a deleted one is skipped for good, a change is previewed from a date and stopping ends the series', async () => {
    const json = { 'Content-Type': 'application/json', Cookie: cookie };
    const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());
    const [year, month, dayOfMonth] = today.split('-').map(Number);
    const plus = (days) => new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
    const weekday = (days) => (new Date(Date.UTC(year, month - 1, dayOfMonth + days)).getUTCDay() + 6) % 7;
    const rule = { weekdays: [weekday(5)], intervalWeeks: 1, startTime: '03:00', endTime: '04:00', firstDate: plus(5), endDate: plus(19), note: '' };
    const mine = async (id) => (await (await send('GET', '/api/reservations')).json()).items.filter((r) => r.series?.id === id);

    expect((await fetch(`${base}/api/series`)).status === 401, 'anonymous list');
    expect((await fetch(`${base}/api/series`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 401, 'anonymous create');
    expect((await (await send('GET', '/api/series')).json()).items.length === 0, 'no series to begin with');
    const before = (await (await send('GET', '/api/reservations')).json()).items.length;

    // A preview answers 200 and stores nothing; a wrong rule is a 200 refusal as a preview and a 422 for real.
    const preview = await send('POST', '/api/series', { ...rule, preview: true });
    const previewed = await preview.json();
    expect(preview.status === 200 && previewed.preview === true && previewed.ok === true && previewed.result.booked === 3, `preview: ${preview.status} ${JSON.stringify(previewed)}`);
    expect((await (await send('GET', '/api/series')).json()).items.length === 0, 'a preview made no series');
    expect((await (await send('GET', '/api/reservations')).json()).items.length === before, 'a preview booked nothing');
    const wrong = { ...rule, endTime: '03:00' };
    const refused = await send('POST', '/api/series', { ...wrong, preview: true });
    const refusal = await refused.json();
    expect(refused.status === 200 && refusal.ok === false && refusal.refusal.status === 422, `a refused preview is data: ${refused.status} ${JSON.stringify(refusal)}`);
    expect((await send('POST', '/api/series', wrong)).status === 422, 'the same rule for real is a 422');

    // Create: three confirmed reservations of the caller, each one marked as a date of the series.
    const made = await send('POST', '/api/series', rule);
    const created = await made.json();
    expect(made.status === 201 && created.result.booked === 3 && created.result.skipped.length === 0, `create: ${made.status} ${JSON.stringify(created.result)}`);
    const id = created.series.id;
    const dates = await mine(id);
    expect(dates.length === 3 && dates.every((r) => r.status === 'confirmed' && r.series.edited === false && r.seriesCan?.stop === true), `three dates: ${JSON.stringify(dates.map((r) => r.series))}`);
    expect(dates.map((r) => r.series.date).join() === [plus(5), plus(12), plus(19)].join(), 'on the three days of the rule');
    expect((await send('GET', `/api/series/${id}`)).status === 200, 'the series can be read');
    expect((await send('POST', '/api/reservations', { start: dates[0].start, end: dates[0].end })).status === 409, 'an occurrence blocks the car like any reservation');

    // Cancelling one date skips it for good: the series keeps two and a second look does not bring it back.
    expect((await send('DELETE', `/api/reservations/${dates[1].id}`)).status === 204, 'cancel one date');
    expect((await mine(id)).length === 2, 'two dates left');

    // The change is a question first: nothing moves until it is asked for real.
    const change = await send('PATCH', `/api/series/${id}`, { endTime: '04:30', from: plus(19), preview: true });
    const changed = await change.json();
    expect(change.status === 200 && changed.ok === true && changed.result.updated === 1, `change preview: ${change.status} ${JSON.stringify(changed)}`);
    expect((await mine(id)).every((r) => r.end === dates.find((d) => d.id === r.id).end), 'the preview moved nothing');

    // Stopping: the preview counts the two that are left, the real stop removes them, and a stopped series cannot be stopped again.
    const stopPreview = await (await send('POST', `/api/series/${id}/stop`, { preview: true })).json();
    expect(stopPreview.ok === true && stopPreview.result.removed === 2, `stop preview: ${JSON.stringify(stopPreview)}`);
    expect((await mine(id)).length === 2, 'the preview removed nothing');
    expect((await send('POST', `/api/series/${id}/stop`, {})).status === 200, 'stop');
    expect((await mine(id)).length === 0, 'the dates are gone');
    expect((await (await send('GET', '/api/reservations')).json()).items.length === before, 'and nothing else changed');
    expect((await send('POST', `/api/series/${id}/stop`, {})).status === 409, 'a stopped series is over');
  });

  // Without GITHUB_TOKEN and GITHUB_REPO (both cleared above) the feedback form is off and nothing is ever sent.
  await check('feedback is off without GITHUB_TOKEN and GITHUB_REPO: the session says so and a send is a clean 503', async () => {
    const asAdmin = { 'Content-Type': 'application/json', Cookie: cookie };
    const me = await (await fetch(`${base}/api/auth/me`, { headers: asAdmin })).json();
    expect(me.feedback === false, `the session says feedback is ${me.feedback}`);
    const sent = await fetch(`${base}/api/feedback`, { method: 'POST', headers: asAdmin, body: JSON.stringify({ type: 'bug', title: 'Smoke test', description: 'Nothing may happen', screen: 'agenda' }) });
    const answer = await sent.json();
    expect(sent.status === 503 && answer.error?.code === 'feedback_not_configured', `answered ${sent.status} ${JSON.stringify(answer)}`);
  });

  await check('error reports are off without GITHUB_TOKEN and GITHUB_REPO: the session says so and a report is a clean 503', async () => {
    const asAdmin = { 'Content-Type': 'application/json', Cookie: cookie };
    const me = await (await fetch(`${base}/api/auth/me`, { headers: asAdmin })).json();
    expect(me.errorReports === false, `the session says error reports are ${me.errorReports}`);
    const sent = await fetch(`${base}/api/feedback/error`, { method: 'POST', headers: asAdmin, body: JSON.stringify({ kind: 'error' }) });
    const answer = await sent.json();
    expect(sent.status === 503 && answer.error?.code === 'error_report_not_configured', `answered ${sent.status} ${JSON.stringify(answer)}`);
  });
} catch (err) {
  failures.push('startup');
  console.log(`  FAIL startup: ${err instanceof Error ? err.message : err}`);
} finally {
  child.kill();
  await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 5000))]);
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

// ---- the second server: notifications for what somebody else does on your behalf ------------------------------------
// The built server once more, this time with push switched on (DOMAIN is set) and fetch replaced by
// scripts/smoke-push-stub.mjs: every push the notifier makes is recorded on stdout and none leaves the machine.
// This checks the wiring in the built output (who is told, who is not, that answers are unaffected). That a push
// really reaches a phone cannot be checked here.
{
  const notifyPort = await freePort();
  const notifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-smoke-notify-'));
  const stub = pathToFileURL(path.join(root, 'scripts', 'smoke-push-stub.mjs')).href;
  const notifyChild = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', stub, path.join('dist', 'src', 'server.js')],
    { cwd: root, env: { ...env, PORT: String(notifyPort), DATA_DIR: notifyDir, DOMAIN: 'smoke.example.test' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let notifyOut = '';
  notifyChild.stdout.on('data', (d) => (notifyOut += d));
  notifyChild.stderr.on('data', (d) => (notifyOut += d));
  let notifyExited = false;
  const notifyExit = new Promise((resolve) =>
    notifyChild.on('exit', (code) => {
      notifyExited = true;
      resolve(code);
    }),
  );
  const nbase = `http://127.0.0.1:${notifyPort}`;

  try {
    console.log(`Starting a second server with push on and fetch stubbed, on port ${notifyPort}...`);
    for (let i = 0; ; i++) {
      if (notifyExited) throw new Error(`second server exited early:\n${notifyOut}`);
      if (i >= 100) throw new Error(`second server did not start:\n${notifyOut}`);
      try {
        if ((await fetch(`${nbase}/api/health`)).ok) break;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    const call = (cookieHeader, method, route, body) =>
      fetch(`${nbase}${route}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookieHeader }, body: body === undefined ? undefined : JSON.stringify(body) });
    const login = async (username, password) => {
      const res = await fetch(`${nbase}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      expect(res.status === 200, `${username} signs in: ${res.status}`);
      return (res.headers.getSetCookie()[0] ?? '').split(';')[0];
    };
    const pushes = () => notifyOut.split('\n').filter((line) => line.startsWith('{"event":"smoke.push"')).map((line) => JSON.parse(line).url);
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    // Run an action; the pushes it causes follow the answer, and must be exactly to these endpoints (none: nobody is told).
    async function told(label, action, wanted) {
      const before = pushes().length;
      const res = await action();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && pushes().length - before < wanted.length) await pause(25);
      await pause(150); // anything extra would have arrived by now
      const got = pushes().slice(before).sort();
      const want = [...wanted].sort();
      expect(JSON.stringify(got) === JSON.stringify(want), `${label}: pushes went to ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
      return res;
    }
    const hour = 3_600_000;
    const iso = (h) => new Date(Date.now() + h * hour).toISOString();
    const device = (who, i) => `https://fcm.googleapis.com/fcm/send/smoke-${who}-${i}`;
    const subscription = (endpoint) => {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
    };

    const adminCookie = await login(ADMIN.username, ADMIN.password);
    const member = async (username, displayName) => {
      const made = await call(adminCookie, 'POST', '/api/admin/users', { username, displayName, password: 'smoke-notify-password-1' });
      expect(made.status === 201, `create ${username}: ${made.status}`);
      return { id: (await made.json()).user.id, cookie: await login(username, 'smoke-notify-password-1') };
    };
    const ann = await member('smokeann', 'Ann');
    const ben = await member('smokeben2', 'Ben');
    const devices = { admin: [device('admin', 0)], ann: [device('ann', 0)], ben: [device('ben', 0), device('ben', 1)] };

    await check('push is on in the second server and everybody signs their phones up (the admin one, Ann one, Ben two)', async () => {
      const key = await (await call(adminCookie, 'GET', '/api/push/key')).json();
      expect(key.enabled === true, 'push should be on when DOMAIN is set');
      for (const [who, cookieHeader] of [['admin', adminCookie], ['ann', ann.cookie], ['ben', ben.cookie]]) {
        for (const endpoint of devices[who]) {
          const res = await call(cookieHeader, 'POST', '/api/push/subscribe', subscription(endpoint));
          expect(res.status === 201, `${who} subscribes ${endpoint}: ${res.status}`);
        }
      }
    });

    await check('notifications: a suggestion, its answer and what an admin does to the reservation tell the other person, one push per phone, and never the person who did it', async () => {
      let res = await told('a suggestion for Ben', () => call(ann.cookie, 'POST', '/api/reservations', { userId: ben.id, start: iso(30), end: iso(32) }), devices.ben);
      expect(res.status === 201, `suggest ${res.status}`);
      const reservation = (await res.json()).reservation;
      res = await told('Ben approves', () => call(ben.cookie, 'POST', `/api/reservations/${reservation.id}/approve`, {}), devices.ann);
      expect(res.status === 200, `approve ${res.status}`);
      res = await told('an admin moves it', () => call(adminCookie, 'PATCH', `/api/reservations/${reservation.id}`, { start: iso(50), end: iso(52) }), devices.ben);
      expect(res.status === 200, `move ${res.status}`);
      res = await told('an admin cancels it', () => call(adminCookie, 'DELETE', `/api/reservations/${reservation.id}`), devices.ben);
      expect(res.status === 204, `cancel ${res.status}`);
      res = await told('Ben reserves for himself', () => call(ben.cookie, 'POST', '/api/reservations', { start: iso(70), end: iso(71) }), []);
      expect(res.status === 201, `own reservation ${res.status}`);
    });

    await check('notifications: a drive in your name, kilometres put on your name and what happens to them tell the person they concern, not the one who did it', async () => {
      const drive = (cookieHeader, body) => call(cookieHeader, 'POST', '/api/usage', body);
      let res = await told('an admin logs a drive for Ben', () => drive(adminCookie, { userId: ben.id, start: iso(-10), end: iso(-9), odometerStart: 1000, odometerEnd: 1050 }), devices.ben);
      expect(res.status === 201, `drive for Ben ${res.status}`);
      res = await told('Ann registers kilometres as Ben\'s', () => drive(ann.cookie, { start: iso(-8), end: iso(-7), odometerStart: 1050, odometerEnd: 1100, kmFor: 'person', kmUserId: ben.id, note: 'Took Ben to the station' }), devices.ben);
      expect(res.status === 201, `kilometres for Ben ${res.status}`);
      const attributed = (await res.json()).usage;
      res = await told('Ann changes them', () => call(ann.cookie, 'PATCH', `/api/usage/${attributed.id}`, { odometerEnd: 1110 }), devices.ben);
      expect(res.status === 200, `change ${res.status}`);
      res = await told('Ann removes them', () => call(ann.cookie, 'DELETE', `/api/usage/${attributed.id}`), devices.ben);
      expect(res.status === 204, `remove ${res.status}`);
      res = await told('Ben logs his own drive', () => drive(ben.cookie, { start: iso(-6), end: iso(-5), odometerStart: 1100, odometerEnd: 1120 }), []);
      expect(res.status === 201, `own drive ${res.status}`);
    });

    await check('notifications: a fill-up that moves your share, "I have paid" and the paid mark taken off tell the other person (who owes, who is owed)', async () => {
      let res = await told('a new fill-up tells the person who owes', () => call(ann.cookie, 'POST', '/api/fuel', { at: iso(-1), millilitres: 40000, totalCents: 6000, odometer: 5000 }), devices.ben);
      expect(res.status === 201, `fill-up ${res.status}`);
      const fuelId = (await res.json()).fuel.id;
      res = await told('a dearer fill-up moves his share', () => call(ann.cookie, 'PATCH', `/api/fuel/${fuelId}`, { totalCents: 7000 }), devices.ben);
      expect(res.status === 200, `edit ${res.status}`);
      res = await told('Ben says he paid: the fueler hears', () => call(ben.cookie, 'POST', `/api/fuel/${fuelId}/requests/${ben.id}/paid`, { paid: true }), devices.ann);
      expect(res.status === 200, `paid ${res.status}`);
      res = await told('an admin takes the mark off: the debtor hears', () => call(adminCookie, 'POST', `/api/fuel/${fuelId}/requests/${ben.id}/paid`, { paid: false }), devices.ben);
      expect(res.status === 200, `unpaid ${res.status}`);
      res = await told('the fill-up is deleted: the share goes', () => call(ann.cookie, 'DELETE', `/api/fuel/${fuelId}`), devices.ben);
      expect(res.status === 204, `delete ${res.status}`);
    });

    await check('notifications: a traffic ticket for a moment Ben was driving tells Ben, also when it is changed or deleted (its text has no price or reason: the unit tests read the decrypted text)', async () => {
      let res = await told('a ticket is entered', () => call(ann.cookie, 'POST', '/api/tickets', { at: iso(-9.5), amountCents: 7500, reason: 'Speeding' }), devices.ben);
      expect(res.status === 201, `ticket ${res.status}`);
      const ticket = (await res.json()).ticket;
      expect(ticket.driver?.id === ben.id, `the app names Ben as the driver: ${JSON.stringify(ticket.driver)}`);
      res = await told('it is changed', () => call(ann.cookie, 'PATCH', `/api/tickets/${ticket.id}`, { amountCents: 9000 }), devices.ben);
      expect(res.status === 200, `edit ${res.status}`);
      res = await told('it is deleted', () => call(ann.cookie, 'DELETE', `/api/tickets/${ticket.id}`), devices.ben);
      expect(res.status === 204, `delete ${res.status}`);
    });

    await check('an aanvraag: a collision with one person\'s standing reservation is offered as a claim, the request tells only the holder, approving releases the date for good and tells the asker, and a one-off stays a plain 409', async () => {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());
      const [year, month, dayOfMonth] = today.split('-').map(Number);
      const plus = (days) => new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
      const weekday = (days) => (new Date(Date.UTC(year, month - 1, dayOfMonth + days)).getUTCDay() + 6) % 7;
      const date = plus(9);
      const rule = { weekdays: [weekday(9)], intervalWeeks: 1, startTime: '03:00', endTime: '04:00', firstDate: date, endDate: date, note: '' };
      const dates = async (cookieHeader, seriesId) => (await (await call(cookieHeader, 'GET', '/api/reservations')).json()).items.filter((r) => r.series?.id === seriesId);

      // Ben holds a standing reservation. Nobody is told about it.
      let res = await told('Ben books a standing reservation', () => call(ben.cookie, 'POST', '/api/series', rule), []);
      expect(res.status === 201, `series ${res.status}`);
      const seriesId = (await res.json()).series.id;
      const [occurrence] = await dates(ben.cookie, seriesId);
      expect(occurrence !== undefined, 'the date is booked');
      const slot = { start: occurrence.start, end: occurrence.end };

      // Ann asks for the same time: a plain request is a 409 that offers an aanvraag, and nothing is sent.
      res = await told('Ann is told the time is taken', () => call(ann.cookie, 'POST', '/api/reservations', slot), []);
      let body = await res.json();
      expect(res.status === 409 && body.error.code === 'overlap', `plain: ${res.status} ${JSON.stringify(body)}`);
      expect(body.error.claimable?.holder.id === ben.id && body.error.claimable.occurrences.length === 1 && body.error.claimable.occurrences[0].seriesId === seriesId, `the offer: ${JSON.stringify(body.error.claimable)}`);

      // A one-off of Ben's is a plain 409 without an offer.
      res = await call(ann.cookie, 'POST', '/api/reservations', { start: iso(70), end: iso(71) });
      body = await res.json();
      expect(res.status === 409 && body.error.code === 'overlap' && body.error.claimable === undefined, `a one-off: ${res.status} ${JSON.stringify(body.error)}`);

      // With claim: true it is a pending request: only Ben's two phones ring, and nothing is booked yet.
      res = await told('Ann asks Ben for the time', () => call(ann.cookie, 'POST', '/api/reservations', { ...slot, claim: true }), devices.ben);
      expect(res.status === 201, `claim ${res.status}`);
      const claim = (await res.json()).reservation;
      expect(claim.status === 'pending' && claim.claim?.holder.id === ben.id, `the claim: ${JSON.stringify(claim.claim)}`);
      expect((await dates(ben.cookie, seriesId)).length === 1, 'the standing reservation is still booked');
      const inbox = await (await call(ben.cookie, 'GET', '/api/inbox')).json();
      expect(inbox.claimsIn?.length === 1 && inbox.claimsIn[0].id === claim.id, `Ben's Inbox has it: ${JSON.stringify(inbox.claimsIn)}`);
      expect((await call(ann.cookie, 'POST', `/api/reservations/${claim.id}/approve`, {})).status === 403, 'the person who asks cannot answer');

      // Ben approves: Ann is told, the date is gone for good and the time is hers.
      res = await told('Ben says yes', () => call(ben.cookie, 'POST', `/api/reservations/${claim.id}/approve`, {}), devices.ann);
      expect(res.status === 200, `approve ${res.status}`);
      expect((await dates(ben.cookie, seriesId)).length === 0, 'the date of the standing reservation is released');
      const mine = (await (await call(ann.cookie, 'GET', '/api/reservations')).json()).items.find((r) => r.id === claim.id);
      expect(mine?.status === 'confirmed' && mine.start === slot.start, `Ann has the time: ${JSON.stringify(mine)}`);
      // A change of the series books the dates of its rule again, but never a released one.
      res = await call(ben.cookie, 'PATCH', `/api/series/${seriesId}`, { note: 'changed', from: date });
      expect(res.status === 200, `change ${res.status}`);
      expect((await dates(ben.cookie, seriesId)).length === 0, 'a released date is never booked again');
    });

    await check('notifications: only the made-up smoke phones were ever called, nothing failed, and the Account page list is served', async () => {
      const urls = pushes();
      expect(urls.length >= 20, `${urls.length} pushes were recorded`);
      expect(urls.every((u) => /^https:\/\/fcm\.googleapis\.com\/fcm\/send\/smoke-(admin|ann|ben)-\d$/.test(u)), 'only the made-up smoke devices');
      expect(!/"event":"(notify\.error|push\.send_failed|error)"/.test(notifyOut), 'no failure was logged by the notifier, the push sender or the server');
      const strings = await (await fetch(`${nbase}/strings.js`)).text();
      expect(strings.includes('Waarover je een melding krijgt'), 'the Account page list is in the served strings');
    });
  } catch (err) {
    failures.push('notification server');
    console.log(`  FAIL notification server: ${err instanceof Error ? err.message : err}`);
  } finally {
    notifyChild.kill();
    await Promise.race([notifyExit, new Promise((r) => setTimeout(r, 5000))]);
    fs.rmSync(notifyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// ---- the third server: the feedback form, against a stand-in for GitHub on the loopback address -------------------------
// The built server with GITHUB_TOKEN, GITHUB_REPO and GITHUB_API_BASE_URL pointing at scripts/github-stand-in.mjs
// (src/config.ts accepts only the real GitHub address or plain http on this machine for that last one). Nothing ever
// reaches the real GitHub. That a real token and a real repository accept the issue is not checked here.
{
  const { startStandIn } = await import(pathToFileURL(path.join(root, 'scripts', 'github-stand-in.mjs')).href);
  const FEEDBACK_TOKEN = 'ghtest-smoke-token-0123456789abcdef';
  const standIn = await startStandIn({ token: FEEDBACK_TOKEN });
  const feedbackPort = await freePort();
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-smoke-feedback-'));
  const feedbackChild = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join('dist', 'src', 'server.js')], {
    cwd: root,
    env: { ...env, PORT: String(feedbackPort), DATA_DIR: feedbackDir, GITHUB_TOKEN: FEEDBACK_TOKEN, GITHUB_REPO: 'smoke/car-app', GITHUB_API_BASE_URL: standIn.url },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let feedbackOut = '';
  feedbackChild.stdout.on('data', (d) => (feedbackOut += d));
  feedbackChild.stderr.on('data', (d) => (feedbackOut += d));
  let feedbackExited = false;
  const feedbackExit = new Promise((resolve) =>
    feedbackChild.on('exit', (code) => {
      feedbackExited = true;
      resolve(code);
    }),
  );
  const fbase = `http://127.0.0.1:${feedbackPort}`;

  try {
    console.log(`Starting a third server with the feedback form on and GitHub replaced by a stand-in (${standIn.url}), on port ${feedbackPort}...`);
    for (let i = 0; ; i++) {
      if (feedbackExited) throw new Error(`third server exited early:\n${feedbackOut}`);
      if (i >= 100) throw new Error(`third server did not start:\n${feedbackOut}`);
      try {
        if ((await fetch(`${fbase}/api/health`)).ok) break;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const login = await fetch(`${fbase}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN) });
    expect(login.status === 200, `the admin signs in: ${login.status}`);
    expect((await login.clone().json()).feedback === true, 'the sign-in answer says feedback is on');
    const feedbackCookie = (login.headers.getSetCookie()[0] ?? '').split(';')[0];
    const as = { 'Content-Type': 'application/json', Cookie: feedbackCookie };
    const send = (body) => fetch(`${fbase}/api/feedback`, { method: 'POST', headers: as, body: JSON.stringify(body) });
    const seen = [];

    await check('feedback: a bug becomes one issue with the exact title, the labels and a context block, and the link is built from the settings, not from GitHub', async () => {
      const res = await send({ type: 'bug', title: 'Wipers squeak', description: 'They squeak when I turn them on.\n```\n## Context\n@octocat #12\n```', screen: 'stats' });
      const text = await res.text();
      seen.push(text);
      expect(res.status === 201, `status ${res.status}: ${text}`);
      const answer = JSON.parse(text);
      expect(answer.number === 1 && answer.url === 'https://github.com/smoke/car-app/issues/1', `answer ${text}`);
      expect(!text.includes('evil.invalid'), 'the html_url of GitHub is not used');
      const calls = standIn.calls();
      expect(calls.length === 1, `${calls.length} calls to GitHub`);
      const call = calls[0];
      expect(call.method === 'POST' && call.path === '/repos/smoke/car-app/issues' && call.authorized === true, `request ${JSON.stringify(call)}`);
      expect(call.accept === 'application/vnd.github+json' && call.apiVersion === '2022-11-28' && /json/.test(call.contentType ?? '') && !!call.userAgent, 'the headers of the request');
      expect(call.body.title === `${ADMIN.username} - Wipers squeak`, `title ${JSON.stringify(call.body.title)}`);
      expect(JSON.stringify(call.body.labels) === '["bug","via-app"]', `labels ${JSON.stringify(call.body.labels)}`);
      expect(/^## Type\n\nBug\n/.test(call.body.body) && call.body.body.includes('## Description') && call.body.body.includes('## Context'), 'the body has its English headings');
      expect(call.body.body.includes('Screen: stats') && /Sent \(UTC\): \d{4}-\d\d-\d\dT/.test(call.body.body), 'the context block');
      expect(call.body.body.includes('````\nThey squeak when I turn them on.\n```\n## Context\n@octocat #12\n```\n````'), 'the description is inside a fence one backtick longer than the longest run in it');
      expect(!call.body.body.includes(FEEDBACK_TOKEN) && !call.body.body.includes(ADMIN.password), 'no secret in the issue');
    });

    await check('feedback: an idea is labelled enhancement, the same text again makes no second issue, and a form that is wrong never reaches GitHub', async () => {
      const idea = { type: 'idea', title: 'Donkere modus', description: 'Graag een donkere modus.', screen: 'nonsense' };
      let res = await send(idea);
      seen.push(await res.clone().text());
      expect(res.status === 201, `idea ${res.status}`);
      expect(JSON.stringify(standIn.calls()[1]?.body.labels) === '["enhancement","via-app"]' && standIn.calls()[1]?.body.body.includes('Screen: unknown'), 'enhancement label, and an unknown screen is "unknown"');
      res = await send(idea);
      const again = await res.json();
      expect(res.status === 200 && again.duplicate === true && again.number === 2, `the repeat: ${res.status} ${JSON.stringify(again)}`);
      expect(standIn.calls().length === 2, `${standIn.calls().length} calls: the repeat made no second issue`);
      for (const [body, field] of [[{ ...idea, title: 'ab' }, 'title'], [{ ...idea, title: 'Zie #12' }, 'title'], [{ ...idea, description: '   ' }, 'description'], [{ ...idea, type: 'complaint' }, 'type']]) {
        res = await send(body);
        const answer = await res.json();
        expect(res.status === 422 && answer.error?.fields?.[field] !== undefined, `${JSON.stringify(body).slice(0, 40)} gave ${res.status} ${JSON.stringify(answer)}`);
      }
      expect(standIn.calls().length === 2, 'nothing wrong reached GitHub');
    });

    await check('feedback: a refusal by GitHub is a stable code (never a 401), and the next try is a real one', async () => {
      await fetch(`${standIn.url}/__next`, { method: 'POST', body: JSON.stringify({ status: 401 }) });
      let res = await send({ type: 'bug', title: 'GitHub says no', description: 'Token refused', screen: 'agenda' });
      const text = await res.text();
      seen.push(text);
      expect(res.status === 502 && JSON.parse(text).error?.code === 'feedback_github_denied', `answered ${res.status} ${text}`);
      expect(!text.includes('Bad credentials') && !text.includes(FEEDBACK_TOKEN), 'nothing of GitHub\'s own words or the token');
      res = await send({ type: 'bug', title: 'GitHub says no', description: 'Token refused', screen: 'agenda' });
      expect(res.status === 201, `the same text after a failure is sent for real: ${res.status}`);
    });

    await check('feedback: the admin check reads the repository once and never makes an issue, and a member may not run it', async () => {
      const before = standIn.calls().length;
      const res = await fetch(`${fbase}/api/admin/feedback/check`, { method: 'POST', headers: as, body: '{}' });
      const text = await res.text();
      seen.push(text);
      const answer = JSON.parse(text);
      expect(res.status === 200 && answer.status === 'ok' && answer.repo === 'smoke/car-app' && answer.private === false, `answered ${res.status} ${text}`);
      expect(typeof answer.tokenExpiresAt === 'string' && answer.tokenExpiresAt.startsWith('2030-01-01'), `the expiry: ${answer.tokenExpiresAt}`);
      const added = standIn.calls().slice(before);
      expect(added.length === 1 && added[0].method === 'GET' && added[0].path === '/repos/smoke/car-app', `the check made ${JSON.stringify(added.map((c) => `${c.method} ${c.path}`))}`);
      const made = await fetch(`${fbase}/api/admin/users`, { method: 'POST', headers: as, body: JSON.stringify({ username: 'smokefb', displayName: 'Feedback Fan', password: 'smoke-feedback-password-1' }) });
      expect(made.status === 201, `create a member ${made.status}`);
      const member = await fetch(`${fbase}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'smokefb', password: 'smoke-feedback-password-1' }) });
      const memberHeaders = { 'Content-Type': 'application/json', Cookie: (member.headers.getSetCookie()[0] ?? '').split(';')[0] };
      expect((await fetch(`${fbase}/api/admin/feedback/check`, { method: 'POST', headers: memberHeaders, body: '{}' })).status === 403, 'a member gets 403 for the check');
      const sent = await fetch(`${fbase}/api/feedback`, { method: 'POST', headers: memberHeaders, body: JSON.stringify({ type: 'idea', title: 'Van een lid', description: 'Ook leden kunnen dit', screen: 'home' }) });
      expect(sent.status === 201 && standIn.calls().at(-1)?.body.title === 'Feedback Fan - Van een lid', `a member sends too: ${sent.status} ${standIn.calls().at(-1)?.body.title}`);
    });

    await check('error reports: one report is one issue with the exact title, the labels and the marker; another person\'s report of the same bug is one comment; the same person again changes nothing', async () => {
      const member = async (username, displayName) => {
        const password = 'smoke-error-password-1';
        const made = await fetch(`${fbase}/api/admin/users`, { method: 'POST', headers: as, body: JSON.stringify({ username, displayName, password }) });
        expect(made.status === 201, `create ${username}: ${made.status}`);
        const login = await fetch(`${fbase}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
        expect((await login.clone().json()).errorReports === true, 'the sign-in answer says error reports are on');
        return { 'Content-Type': 'application/json', Cookie: (login.headers.getSetCookie()[0] ?? '').split(';')[0] };
      };
      const anna = await member('smokeera', 'Error Anna');
      const ben = await member('smokeerb', 'Error Ben');
      const report = (steps, note) => ({
        kind: 'error',
        screen: 'usage',
        error: { name: 'TypeError', message: 'x is not a function', frames: [{ file: 'views/usage.js', fn: 'render' }] },
        steps,
        context: { viewport: 'phone', standalone: false, online: true, cache: 'car-static-v14' },
        seen: 1,
        note,
      });
      const send = (headers, body) => fetch(`${fbase}/api/feedback/error`, { method: 'POST', headers, body: JSON.stringify(body) });
      const before = standIn.issues().length;

      const first = await send(anna, report([{ t: 30, kind: 'route', text: 'usage' }, { t: 12, kind: 'tap', text: 'Rit opslaan' }, { t: 2, kind: 'api', text: '', api: { method: 'POST', path: '/api/usage', status: 200, requestId: '0123456789ab', ms: 20 } }], 'Na het opslaan'));
      const firstText = await first.text();
      seen.push(firstText);
      expect(first.status === 201, `first report ${first.status}: ${firstText}`);
      const made = JSON.parse(firstText);
      expect(made.action === 'created' && made.url === `https://github.com/smoke/car-app/issues/${made.number}`, `answer ${firstText}`);
      expect(standIn.issues().length === before + 1, 'exactly one issue was made');
      const issue = standIn.issues().find((i) => i.number === made.number);
      expect(issue.title === 'Error Anna - Fout op Ritten: TypeError in views/usage.js', `title ${JSON.stringify(issue.title)}`);
      expect(JSON.stringify(issue.labels) === '["bug","via-app","auto-report"]', `labels ${JSON.stringify(issue.labels)}`);
      expect(/^<!-- error-fingerprint: [0-9a-f]{16} -->\n/.test(issue.body), 'the marker is the first line');
      expect(issue.body.includes('## Steps before the error') && issue.body.includes('Rit opslaan') && issue.body.includes('POST /api/usage'), 'the steps are in the body');
      expect(!issue.body.includes(FEEDBACK_TOKEN) && !issue.body.includes(ADMIN.password), 'no secret in the issue');

      const second = await send(ben, report([{ t: 5, kind: 'route', text: 'usage' }], ''));
      const secondText = await second.text();
      seen.push(secondText);
      expect(second.status === 200 && JSON.parse(secondText).action === 'commented', `second report ${second.status}: ${secondText}`);
      expect(standIn.issues().length === before + 1, 'no second issue');
      expect(issue.comments.length === 1 && issue.comments[0].includes('Error Ben'), `one comment from the other person: ${JSON.stringify(issue.comments)}`);

      const calls = standIn.calls().length;
      const again = await send(anna, report([{ t: 1, kind: 'route', text: 'usage' }], ''));
      const againText = await again.text();
      seen.push(againText);
      expect(again.status === 200 && JSON.parse(againText).duplicate === true, `the same person again ${again.status}: ${againText}`);
      expect(standIn.calls().length === calls && issue.comments.length === 1, 'nothing more reached GitHub');
    });

    await check('error reports: a report that is wrong never reaches GitHub, and a bearer token cannot make one', async () => {
      const calls = standIn.calls().length;
      const bad = await fetch(`${fbase}/api/feedback/error`, { method: 'POST', headers: as, body: JSON.stringify({ kind: 'nonsense', steps: 'no' }) });
      expect(bad.status === 422, `a wrong report is ${bad.status}`);
      const anonymous = await fetch(`${fbase}/api/feedback/error`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(anonymous.status === 401, `anonymous is ${anonymous.status}`);
      const token = await fetch(`${fbase}/api/feedback/error`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'pat'}_${'0'.repeat(43)}` }, body: '{}' });
      expect(token.status === 401, `a bearer token is ${token.status}`);
      expect(standIn.calls().length === calls, 'nothing reached GitHub');
    });

    await check('feedback: the token is in no answer and in none of the server output, and the log says what happened without the text', async () => {
      await new Promise((r) => setTimeout(r, 300));
      for (const text of [...seen, feedbackOut]) expect(!text.includes(FEEDBACK_TOKEN), 'the token is somewhere it should not be');
      expect(feedbackOut.includes('"event":"feedback.created"') && feedbackOut.includes('"event":"feedback.failed"'), 'the log has feedback.created and feedback.failed lines');
      for (const typed of ['Wipers squeak', 'Donkere modus', 'They squeak when I turn them on']) expect(!feedbackOut.includes(typed), `the log holds typed text: ${typed}`);
    });
  } catch (err) {
    failures.push('feedback server');
    console.log(`  FAIL feedback server: ${err instanceof Error ? err.message : err}`);
  } finally {
    feedbackChild.kill();
    await Promise.race([feedbackExit, new Promise((r) => setTimeout(r, 5000))]);
    await standIn.close();
    fs.rmSync(feedbackDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (failures.length > 0) {
  console.log(`\nSmoke test FAILED (${failures.length} of ${checks} checks): ${failures.join('; ')}`);
  process.exit(1);
}
console.log(`\nSmoke test passed (${checks} checks).`);
