# Deployment guide

This guide puts the shared car app on one small cloud server (a "droplet" on
DigitalOcean, or the equivalent on Hetzner) with automatic HTTPS, a persistent
SQLite database and nightly backups. Plan on about an hour the first time.

> **Partly verified.** On every pull request, CI builds the image, starts the `app`
> service from `docker-compose.yml` on a throw-away volume, signs in and calls the
> API, and checks that `docker-compose.yml` and the `Caddyfile` are valid (see
> "Continuous integration" in the README). Nobody has run the Caddy service with a
> real domain and certificate, or deployed to a real server, and every price below
> is from memory. Treat the first deployment as a test, follow the smoke checklist
> at the end, and check the provider's pricing page before you pay for anything.

What you get:

```
phone / browser --HTTPS--> Caddy (certificates, ports 80/443)
                              |  internal network only
                              v
                     app (Node 22, port 3000, not published)
                              |
                      volume app_data:  /data/car.db (SQLite, WAL) + /data/backups/
```

## 1. What you need

- A DigitalOcean account (or Hetzner, see the cost section) and an SSH key pair.
- The domain `lalutir.com`, with its DNS managed in Cloudflare. The app is served
  at **`fiesta-reserveringen.lalutir.com`**. HTTPS is required for installing the
  app on a phone, and Caddy can only get a certificate for a real name; section 6
  adds the one DNS record this needs.
- This repository, reachable from the server (`git clone`), for example from
  your own GitHub account.

## 2. Create the droplet

1. In DigitalOcean choose **Create > Droplets**.
2. Image: **Ubuntu 24.04 LTS** (any current Ubuntu LTS is fine).
3. Plan: **Basic**, shared CPU, the smallest regular-SSD size (512 MiB RAM,
   1 vCPU, about $4 per month, unverified). The 1 GiB size (about $6) is more
   comfortable, especially while building the image. The app itself uses well
   under 100 MiB.
4. Region: pick one close to you (for example Amsterdam or Frankfurt).
5. Authentication: **SSH key** (not a password).
6. Optional: tick **Backups** (about 20% extra). This is a second safety net on
   top of the app's own database backups, not a replacement.
7. Create it and note the IPv4 address.

## 3. First login and basic hardening

Log in as root once, create a normal user, and switch to it:

```bash
ssh root@YOUR_SERVER_IP
adduser car                      # choose a strong password; it is only for sudo
usermod -aG sudo car
rsync --archive --chown=car:car ~/.ssh /home/car     # reuse your SSH key
```

Open a second terminal and check `ssh car@YOUR_SERVER_IP` works before going on.
Then, as the `car` user, turn off root and password logins and enable the
firewall:

```bash
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/; s/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
# Check what sshd really uses: a file in /etc/ssh/sshd_config.d/ (for example the
# one cloud-init writes) takes precedence over the line edited above.
sudo sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication) '   # both must say "no"

sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp           # HTTP/3
sudo ufw enable
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get -y install unattended-upgrades
```

Docker note: Docker edits the firewall itself and **bypasses ufw for any port it
publishes**. That is why `docker-compose.yml` publishes only Caddy's 80 and 443,
and the app's port 3000 is only `expose`d to the internal Docker network. Do not
add a `ports:` entry to the `app` service.

## 4. Swap space (512 MiB droplets only)

Building the image needs more memory than the smallest droplet has. Add 1 GiB of
swap first:

```bash
sudo fallocate -l 1G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h                           # Swap should now show 1.0Gi
```

## 5. Install Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker car
exit                              # log out and back in so the group applies
ssh car@YOUR_SERVER_IP
docker compose version            # should print v2.x
```

## 6. Domain and DNS

The app lives at **`https://fiesta-reserveringen.lalutir.com`**. You own
`lalutir.com` and manage its DNS in Cloudflare, so the only thing to do is add
one record there. Do this once the droplet exists and you know its IPv4 address
(section 2).

1. Log in to the Cloudflare dashboard, open the `lalutir.com` site, then
   **DNS > Records > Add record**.
2. Fill it in:
   - **Type:** `A`
   - **Name:** `fiesta-reserveringen` (Cloudflare shows the full name
     `fiesta-reserveringen.lalutir.com` next to it)
   - **IPv4 address:** the droplet's IPv4 address
   - **Proxy status:** **DNS only** (grey cloud). New records default to
     *Proxied* (orange cloud): click the cloud once so it turns grey.
   - **TTL:** Auto (or 5 min while you are still testing)
3. Save. Add an **AAAA** record with the same name only if you enabled IPv6 on
   the droplet and use its IPv6 address; otherwise leave IPv6 out.

**Why "DNS only".** Caddy gets its Let's Encrypt certificate by itself over ports
80 and 443, so it needs the name to lead straight to the droplet. No Cloudflare
API token or plugin is needed, which also means no Cloudflare credentials on the
server. And the app rate-limits logins per client address (the one Caddy puts in
`X-Forwarded-For`). Behind Cloudflare's proxy that address would be a Cloudflare
one, shared by everyone, so the household would be throttled as a single client.
Cloudflare still hosts the DNS; you just do not route the traffic through it.

If you switch the proxy on anyway, this guide has not been tested that way: set
**SSL/TLS > Overview** to **Full (strict)** (never *Flexible*, which causes an
endless redirect loop), and expect the login throttle to see Cloudflare addresses.

If you ever added CAA records to `lalutir.com`, make sure one of them allows
`letsencrypt.org`, or the certificate is refused.

Wait until the name resolves to your server before starting the stack, otherwise
Caddy cannot get a certificate. From your own computer (on Windows use
`nslookup`; on Linux or macOS use `dig`):

```bash
nslookup fiesta-reserveringen.lalutir.com        # Windows
dig +short fiesta-reserveringen.lalutir.com      # Linux / macOS
```

It must print your droplet's IP. If it prints any other address (Cloudflare's own
look like `172.67.x.x` or `2606:4700:...`), the record is still proxied: switch it
to **DNS only**.

## 7. Get the code and configure it

```bash
git clone https://github.com/YOUR-ACCOUNT/YOUR-REPO.git shared-car
cd shared-car
cp .env.example .env
chmod 600 .env
nano .env
```

Set at least:

| Variable | Value |
| --- | --- |
| `DOMAIN` | `fiesta-reserveringen.lalutir.com` (already the value in `.env.example`) |
| `HOUSEHOLD_TZ` | your time zone, for example `Europe/Amsterdam` |
| `ADMIN_USERNAME` | the first admin's username (3-32 characters: a-z, 0-9, `.`, `_`, `-`) |
| `ADMIN_PASSWORD` | a long random password, for example from `openssl rand -base64 24` (empty in `.env.example` on purpose: with no password no admin is created) |

Keep the password to letters, digits and `- _ . / + =`: Docker Compose treats `$`
and `#` in a `.env` file specially. Leave `COOKIE_SECURE` unset (it defaults to
on). `.env` is git-ignored: never commit it and never paste it into chat or tickets.

The reminders, the optional Tikkie link and `STATS_RETENTION_MONTHS` (how long the
monthly statistics are kept, default 24) have settings of their own; the defaults
are right for this household (section 18).

## 8. Start it

```bash
docker compose up -d --build
docker compose ps                 # both services "running"/"healthy"
docker compose logs -f            # Ctrl+C to leave; look for certificate messages from caddy
```

Then open `https://fiesta-reserveringen.lalutir.com`. The first start builds the
image (several minutes on the smallest droplet). Caddy fetches the certificate
within a minute once DNS is right.

## 9. The first admin

There is **no public sign-up**. Accounts are created by an admin only.

**Option A: from the environment (default).** On its first start, with an empty
user table, the app creates the admin from `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
Log in, then **remove the `ADMIN_PASSWORD` line from `.env`** and re-create the
container so the password no longer sits in its environment:

```bash
nano .env                         # delete the ADMIN_PASSWORD line
docker compose up -d              # recreates the app container
```

**Option B: with the command line.** Useful if you forgot the password or
skipped the environment variables:

```bash
# generated password, printed once
docker compose exec app node dist/src/cli.js create-admin lars --name "Lars"

# or choose the password without leaving it in your shell history
read -rs -p "Password: " PW; echo
printf '%s' "$PW" | docker compose exec -T app node dist/src/cli.js create-admin lars --name "Lars" --password-stdin

# reset a forgotten password (signs that user out everywhere)
docker compose exec app node dist/src/cli.js reset-password lars
```

Other users are added in the admin page: sign in, open `/admin/`, tab **Users**.
Leave the password empty to have one generated, and hand it over privately.

## 10. Install the app on phones

Open `https://fiesta-reserveringen.lalutir.com` on the phone and sign in once.

- **Android (Chrome):** menu (three dots) > **Install app** (or **Add to Home screen**).
- **iPhone / iPad (Safari):** Share button > **Add to Home Screen**. The installed
  app keeps its own storage, so **sign in again once** inside it.

The home-screen app opens full screen. Without a connection it still starts, but
reservations and drives need the network.

## 11. Backups

The app does this by itself:

- once per local day (and at start-up if there is none for today) it writes
  `car-YYYY-MM-DD.db` into `/data/backups` (inside the `app_data` volume),
  consistent even while the app is running;
- it keeps the newest 14 (`BACKUP_KEEP_DAYS`) and deletes older ones.

Three things to know:

1. **Retention caveat.** The app deletes data older than 6 months every day, but a
   backup made earlier still contains it. Old data therefore lingers in backups
   for up to 14 days. Lower `BACKUP_KEEP_DAYS` if that matters.
2. **Backups hold password hashes**, the push signing key, every phone's push subscription, the SHA-256 digests of
   the access tokens (not the tokens, which nobody can read back) and **the calendar feed secrets in plain text**
   (a feed address is its own secret, so the database must hold it to show it again). Treat copies like passwords.
   A restore brings back the tokens and links the backup was taken with, also ones that were revoked or replaced
   since (section 18).
3. **Upgrade copies.** When an update changes the database layout, the app first
   writes `pre-migrate-v<old version>.db` into the same folder. Those are not
   rotated or deleted by themselves (section 18).

**Off-site copy** (not automated, to keep the cost at zero; do it now and then,
and always before an update):

```bash
# on the server: copy the backups out of the volume
rm -rf ~/backups-copy && docker compose cp app:/data/backups ~/backups-copy

# on your own computer
scp -r car@YOUR_SERVER_IP:backups-copy ./car-backups
```

**Take a backup right now:**

```bash
docker compose exec app node dist/src/cli.js backup
```

**Restore** (the app must be stopped; a safety copy `pre-restore-<time>.db` of the
current database is kept in `/data/backups`):

```bash
docker compose stop app
docker compose run --rm --no-deps app node dist/src/cli.js restore /data/backups/car-2026-06-14.db
docker compose start app

# restoring a file you copied from your computer instead:
mkdir -p ~/restore && cp car-2026-06-14.db ~/restore/
docker compose run --rm --no-deps -v ~/restore:/restore:ro app node dist/src/cli.js restore /restore/car-2026-06-14.db
```

Try a restore once on purpose, before you need it.

## 12. Updating

```bash
cd ~/shared-car
docker compose exec app node dist/src/cli.js backup     # always first: migrations only go forward
git pull
docker compose build --pull                              # --pull: newest patch of the pinned Node base image
docker compose pull caddy                                # newest patch of the pinned Caddy minor
docker compose up -d                                     # recreates only the containers that changed
docker compose logs --tail 50 app                        # check it started cleanly
docker image prune -f                                    # free disk space
```

**Rollback:** check out the previous version and rebuild:

```bash
git log --oneline -5
git checkout PREVIOUS_COMMIT_OR_TAG
docker compose up -d --build
# later, to get back on the normal branch before the next `git pull`:
git switch -
```

If the new version had changed the database layout (the release notes will say
so), also restore the backup you took before updating (section 11), because an
older app refuses to open a newer database. The app itself keeps the copy it made
just before such an upgrade as `/data/backups/pre-migrate-v<old version>.db`
(section 18).

## 13. Pinned versions

Both images are pinned to a minor version so a rebuild of the same commit gives
the same result:

- **Node:** `ARG NODE_VERSION=22.23` at the top of the `Dockerfile` (image
  `node:22.23-alpine`). The same version is written in the file `.nvmrc`, which
  the continuous-integration workflow reads (it installs that Node and builds the
  image with that value). The Dockerfile keeps its own default so that
  `docker compose build` on the droplet needs no extra argument, and a test
  (`test/ci.test.ts`) fails when the two files differ: always change both.
- **Caddy:** `image: caddy:2.11-alpine` in `docker-compose.yml`.

Patch and Alpine security fixes still arrive, but only when you ask for them with
`docker compose build --pull` and `docker compose pull caddy` (section 12);
a plain `docker compose up -d --build` reuses the base image already on the server.

The app uses Node's built-in `node:sqlite`, which is still marked experimental,
so moving to a newer Node **minor** is a deliberate step: take a backup, change
`NODE_VERSION` in the `Dockerfile` and the number in `.nvmrc`, run
`docker compose up -d --build`, check `docker compose logs --tail 50 app`, and run
the smoke checklist (section 15).
`docker compose exec app node -v` shows the version that is actually running.
Treat a new Caddy minor the same way (edit the `image:` line).

## 14. Never do this

- `docker compose down -v` (or `docker volume rm`) **deletes the database, the
  backups and the HTTPS certificates**. Plain `docker compose down` is safe.
- Do not commit `.env`, and do not leave `ADMIN_PASSWORD` in it after the first login.
- Do not publish port 3000 or set `COOKIE_SECURE=false` on the server.

## 15. Smoke checklist after the first deployment

- [ ] `curl -s https://fiesta-reserveringen.lalutir.com/api/health` prints `{"status":"ok"}`.
- [ ] `http://fiesta-reserveringen.lalutir.com` redirects to `https://` and the browser shows a valid certificate.
- [ ] The Cloudflare record is **DNS only** (grey cloud): `curl -sI https://fiesta-reserveringen.lalutir.com | grep -i '^server:'` prints nothing. If it prints `server: cloudflare`, the proxy is on (section 6).
- [ ] You can sign in, a wrong password is refused with a generic message.
- [ ] Making a reservation works, and the same time again is refused as taken.
- [ ] `/admin/` opens for the admin; for a normal member or when signed out it does not.
- [ ] `docker compose exec app ls -l /data/backups` lists today's backup.
- [ ] `docker compose logs app | grep retention.purge` shows a JSON line with the deleted counts.
- [ ] After an update from the first version: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v1.db`, and the Drives tab and the admin page open without errors (section 18).
- [ ] On one phone: Account > Reminders > Enable reminders, then **Send test notification**;
      the notification appears. On an iPhone this needs the app on the Home Screen (section 18).
- [ ] A drive can be saved as a draft with only the start reading and finished later;
      a fill-up shows each person's share, and a payment request can be copied or shared.
- [ ] After an update from the version with fuel costs: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v2.db`, and existing drives still show as the driver's own (section 18).
- [ ] Tick **I drove, but the kilometres aren't mine** on a drive: it needs a note, and the
      fuel share moves to the other person. With reminders on for a second phone, registering a
      fill-up sends that person a notification, and **I have paid this request** on the
      History screen marks their share paid.
- [ ] Notifications for what somebody else does: with reminders on for two people on two phones,
      one makes a reservation **for** the other (the other's phone shows the suggestion, and
      **Account > What you get notified about** lists everything); the other approves it (the first
      phone hears); an admin moves that reservation (the owner's phone hears, the admin's does not).
      Nothing arrives for something you did yourself (section 18).
- [ ] After an update from the version before traffic tickets: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v3.db`. On the Drives tab, **Traffic tickets** opens; add a ticket at a
      time you know somebody drove: it names that person, and "From the drive log" or
      "From the reservation" says why (section 18).
- [ ] After an update from the version with traffic tickets: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v4.db`. The Drives tab shows a **Kilometre check** with any stretches that do not
      add up (section 18); a new fill-up asks for **Current odometer (km)**. Existing data is not changed.
- [ ] After an update from the version with the kilometre check: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v5.db`. The bottom bar has a seventh tab, **Car**, and all seven labels are
      readable on your phone without sideways scrolling. It asks for the APK date; enter it and the
      card shows the days left. File a damage report: with reminders on for a second phone, that
      phone gets a notification that opens the Car tab, and the report says who had the car before the
      day you noticed it (section 18).
- [ ] After an update from the version with the Car tab: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v6.db`. Drives > **Statistieken** opens and draws the charts; the admin Retention tab
      shows how many monthly totals are stored (section 18).
- [ ] After an update from the version with the statistics: `docker compose exec app ls -l /data/backups`
      lists `pre-migrate-v7.db`. On the Account page, *Toegangstokens* makes a token that works on `/api/v1/status`
      until it is revoked, and *Agendalink maken* gives an `https://` calendar address that *Nieuwe link maken*
      replaces at once (section 18).
- [ ] After an update from the version with access tokens: nothing is migrated (no new `pre-migrate` file). With
      `GITHUB_TOKEN` and `GITHUB_REPO` still empty there is no *Feedback* row under Meer. After you fill in both
      (section 18, *Feedback to GitHub*) and run `docker compose up -d`: the admin Retention tab's *Controleer
      GitHub-koppeling* says the link works, and one *Bug* from *Meer > Feedback* appears as an issue
      `{your name} - {title}` with the labels `bug` and `via-app`. Close that test issue.
- [ ] **Login speed:** run this (an unknown user still pays for one password hash).
      If it takes clearly more than 0.5 s, set `SCRYPT_P=1` (or 2) in `.env` and
      run `docker compose up -d`; existing passwords keep working.
      ```bash
      time curl -s -o /dev/null -X POST https://fiesta-reserveringen.lalutir.com/api/auth/login \
        -H 'Content-Type: application/json' -d '{"username":"nobody","password":"wrong-password-1"}'
      ```
- [ ] Android Chrome and iPhone Safari can install the app; it fits the phone
      screen without sideways scrolling; opening it in airplane mode shows the shell.
- [ ] You restored a backup once on purpose (section 11).

## 16. Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| Browser says the connection is not private | Caddy has no certificate yet. `docker compose logs caddy`: usually DNS not pointing at the server, or ports 80/443 blocked. |
| The browser says "too many redirects", a Cloudflare error page (52x) appears, or everyone gets "too many attempts" at sign-in | The Cloudflare record is proxied (orange cloud). In Cloudflare **DNS > Records**, edit `fiesta-reserveringen` and set **Proxy status** to **DNS only** (section 6). |
| Sign-in works on one phone but "session ended" keeps appearing | The page is open over plain `http://`. Use the `https://` address. |
| `docker compose up` stops with `set DOMAIN in .env` | `DOMAIN` is missing from `.env`. |
| Build is killed or hangs on the smallest droplet | Add the swap file (section 4) or use the 1 GiB droplet. |
| The test notification never arrives | Check, in this order: reminders are on for that device (Account page), notifications are allowed for the app in the phone's settings, the app is installed on the Home Screen on an iPhone, `PUSH_ENABLED` is not `false`, `docker compose logs app` has no "Reminders are off" warning from the start-up (it means `DOMAIN` is not a bare host name such as `car.example.com` and `PUSH_CONTACT` is empty), and the same logs show no `push.send_failed` lines (they name the push service and the status). A phone whose push service answers "gone" is removed and has to enable reminders again. |
| One person never gets the notifications for what others change, while the test notification works | They are only sent to **active** people with a device signed up, and never to the person who made the change. Check that the person is not deactivated, that they enabled reminders on that device, and `docker compose logs app | grep notify`: `notify.sent` lines say how many devices were reached, `notify.error` lines say that something failed (by the name of the error only). |
| Old data is not deleted and `docker compose logs app` shows `maintenance.error` with `"step":"purge"` | The purge could not store a monthly total, so it deleted nothing (it is one transaction) and retries every 30 minutes; the daily backup is still written. The `message` says why (a full disk is the usual cause). Fix that and it recovers by itself; restoring `pre-migrate-v6.db` is the way back (section 18). |
| The Account page says this browser's push service is not supported | Only Google (Chrome, Edge, Android), Apple, Mozilla and Microsoft push services are used (section 18). |
| A calendar app says the address does not work, or the token API answers 401 or 404 | The calendar address was replaced or turned off (*Nieuwe link maken* kills the old one at once), the person was deactivated, or the address is not the `https://` one. A token answers 401 when it was revoked, its owner was deactivated or an admin reset their password. Both answer 429 after 30 failed attempts from one address in 15 minutes; that clears by itself (section 18). |
| A person sees "De koppeling met GitHub is niet meer geldig. Vraag een admin die te vernieuwen", or the admin check says "GitHub neemt het token niet aan" (*token refused*) | The fine-grained token in `.env` expired, was revoked or is wrong. Make a new one with **Issues: Read and write** for this repository only, replace `GITHUB_TOKEN`, `docker compose up -d` (section 18, *Feedback to GitHub*). `docker compose logs app \| grep feedback.failed` shows the status. |
| Reports of errors never arrive or fail, but feedback works | The label `auto-report` may not exist (create it, section 18, *Bug reports from errors*), `ERROR_REPORTS` may be `off`, or a person has chosen *Nooit* on that device. `docker compose logs app \| grep error_report` shows `error_report.failed` with a reason and a status, or `error_report.rate_limited` (3 an hour and 10 a day per person, 20 a day for the household). |
| Feedback says the repository was not found, but it exists | `GITHUB_REPO` is mistyped, or the repository is private and the token has no access to it (GitHub answers 404 for both). Check `docker compose exec app printenv GITHUB_REPO` and the token's *Repository access*. |
| The container stops at start with "GitHub feedback needs GITHUB_TOKEN and GITHUB_REPO together" | Only one of the two is filled in in `.env`, so the container keeps restarting and the site shows an error until you fix it. Fill in both or empty both. On your own computer: an exported `GITHUB_TOKEN` (the GitHub CLI sets it) without `GITHUB_REPO` does the same to `npm run dev`; `unset GITHUB_TOKEN`. |
| Times look an hour off | `HOUSEHOLD_TZ` is wrong in `.env`; times are shown in that zone whatever the phone is set to. |
| Disk is filling up | `docker system df` shows where. Container logs are capped at 3 x 10 MB each; old images and build cache are the usual cause: `docker image prune -f` and `docker builder prune -f`. Do not prune volumes (`docker volume prune`, `docker system prune --volumes`): with the stack down they can remove the database volume. |

## 17. Monthly cost estimate

All figures are **from memory and not verified**; check the pricing pages.

| Item | Estimate |
| --- | --- |
| DigitalOcean Basic droplet, 512 MiB / 1 vCPU / 10 GiB | about $4 per month |
| DigitalOcean Basic droplet, 1 GiB (more comfortable) | about $6 per month |
| Optional DigitalOcean droplet backups | about +20% of the droplet price |
| Domain name | EUR 0 extra: `lalutir.com` is already yours, and the one DNS record in Cloudflare's free DNS costs nothing |
| HTTPS certificate | EUR 0 (Let's Encrypt, via Caddy) |
| **Total** | **about $4-6 per month** |

**Cheaper alternative: Hetzner Cloud.** Their smallest cloud server costs roughly
EUR 4-5 per month (unverified) with more memory and disk than the smallest
DigitalOcean droplet, and has data centres in Germany and Finland. Everything in
this guide works the same there: create an Ubuntu server, and follow sections 3
to 15 (the swap file is then usually unnecessary).

## 18. Kilometres, reminders, fuel costs, payment requests, traffic tickets and the kilometre check

This section is about the part of the app that records every drive with its
odometer readings, reminds people to do that, splits the fuel, keeps the
traffic tickets and checks that the odometer readings add up (the last two
subsections). Like the rest
of this guide it was **never run on a real server, phone or push service by the
people who wrote it**: the automated tests cover the logic and the message
format, not delivery to a real phone. Section 15 has a short checklist for it.

### Updating to this version (database upgrade)

The first start of this version upgrades the database from schema v1 to v2
(drafts, fuel, payment requests, reminder subscriptions). Nothing is removed.

- **Take a backup first**, as for any update (section 12).
- Right before the upgrade the app also writes a full copy of the old database to
  `/data/backups/pre-migrate-v1.db`. It is written once, not rotated and not
  deleted by the daily clean-up. It holds password hashes like every backup, so
  treat it as a secret, and delete it (`docker compose exec app rm /data/backups/pre-migrate-v1.db`)
  once you are happy with the new version. If it cannot be written (disk full),
  the app refuses to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from
  section 11, and start the previous version. Drafts, fill-ups and payment
  requests made after the upgrade are lost by a restore, and an older app refuses
  to open a v2 database. If you go back and later try the update again, delete
  `pre-migrate-v1.db` first: the app never overwrites an existing copy, so
  otherwise it would keep the old one instead of making a fresh copy of the
  database as it is by then.
- **Coming from the version that already had fuel costs (schema v2)?** The first
  start of the current version upgrades the database once more, to schema v3
  (whose kilometres a drive is, and what a payment request covers). Nothing is
  removed, and the same rules apply with a second copy,
  `/data/backups/pre-migrate-v2.db`: take a backup first, treat the copy as a
  secret, delete it when you are happy, and to go back stop the app, restore that
  file and start the previous version (an older app refuses to open a v3
  database). If you come straight from the first version, the app upgrades
  v1 to v3 in one start and writes only `pre-migrate-v1.db`. After the upgrade
  every existing drive reads as the driver's own kilometres, and a payment
  request made before it keeps asking for the share alone and settles nothing
  but itself.
- **What people see on the first day:** reservations from before the update have
  no completed drive with odometer readings, so they count as "kilometres to
  register". A member's Drives tab lists their reservations that ended in the
  last 14 days; the admin page lists the last 30 days and has a button for the
  whole 6 months. Every row has **Car not used? Cancel the reservation**, which
  removes the reservation and keeps any drive. Old drives without readings are
  kept and shown, but saving a change to one now needs both readings. No
  reminder notification is sent for old reservations.

### Kilometre registration

- Every finished drive has an end time and both odometer readings; the kilometres
  count for the person who drove (not for the person who reserved), unless the
  driver says they are someone else's or shared (see below).
- A drive can be saved as a **draft** with only the start reading, before leaving,
  and finished with the end reading and end time when back. Each person can have
  one unfinished drive at a time.
- A reservation card offers **Register km** from 30 minutes before it starts and
  shows who registered it and how far. Someone else who drove a reservation uses
  **I drove this**, once it has started.
- The note on a reservation or a drive is recommended, never required, except when
  the kilometres are not the driver's own (next).

### Kilometres that are not the driver's own

A driver (or an admin, for any drive) can tick **I drove, but the kilometres
aren't mine** on the drive form and choose **another person** or **Together**.
A note is then compulsory: say why. It is the only way to charge the fuel to
the right person, for example when you take someone to the station in their
errand, or when a trip is for the whole household.

- The driver stays the driver. The obligation to register the drive, the
  reminders and the overlap check all follow the driver; only the kilometre
  totals and the fuel split follow whose kilometres they are. No approval from the
  other person is needed: it is visible, with the note, in History, in the Drives
  list, on the reservation card and in the admin Drives table. The other person does
  get a push notification when kilometres are put on their name, and when that is
  changed or removed (see "Notifications when somebody else changes something of
  yours"); this replaces the earlier rule that they were not told.
- **Together** kilometres are not anybody's: when fuel is shared out they are a
  pool that is split **in the same ratio as the personal kilometres of the same
  period** (to the cent, the odd cent goes to the lowest user id). That comes down to
  splitting the whole fill-up by each person's own kilometres, so a person who drove
  nothing of their own in that period pays none of the pool, and the pool only
  matters when nobody has personal kilometres (then the cost is split equally over
  the active members, and the card says so). The Drives tab lists the pool on its
  own line; a person's own total never includes it.
- Kilometres per person count under their owner; the grand total is unchanged.
  The number of drives still counts for the driver.
- A member cannot change this on a drive that a payment request depends on
  (the same rule as for the other fields of such a drive); an admin can.
- A person who is deactivated later keeps the kilometres already given to them,
  but cannot be chosen for new ones, and does not take part in the equal split
  (they still pay for personal kilometres already given to them).

### Agenda views

The Agenda tab opens as the list. The switcher above it adds **Day**, **3 days**
(the chosen day and the two after it), **Week** (Monday to Sunday) and **Month**.
Previous, Today and Next step by one day, three days, a week or a month and stop
at the edges of the six-month window; days outside the window are not shown. A
reservation appears on every day of the household time zone it touches (a night
booking is on both days; one that ends exactly at midnight is not on the next
day), with the same buttons as in the list, and says in words whether it is
confirmed or waiting for an answer. Declined and expired suggestions are not
shown, as in the list. In the month grid each day shows a count (a dashed edge
means a suggestion is waiting) and opens the Day view.

The view and the day are kept in the address (`#/?view=week&date=2026-11-18`), so
the refresh every minute, a reload and every action keep them; nothing is stored
on the phone, so opening the app always starts at the list. An address with an
unknown view or a date that does not exist falls back to the list or to today,
and a date outside the window to the nearest day inside it. Known limits: the
views are lists per day, not an hour-by-hour grid; after Previous or Next the
screen reader focus moves to the heading of the new period; and a button that has
keyboard focus loses it when the page refreshes itself after a minute (like every
other screen).

### Reminders (Web Push)

The app can send a phone notification 30 minutes before a reservation starts (to
save the start reading), when it ends, and once more an hour later if the
kilometres are still not registered. Each moment is sent once per reservation,
also across restarts. Nothing is sent when the reservation is not confirmed, when
a drive is registered, or when the server was down so long that the moment is more
than 15 minutes in the past.

- **It needs nothing in `.env`.** The app identifies itself to the push services
  with `https://` plus `DOMAIN`. `PUSH_CONTACT` overrides that with another
  `https://` address or a `mailto:` address. Either one is sent to Google, Apple
  and Mozilla with each notification, so prefer the website address over a
  personal mailbox. `PUSH_ENABLED=false` switches all reminders off.
- **Everyone turns it on per device:** Account > Reminders > Enable reminders, and
  allow notifications when the phone asks. **Send test notification** is the way
  to see that delivery really works on that phone.
- **iPhone and iPad:** push only works for the app installed on the Home Screen
  (Share, then Add to Home Screen) on iOS or iPadOS 16.4 or later. Open the
  installed app to turn reminders on. In a Safari tab the Account page says so.
- **Supported push services:** Google (`fcm.googleapis.com`, used by Chrome, Edge
  and Android), Apple (below `push.apple.com`), Mozilla (below
  `push.services.mozilla.com`) and Microsoft (below `notify.windows.com`). The
  server only ever contacts these, over HTTPS on port 443, and does not follow
  redirects. Any other browser is told its push service is not supported. The
  list sits near the top of `src/push.ts`, so adding a service is a one-line change.
- **The container needs outbound HTTPS.** Docker's default networking allows it.
- **The key:** the first time it is needed the app creates a signing key for push
  and keeps it in the database, so phones stay signed up across restarts, updates
  and restores. With a brand-new database everyone has to enable reminders again.
- **Best effort.** Phones can delay or drop notifications (battery saving, "do not
  disturb"). Without notifications the Drives tab still shows a banner and a count
  of what is waiting.

### Notifications when somebody else changes something of yours

Reminders are one kind of notification. The others tell you when somebody else
creates, changes or deletes something that is yours. The rule is the same for all of
them: when person A creates, changes or deletes something whose owner or subject is
person B, B gets a push, one per device, and A never does. Nothing here changes who is
allowed to do what; the notification is sent after the change has been saved.

| What happens | Who is told | A tap opens |
| --- | --- | --- |
| A reservation is suggested for you; the suggester changes or withdraws it; an admin cancels it | the person it is for | Inbox |
| The person it was for approves or declines a suggestion; an admin cancels or changes it | the suggester | the Agenda on that day (approved), else the Inbox |
| A confirmed reservation of yours is edited or cancelled by somebody else, such as an admin | the owner | the Agenda on that day, or the Agenda |
| A drive is logged, changed or deleted in your name by somebody else (an admin), or taken off your name | the driver | Drives |
| A drive is linked to your reservation by somebody else ("I drove this"), and later edits or removal of it | the owner of the reservation | History |
| Another driver registers kilometres as yours, changes them, moves them to someone else or removes them | the person the kilometres are for | Drives |
| A fill-up is edited or deleted and your share of the fuel moves (also a later fill-up's) | each debtor whose share moved | History |
| A fill-up is registered, edited or deleted in your name by somebody else | the fueler | Fuel |
| The fueler or an admin marks your share as paid, or takes the mark off | the debtor | History |
| You press **I have paid this request** | the fueler | Fuel |
| A traffic ticket is entered, changed or deleted for a moment the app names you as the driver (also the person it no longer names, when its time moved) | that person | Tickets |
| Somebody files a damage report on the Car tab (the only message that is not about something of yours; editing, repairing or deleting one sends nothing) | every other active person | Car |

- **Never the person who did it, never the deactivated, only with a device.** The
  actor is dropped by the notifier itself, whatever a row of the table says. A person
  who is on the audience twice (for example the driver, who is also the owner of the
  reservation) gets one notification. Nothing is sent when `PUSH_ENABLED=false`.
- **After the answer, and never in the way.** The notification is sent once the
  response has been written. A slow, failing or unreachable push service cannot delay
  or fail the change; a failure is logged by the name of the error (`notify.error`,
  never an address, key, note or price) and not retried. Shutting the app down waits
  for sends that are on their way.
- **One tag per record** (`reservation-7`, `usage-12`, `fuel-3`, `ticket-5`, `damage-4`), so
  a later change replaces the notification that is still on the phone and alerts again.
  The fueler's "somebody paid" notification has the debtor in its tag, so two debtors
  do not replace each other.
- **What the text says.** Who did it, what, and when. Never a note or a reservation
  note. A traffic ticket notification has neither its price nor its reason. Fuel
  amounts are in the fuel notifications, as they always were in the new-fill-up push.
- **No per-category settings.** The one switch is Reminders on or off for a device.
  **Account > What you get notified about** lists everything you get. Without a device
  signed up, the Inbox, the banners on the Drives tab and the History screen show it all as before.
- **Two earlier defaults are reversed.** Kilometres put on somebody's name used to send
  that person no push, and the fueler used to get no push when a debtor pressed "I have
  paid". Both now notify. (The same holds for a few cases the rule implies: a fill-up
  or a ticket changed or deleted by somebody else, and a drive or fill-up registered in
  your name.)
- **Not covered.** A suggestion that nobody answers still lapses without a reminder. A
  drive that only overlaps somebody's reservation in time, without being linked to it,
  does not notify its owner. Creating a payment request tells nobody (the fueler sends
  it), and an admin marking a share paid does not tell the fueler.
- **All the words are in `src/notify-texts.ts`** (Dutch, in the voice of the rest of the
  app, see `docs/GLOSSARY.md`), and the list on the Account page is in
  `public/strings.js`. What is told to whom is the table
  `EVENTS` in `src/notify.ts`; a new kind of notification, such as one for everybody,
  is one more row.
- **Not verified:** real delivery to real phones (see the checklist above). The tests
  use a stand-in for the push services and decrypt what would have been sent.

### Fuel costs

- Anyone records a fill-up (when, and any two of litres, total price and price per
  litre; the third is worked out). An admin can record one for someone else.
  Money is kept in whole cents and volume in millilitres, in euro.
- Each fill-up is split over the kilometres of the **finished drives that ended
  between the previous fill-up and this one**, to the cent (leftover cents go to
  the largest shares). The person who fuelled does not owe themselves. If nobody
  has personal kilometres in that period (nobody drove, or only together) the cost
  is split equally over the active members, and the card says so. The first
  fill-up covers every drive before it.
- **Admins do not pay for fuel.** Every user with the admin role (active or not)
  is left out of the split: they get no share, no payment request, no push and no
  "I have paid" button, their own kilometres are not counted, and the other people
  pay the whole fill-up. An admin who fuels is still owed the money, and
  kilometres an admin drove *for* a member or for *Together* count under that
  owner. The rule is read from the user's role every time, so it is retroactive:
  making someone an admin (or a member again) re-splits the existing fill-ups at
  once, like any other change of drives or users. A payment request that was made
  earlier for a person who is an admin now keeps the amount that was asked, is
  marked "amount changed", stays on the card of the person who fuelled (who can
  still mark it paid or unpaid) and is no longer counted as a debt. If everybody
  is an admin a fill-up is saved without any shares.
- Fill-ups follow the 6 month retention like everything else, together with their
  payment requests, so an unpaid request older than that disappears. When old
  drives are deleted the share of the oldest fill-up can change; a request that
  was already made keeps the amount that was asked and is marked "amount changed"
  (paid or not), with the difference written under it. A person a request was made
  for stays on the card even when their share has dropped to nothing. "Who owes
  whom" counts every unpaid share at what is owed now and nothing for a paid one,
  so a paid request whose share changed afterwards is not settled by the balances:
  read the difference on its card and mark it unpaid to ask again.
- Only the person who fuelled (or an admin) can edit, delete or request, and a
  fill-up with a payment marked as paid, or one whose share a later payment settled
  (below), is locked until that payment is marked unpaid. Marking paid is also open
  to the person who owes the money, for their own share only (next).
- Once a payment request exists for a fill-up, the drives that ended in its period
  can no longer be edited, moved or deleted by their owners (the drive says so);
  an admin still can. Registering a new drive is always possible.

### Telling people, "I have paid" and amounts carried over

- **A push when a fill-up is registered.** Everybody with a share above zero who
  has reminders turned on gets one notification per device, naming who fuelled and
  the amount due, and opening the History screen. It is sent after the fill-up is
  saved, so a slow or broken push service never delays or fails the save; a failure
  is logged (host and status, never the address or keys) and not retried. Nothing is
  sent when reminders are switched off, for people without a device or for deactivated
  people. Editing or deleting a fill-up tells the people whose share it moves, and
  somebody else's change to a fill-up is told to the fueler (see "Notifications when
  somebody else changes something of yours"). The amount can still change when
  more drives are registered, and the message says so.
- **"I have paid this request."** The person who owes money sees their open shares
  on the History screen (under **Fuel you owe**) and on the Fuel card, each with the
  amount due and this button. It works with or without a payment request, marks the
  share paid and records who and when. Only the person who is owed (or an admin) can
  undo it. It is a self-report: nothing is checked against a bank. The fueler gets a push
  when somebody presses it (this replaces the earlier rule that they were not told), and the
  debtor gets one when the fueler or an admin marks their share paid or takes the mark off.
- **Unpaid amounts are carried over.** What a person still owes the same fueler from
  earlier fill-ups is added to their share of the next one, and what the fueler
  still owes them in return is taken off (never below zero). The card, the payment
  request text and the push show the share, what is carried and the total. When
  that request is marked paid, the earlier shares it included are settled with it,
  in one step: the request's paid mark is the only thing written, and the settled
  shares follow from it. Marking it unpaid opens them again. Only fill-ups that
  existed when the request was made are included, so a forgotten fill-up added
  afterwards stays owed. A debtor with nothing owed on the new fill-up is not
  asked anything: their old amounts wait until they next have a share.
- **Where it can mislead.** A settled share is no longer counted, even if a drive
  that changes it is added to its period afterwards; the request that settled it
  is then marked "amount changed" with the difference, and that flag is the only
  signal, so read it. A fill-up whose share was settled by a later payment is
  locked like one with a paid request. Money is whole cents everywhere and the
  sums are exact; the app does not move money.

### Payment requests (and Tikkie)

- **Default: a message you send yourself.** The app writes the request text; the
  person who is owed shares it by the phone's share sheet, text message, WhatsApp
  or copy and paste. They can paste a payment link from a bank app or Tikkie to
  include it (https only). They mark the share paid when the money arrives.
- **Tikkie is optional, off, and unverified.** Tikkie's own API is offered to
  Tikkie business customers; a private household most likely has no access, and
  nobody involved in writing this could try it. The adapter switches on only when
  **all three** of `TIKKIE_PAYMENT_REQUEST_URL`, `TIKKIE_API_KEY` and
  `TIKKIE_ACCESS_TOKEN` are set in `.env` (the app refuses to start with only
  some). It sends one static bearer token, whereas the real API uses short-lived
  tokens, and it was tried only against a stand-in server in the automated tests.
  Whatever goes wrong, the request falls back to the normal message, and only a
  link on `tikkie.me` is ever shown. The key and token are never logged or sent to
  the browser. Leave all three empty unless you really have that access.

### Traffic tickets

**Updating from the version before traffic tickets (schema v3).** The first start
of this version upgrades the database once more, to schema v4: one new table for
the tickets. Nothing is changed or removed. The same rules apply as for the
earlier upgrades, with another copy, `/data/backups/pre-migrate-v3.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full
  copy of the database as it was to `/data/backups/pre-migrate-v3.db`. It is written
  once, not rotated and not deleted by the daily clean-up. It holds password
  hashes like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v3.db`) once you are
  happy with the new version. If it cannot be written (disk full) the app refuses
  to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from
  section 11, and start the previous version. Tickets entered after the upgrade are
  lost by a restore, and an older app refuses to open a v4 database. If you go back
  and later try the update again, delete `pre-migrate-v3.db` first: the app never
  overwrites an existing copy.
- If you come from an older version than v3, the app upgrades straight to the current
  schema (v5, see "Kilometre check" below) in one start and writes only the copy of the
  version it found.
- The phones pick up the new screen by themselves: the app files are cached under a new
  name, so the old copy is dropped the next time the app is opened with a connection.

**How it works.**

- Any member adds a ticket on the Drives tab, under **Traffic tickets**. The time of
  the offence is required (the time on the ticket, not the date of the letter, and
  not in the future or more than 6 months back); the price in euro (up to 10,000.00)
  and the reason (up to 500 characters) are optional.
- The app shows **who was driving at that moment**. It is worked out every time the
  list is opened, not stored: first a finished drive that covers the moment (the
  person who drove, also when the kilometres were given to someone else or to
  Together, and also for old drives without odometer readings), then a drive that
  was started and not finished (counted from its start for up to 24 hours, unless a
  later finished drive has started since), then the confirmed reservation, and
  otherwise "unknown". Suggestions that are still waiting, declined or expired never
  count. When two records meet at the same moment, the one that started later wins.
- Because nothing is stored, correcting a drive or a reservation corrects the
  driver shown on the ticket. There is no way to set the driver by hand: fix the
  drive log instead. A deactivated person is still named.
- Everybody signed in sees every ticket, with its price and reason. The person who
  entered a ticket, or an admin, can correct or delete it.
- Tickets follow the 6 month rule by the time of the offence: the daily clean-up
  deletes a ticket whose time is older than the window, and the admin Retention tab
  counts them and shows the oldest one. Keep the paper or the letter for anything
  you still have to pay. The app moves no money for a ticket. It sends one notification, to
  the person it names as the driver, when a ticket is entered, changed or deleted: never to
  the person who did it, and with neither the price nor the reason in the text.

### Kilometre check

**Updating from the version with traffic tickets (schema v4).** The first start of
this version upgrades the database once more, to schema v5: one new column on the
fill-ups (the odometer reading, empty for every existing fill-up) and one new table
for the explanations. Nothing is changed or removed. The same rules apply as for the
earlier upgrades, with another copy, `/data/backups/pre-migrate-v4.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full
  copy of the database as it was to `/data/backups/pre-migrate-v4.db`. It is written
  once, not rotated and not deleted by the daily clean-up. It holds password
  hashes like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v4.db`) once you are
  happy with the new version. If it cannot be written (disk full) the app refuses
  to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from
  section 11, and start the previous version. Fill-ups with a reading, drives and
  explanations entered after the upgrade are lost by a restore, and an older app
  refuses to open a v5 database. If you go back and later try the update again,
  delete `pre-migrate-v4.db` first: the app never overwrites an existing copy.
- If you come from an older version than v4, the app upgrades straight to v5 in one
  start and writes only the copy of the version it found.
- The phones pick up the new screens by themselves: the app files are cached under
  a new name (`car-static-v5`), so the old copy is dropped the next time the app is
  opened with a connection. A phone that still runs the old copy cannot save a
  fill-up until it has reloaded once, because the old form does not send the odometer
  reading the server now requires.

**First deploy with existing data.** Nothing is rewritten, back-filled or dismissed
automatically. The upgrade leaves every drive and fill-up exactly as it was; the old
fill-ups simply have no reading and are outside the chain. The stretches between the
drive readings you already have that do not add up (a drive that starts higher or
lower than the previous one ended) show up right away, to every user, as open items
on the Drives tab and the admin page, with a line under the drives involved and on
the fuel cards of their period. They are cleared one by one: add the missing drive,
correct a reading, or explain the stretch with a note. If a lot of old history
shows up and you just want it out of the way, one explanation each with a stock text
such as "before the kilometre check existed" does it. The check is information only: no fuel share,
payment request, balance or kilometre total changes because of it.

**How it works.**

- The app lines up every odometer reading it knows: the start and end of each
  finished drive, the start of a drive that has not been finished, and the reading of
  each new fill-up. A drive with only one reading (old data) contributes that one;
  one with none is left out. The drive reading belongs to the person who drove (not
  to whoever the kilometres were given to), the fill-up reading to the person who
  fuelled.
- Neighbouring readings are compared with no tolerance. If the later one is higher
  there is a **gap** of that many kilometres nobody registered; if it is lower there is a
  **mismatch** (the readings contradict each other, usually a typo). Equal readings are fine,
  and so is the trip of one drive from its start to its end.
- Readings are ordered by time. At the same moment the end of a drive comes before a
  fill-up, which comes before the start of the next drive, so back-to-back drives
  and a fill-up at a boundary give the same result every time. A fill-up during a
  finished drive is not a link in the chain; it only warns when it reads outside
  that drive's own start and end.
- Only readings from the 6 month window take part, and the oldest has no
  predecessor, so the daily clean-up never changes the list. A drive that you have
  started but not finished counts with its start reading, but its kilometres are
  never counted for totals or fuel.
- A new drive starts from the last known reading and says whose it is and when. If
  what you type is lower or higher, a warning appears under the field. It never
  blocks the save. The fill-up form asks for the current odometer reading, which is
  required for a new fill-up; the fueler or an admin can still correct it later even
  when a payment depends on the fill-up (nothing else of such a fill-up can change).
- **Explaining** a stretch needs a note (up to 500 characters) and is allowed for the
  driver or fueler at either end and for admins. Everybody can read the note, and the same
  people can remove it. It belongs to those two exact readings: correcting either, changing
  the driver or adding a drive in between makes it stop applying. The admin Retention tab
  counts the explanations, and the daily clean-up deletes the ones whose earlier reading
  fell out of the window.
- A fuel card whose period holds an unexplained gap says how many kilometres are
  unaccounted for. The split still only counts registered kilometres.

### Car tab: damage reports and the APK date

**Updating from the version with the kilometre check (schema v5).** The first start of
this version upgrades the database once more, to schema v6: two new tables, one for the
damage reports and one for the single APK date. Nothing is changed or removed. The same
rules apply as for the earlier upgrades, with another copy,
`/data/backups/pre-migrate-v5.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full
  copy of the database as it was to `/data/backups/pre-migrate-v5.db`. It is written
  once, not rotated and not deleted by the daily clean-up. It holds password hashes
  like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v5.db`) once you are happy
  with the new version. If it cannot be written (disk full) the app refuses to start
  and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from
  section 11, and start the previous version. Damage reports and the APK date entered
  after the upgrade are lost by a restore, and an older app refuses to open a v6
  database. If you go back and later try the update again, delete `pre-migrate-v5.db`
  first: the app never overwrites an existing copy.
- If you come from an older version than v5, the app upgrades straight to v6 in one
  start and writes only the copy of the version it found.
- The phones pick up the new tab by themselves: the app files are cached under a new
  name (`car-static-v6`), so the old copy is dropped the next time the app is opened
  with a connection. A phone that has not reloaded yet simply shows six tabs until it
  has.

**How it works.**

- **The Car tab** is the seventh tab, between History and Account. On a phone narrower
  than 420 px the tab labels are a little smaller and the current tab is marked by
  colour and the bar above it instead of bold text, so that seven fit (see the README).
- **Damage reports.** Anybody signed in files one: the day it was first noticed (not in
  the future, 2000 or later), who noticed it (the person filing it by default, somebody
  else who is active, or unknown), where on the car (front, rear, left side, right side,
  roof, interior, wheels and tyres, windows, mechanical, other) and a description of up
  to 1000 characters. Everybody sees every report. The person who filed it, or an admin,
  edits and deletes it. **Anybody** can mark one repaired, with the day it was repaired
  (not before it was noticed, not in the future, inside the 6 month window) and an
  optional note of up to 500 characters; a second "repaired" is refused so a stale screen
  cannot overwrite the date. The person who filed it or an admin can reopen it, which
  clears the repaired date and the note.
- **The "who had the car before" line** is worked out on every read and never stored.
  The start of the noticed day (household time zone) goes through the same rule as a
  traffic ticket: the drive log, then a drive that was started and not finished, then a
  confirmed reservation; when none of them covers that moment, the driver of the last
  finished drive that ended before it. The screen words it as information and names its
  basis. If somebody corrects a drive, the line changes on the next read.
- **Everybody else who is active gets one push when a report is filed**, one per device,
  never the person who filed it and never a deactivated person. Nothing is sent when it
  is edited, repaired or deleted, and nothing for the APK. The notification names the
  person, the place and the start of the description, and opens the Car tab. Like all
  pushes it is sent after the answer and cannot delay or fail the save.
- **The APK date.** One date for the one car. Until somebody enters it the tab says
  "not entered yet". Any member can enter or change it (a date in the past is fine: the
  APK may already have run out; at most five years ahead, 2000 or later; 29 February
  exists only in a leap year). The card shows the date, the days left or "expired", and
  who entered it and when. Every change writes one log line (`apk.updated`) with the
  person and the old and new date, and nothing else; there is no history table and no
  reminder.
- **Retention.** An **open damage report is never deleted**, however old, because the
  damage is still on the car. A repaired one is deleted when the day it was repaired is
  before the first day of the 6 month window (so one repaired on that first day is
  still kept: dates are compared as days, which is a little coarser than the times used
  for drives). The admin Retention tab and the `purge` command
  (`docker compose exec app node dist/src/cli.js purge`) count the repaired reports
  deleted, and the tab says when the oldest repaired report was repaired. The APK date
  is never purged.
- **Not covered, on purpose.** No photos of the damage (that needs file storage, size
  limits, backups and a retention rule, so it is a separate decision), no reminder for
  the APK date, no cap on the damage list.
- **Not verified:** real push delivery to phones, the seven tabs on real phones and
  fonts (they were measured at 320 to 390 px in a headless Chromium with the system font
  and with Verdana as a wide stand-in), and the installed app picking up
  `car-static-v6`.

### Frontend redesign (no database change)

The member app and the admin page were redesigned (see [DESIGN.md](DESIGN.md)). Nothing on the server changed: no
migration, no new setting, no new route, no change to the Docker image, the compose file or the Caddyfile, and no
`pre-migrate-v*.db` copy is written for this update. What a phone notices:

- The service worker cache is now `car-static-v8` (it was `car-static-v7`). The first visit after the update fetches the
  new shell (the worker is network first) and the old cache is deleted when the new worker activates. A phone that is
  offline at that moment keeps the old shell until the next visit that has a connection.
- The fonts are the system fonts: there is no font file to serve, no `.woff2` type to configure and no request to a font
  host. The Content-Security-Policy is unchanged.
- The manifest no longer locks the orientation, and its colours (and the icons) have the new paper and ink look. An
  installed app may keep the old icon until it is installed again; that does not affect how it works.
- The theme choice (Systeem, Licht, Donker) and unsent form input are kept in the browser of the phone (`localStorage`,
  keys `car:theme` and `draft:v1:*`). Nothing of that is on the server or in a backup; signing out clears the unsent input.
- A launch with an empty address opens Start (`#/home`); every other address, including every notification, opens what it
  opened before.

**Going back:** deploy the previous image. The previous worker restores `car-static-v7` and drops `car-static-v8` on its
first activation, and the phones fetch the old shell (network first). The two entries in `localStorage` are ignored by the old
app, and the database is untouched, so there is nothing to restore.

**Checklist after the update:** [ ] open the app on a phone: Start shows who has the car; [ ] Boeken is in the bar and
opens the reservation form; [ ] Meer lists Inbox, Historie, Auto and Account; [ ] choose Donker and reload: it stays dark
without a white flash; [ ] open `/admin/` on a computer: four sections in a sidebar.

**Not verified:** the installed app on a real Android or iOS phone, the shell served by Caddy with a real certificate, real
push delivery, a screen reader, and Docker (it runs in CI only).

### Statistics: monthly totals that outlive the 6-month window

**Updating from the version with the Car tab (schema v6).** The first start of this version upgrades the
database once more, to schema v7: two new tables (`stats_months` and `stats_totals`) and nothing else. No
existing table, row or index is changed. The same rules apply as for the earlier upgrades, with another copy,
`/data/backups/pre-migrate-v6.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full copy of the database as it was
  to `/data/backups/pre-migrate-v6.db`, once, not rotated and not deleted by the daily clean-up. It holds password
  hashes like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v6.db`) once you are happy with the new version. If it
  cannot be written (disk full) the app refuses to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from section 11, and start the
  previous version. That loses everything written after the upgrade, **including every stored monthly total**, and
  an older app refuses to open a v7 database. If you go back and later try the update again, delete
  `pre-migrate-v6.db` first: the app never overwrites an existing copy. (Operators who would rather keep the data
  can stop the app, drop the two tables, set `PRAGMA user_version = 6` and delete the meta keys
  `stats_first_month` and `stats_legacy_through`; this guide documents only the restore path.)
- If you come from an older version than v6, the app upgrades straight to v7 in one start and writes only the copy
  of the version it found.
- The phones pick up the new screen by themselves: the app files are cached under a new name
  (`car-static-v9`), so the old copy is dropped the next time the app is opened with a connection.

**What it does.**

- **The Statistics screen** (Drives tab, link *Statistieken*) and the JSON behind it, `GET /api/stats`
  ([STATS-API.md](STATS-API.md)), show the monthly totals of the household and of each person. Everybody signed in
  sees the same numbers; reading them writes nothing.
- **`STATS_RETENTION_MONTHS`** in `.env` (default 24, from 6 to 120, the current month included) says how many
  months of totals are kept. They are **numbers only**: kilometres, euros, litres and counts per person and month,
  with no time of an event, no note, description or reason and no id of a drive, fill-up, ticket or report. Every
  other record keeps the 6-month rule. Lowering the setting deletes the older totals at the next purge; raising it
  restores nothing. After a change run `docker compose up -d` so the app reads it.
- **When a month is stored.** Only the daily purge (at start-up and once a day, or the admin's *Opruiming nu
  uitvoeren* / `purge` command) writes a total, **inside its own transaction and before it deletes anything**. It
  works out every month's numbers before and after its deletes and stores the months that would change, from the
  numbers before. That includes a month that loses none of its own rows (a fill-up whose earlier fill-up is
  deleted gets a shorter period and other shares) and a month that lies wholly before the window. The current month
  is never stored; if a purge changes it, it is flagged *incomplete* on the screen. If storing a total fails the whole
  purge is rolled back (nothing is deleted without its totals), `maintenance.error` with `"step":"purge"` is
  logged and the next 30-minute check tries again.
- **A stored month never changes again.** Correcting a drive, a fill-up or a ticket of a month that is stored does
  not change its totals, and nothing records the correction. This is the price of keeping the numbers when the
  records are gone. A changed `HOUSEHOLD_TZ` re-cuts the live months but not the stored ones.
- **First deploy on existing data.** Nothing is back-filled and nothing is invented. At the first purge after the
  upgrade the app writes two keys (`stats_first_month`: the month of the oldest account, and, only when that account
  is older than the window, `stats_legacy_through`). A database that is **older than the window** has months that
  earlier purges already cut short: the month the cutoff falls in, and the months up to the oldest fill-up that is
  left (its period reaches back into what was deleted). Those are stored once from the rows that remain and flagged
  **incomplete**; a month before that with nothing in it is **unknown**, not zero. A database **younger than the
  window** flags nothing, stores nothing until a purge changes a month, and a quiet month reads zero. Whether
  the live database is old enough to be affected has not been checked (it is inferred from the dates of the first
  runs): the admin Retention tab shows the oldest stored total after the first purge.
- **Backups and the admin page.** The totals are in the database, so in every backup. The admin Retention tab shows
  how many totals are stored, the oldest one and, in the last purge, how many months were stored and dropped; the `purge`
  command prints the same in its sentence.
- **A failing purge no longer stops the daily backup.** Before this version a purge that threw also skipped the
  backup of that day. Now the backup is still written (once per day), the day stays unmarked, and the purge is tried
  again every 30 minutes.

**Checklist after the update:** [ ] `docker compose exec app ls -l /data/backups` lists `pre-migrate-v6.db`;
[ ] Drives > *Statistieken* opens and shows charts (a young database shows "onbekend" months before the household
started); [ ] the admin Retention tab shows *Oudste vastgelegde maandtotaal* ("–" until the first purge stores one);
[ ] `docker compose logs app | grep retention.stats` shows, after the first purge, which months were stored and which
were incomplete (month keys only).

**Not verified:** a real droplet, the live database (the first-deploy rule is tested on synthetic files only), real
phones and a screen reader, the charts in Safari and Firefox (a headless Chromium only), and the time on the
smallest droplet. A test times a household of about 3,000 drives, 150 fill-ups, 60 tickets and 40 damage reports:
about 0.12 s to work out all months and about 0.10 s for the request on a development machine (the budget in the test
is 1.5 s), and the purge works the months out twice.

### Access tokens and the calendar feed

**Updating from the version with the statistics (schema v7).** The first start of this version upgrades the
database once more, to schema v8: two new tables (`api_tokens` and `calendar_feeds`), one index, and nothing else.
No existing table, row or index is changed. The same rules apply as for the earlier upgrades, with another copy,
`/data/backups/pre-migrate-v7.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full copy of the database as it was
  to `/data/backups/pre-migrate-v7.db`, once, not rotated and not deleted by the daily clean-up. It holds password
  hashes like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v7.db`) once you are happy with the new version. If it
  cannot be written (disk full) the app refuses to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from section 11, and start the
  previous version. That loses everything written after the upgrade, **including every access token and calendar
  link**, and an older app refuses to open a v8 database. If you go back and later try the update again, delete
  `pre-migrate-v7.db` first: the app never overwrites an existing copy.
- If you come from an older version than v7, the app upgrades straight to v8 in one start and writes only the copy
  of the version it found.
- The phones pick up the new Account cards by themselves: the app files are cached under a new name
  (`car-static-v11`), so the old copy is dropped the next time the app is opened with a connection.

**What it does** (the contract is in [API.md](API.md)).

- **Access tokens** (Account page, card *Toegangstokens*). A person makes up to 5 tokens for their own tools (a
  Google script, a home-automation system). A token is shown once; the database keeps only its SHA-256 digest. It
  works on four read-only `GET` routes under `/api/v1/` (`status`, `reservations`, `stats`, `me`) with
  `Authorization: Bearer <token>`, acts as its owner and always as a member (also for an admin), and shows nothing the
  app does not show that person. A session cookie does not work on `/api/v1/` and a token works nowhere else. An
  admin sees every token (never its secret) in the admin page, Users tab, and can revoke any. A token ends when its
  owner is deactivated, when an admin resets their password (also with the `reset-password` command), and when it
  is revoked; the owner changing their own password does not end it.
- **The calendar feed** (Account page, card *Agenda-abonnement*). Each person can make one private `.ics` address
  to subscribe a calendar app to: all confirmed reservations of the 6-month window, and their own waiting
  suggestions as tentative. No notes. Making a new link kills the old one at once; turning it off or deactivating the
  person deletes it.
- **Limits, in memory** (they reset when the app restarts, like the login limiter): a token may make 60 requests a
  minute; a client address may fail 30 times in 15 minutes against the token API, and 30 times against the feed
  (counted separately from each other and from the login, so a stale calendar address that something keeps
  polling cannot lock a token or a login out). Failures are counted per IPv6 /64, or per IPv4 address, as behind the
  proxy the app sees it (section 6: the DNS record must be **DNS only**).
- **Logs.** The app logs ids and client addresses, never a token, a digest, a token name or the feed secret; the
  request path is logged as `/api/calendar/[redacted]`. Watch for `token.auth_failed`, `token.rate_limited`,
  `calendar.miss` and `calendar.rate_limited` lines (a client address, or for one busy token its id). A `token.last_used_failed` line (a token id)
  means the "last used" time of a token could not be written, for example while another process held the database
  locked; the request itself was answered normally. `user.updated` and `user.password_reset` lines carry
  `tokensRevoked`, the number of access tokens that a deactivation or a password reset ended.
- **Caddy.** The Caddyfile has a global log filter that replaces the secret part of `/api/calendar/<secret>.ics` in
  every request address Caddy logs (also `/api//calendar//...`, which the app accepts too). **Caddy writes no
  access log today** (the site block has no `log` directive); its default logger writes errors, for example when
  the app is down, and those lines name the request address. If you ever add a `log` directive to the site block,
  give it the same `request>uri` filter, or the secret will be in the access log. An access token travels in the
  `Authorization` header, which Caddy logs as `REDACTED` unless the global `servers` option `log_credentials` is
  switched on; the Caddyfile does not switch it on and a test fails if it ever does, so do not add it.
  `caddy validate` runs in the CI Docker job and checks the syntax; nobody has watched a running Caddy write a
  redacted line.
- **Backups.** A backup now holds the token digests and **the feed secrets in plain text** (a feed address is its own
  secret, so the app must keep it readable to show it again). Treat every backup, every `pre-migrate-*.db` copy and
  every off-site copy like a password file. **A restore brings back the tokens and links the backup was taken with**,
  including ones revoked or replaced since: after restoring an old backup, revoke tokens in the admin Users tab and
  have people press *Nieuwe link maken* wherever a token or link should no longer work.
- **Use `https://` addresses only** for the feed. A `webcal://` address is fetched over plain `http://` first by many
  clients, which would send the secret before the redirect.

**Checklist after the update:** [ ] `docker compose exec app ls -l /data/backups` lists `pre-migrate-v7.db`;
[ ] Account > *Toegangstokens*: make a token, call
`curl -sS -H "Authorization: Bearer $TOKEN" https://fiesta-reserveringen.lalutir.com/api/v1/status` and see JSON;
revoke the token and the same call answers `401`; [ ] Account > *Agendalink maken* gives an `https://` address
that returns a calendar file when opened; *Nieuwe link maken* makes the first address answer `404`;
[ ] `docker compose logs app | grep calendar` shows only `[redacted]` paths, never a secret; [ ] if you use Docker
logs of Caddy: `docker compose logs caddy` never shows a `/api/calendar/` address with a 43-character tail.

**Not verified:** real calendar apps (how often Google, Apple and Outlook refresh, and that they accept the feed),
Home Assistant and Google Apps Script (the examples in [API.md](API.md) were never run), real phones and a screen
reader on the new cards, a running Caddy writing redacted lines, Docker and the live database (the upgrade is tested
on synthetic v7 files and a v7 backup).

### Feedback to GitHub (no database change)

**Updating from the version with access tokens and the calendar feed.** There is no migration: the schema stays
at v8, no `pre-migrate` copy is written, and a backup holds nothing of this. The feature is **off** until you fill in
two settings. Everything below is about switching it on.

What it does: **Meer > Feedback** lets any signed-in person choose *Bug* or *Idee*, type a title (3 to 120
characters) and a description (up to 5000), and press *Versturen*. While they wait, the server creates an **issue in
your repository, under your account**, with the title `{display name} - {title}`, the label `bug` or `enhancement`
plus `via-app`, and a body with the description and a small context block (type, display name, app version, screen,
browser and system family, UTC time; never an e-mail address, user name, IP address, session or raw user agent). The
person gets a thank-you with a link. Nothing is stored in the app: not the text, not the issue number.

**1. Create the label first.** In the repository: *Issues > Labels > New label*, name `via-app`. `bug` and
`enhancement` exist in a new repository; the app never creates a label. What GitHub does with an issue that names a
label that does not exist was **not verified** (its documentation does not say), so make it before the first report.

**2. Create a fine-grained token** (GitHub: *Settings > Developer settings > Personal access tokens > Fine-grained
tokens > Generate new token*):

- *Resource owner*: your account (or the organisation that owns the repository).
- *Repository access*: **Only select repositories**, and pick **this repository only**.
- *Repository permissions*: **Issues: Read and write**. Nothing else (GitHub adds Metadata: Read-only by itself).
- *Expiration*: set one, and keep it short (90 days, say). The token stops working that day: put the date in a
  calendar now. A token without an expiry is a standing key to your repository for as long as the droplet exists.

**3. Put both in `.env` on the droplet and recreate the container:**

```bash
# in the folder with docker-compose.yml; edit with nano .env
GITHUB_REPO=your-account/your-repository
GITHUB_TOKEN=github_pat_...
docker compose up -d        # recreates the container, so the new .env is read (a plain restart is not enough)
```

Never paste the token into chat, a commit, an issue or a screenshot, and do not `cat .env`, `docker inspect` or
`docker compose config` (without `--quiet`) in a shared screen: they print it too. Exactly
one of the two set is a start-up error (the container stops and `docker compose logs app` says which variable is
missing, never its value; until you fix it the container keeps restarting and the site shows an error, so read
`docker compose logs --tail 20 app` right after `docker compose up -d`); `GITHUB_REPO` must be written `owner/name`.
To check what the container got without
printing the token: `docker compose exec app printenv GITHUB_REPO`.

**4. Check the link.** Admin page > **Retention** tab > **Controleer GitHub-koppeling**. It makes one *read* of the
repository (never an issue) and says *works*, *token refused*, *repository not found* or *not reachable*, whether
the repository is public or private, and, when GitHub reports it, the day the token expires. A read **cannot prove
that the token may write issues** (Issues: Read and write); that shows at the first real report. So send one yourself
(*Feedback*, type *Bug*, title `Test`) and close the issue afterwards. The check is limited to 6 an admin in 5 minutes.

**When the token expires or is revoked.** People see *"De koppeling met GitHub is niet meer geldig. Vraag een admin
die te vernieuwen"* and keep their text in the form. `docker compose logs app | grep feedback.failed` shows lines like
`{"event":"feedback.failed","kind":"bug","reason":"feedback_github_denied","status":401}` (the status and a code, never
GitHub's own text or what was typed; an extra `error` field with the name of an error, never its message, would mean a defect in the app and not an answer of GitHub), and the admin check says *token refused*. Make a new token (step 2), replace
`GITHUB_TOKEN` in `.env`, `docker compose up -d`, and revoke the old one on GitHub.

**This repository is public, so what people type is public.** The display name of the person (not their user name)
is in the issue title, and the title and description are readable by everybody. The form says so before it is sent
(*"kunnen voor iedereen zichtbaar zijn"*), and tells people not to put passwords or personal data in it. If that is
not acceptable for your household, use a private repository (next paragraph).

**Moving to a private repository is configuration only:** change `GITHUB_REPO` (and give the token access to that
repository, step 2) in `.env` and run `docker compose up -d`. Nothing in the app changes: the notice before sending
is worded so that it stays true, and the admin check shows *privé*. The link that people get after sending then opens
only for people with access to that repository (anybody else sees a 404 page on GitHub). A private repository that the
token cannot see is answered by GitHub with 404, so the check reports *repository not found* for it too.

**Limits, all in the memory of the one app process** (they start again at zero after a restart, and two app
containers would each have their own): 5 sends per person per hour (a send that failed at GitHub counts; a form that
was refused or a repeat does not), 30 per day for the household, and the same person sending the same type, title and
description within 10 minutes gets the first issue back instead of a second one (`duplicate`). A person over a limit
sees a Dutch sentence and nothing is sent.

**The name `GITHUB_TOKEN` is also what the GitHub CLI and Codespaces export.** The container reads it from `.env` (via
`env_file`), not from your shell. But `npm run dev` and `npm run cli` read the process environment: an exported
`GITHUB_TOKEN` without `GITHUB_REPO` stops them with *GitHub feedback needs GITHUB_TOKEN and GITHUB_REPO together*.
Unset it in that shell (`unset GITHUB_TOKEN`) or set both. The smoke test and the browser suite clear all of
`GITHUB_TOKEN`, `GITHUB_REPO` and `GITHUB_API_BASE_URL` themselves, so they never use yours, and no workflow in CI has
a secret for this. (`GITHUB_API_BASE_URL` is a test-only setting that accepts only `https://api.github.com` or plain
`http` on this machine; do not set it in `.env`.)

**What the tests did and did not do.** The code talks to GitHub only through one function that the tests replace;
the smoke test and the browser suite run against a stand-in on `127.0.0.1` (`scripts/github-stand-in.mjs`) with a made-up
token. No real issue was ever created.

**Not verified** (nothing here ran against the real GitHub): that your real token creates an issue and what the
issue looks like on GitHub; what GitHub does with a label that does not exist; whether a title that contains something
that looks like a reference is shown as a link (the app refuses titles with `@name`, `#123` or `GH-123` so it never
has to find out); whether and in which format GitHub sends the token's expiry date (the app shows it only when the
header is there and parses); whether an inaccessible private repository is answered 404 or 401; whether GitHub's own
(secondary) rate limits stop an issue now and then (the app answers *wait a moment*); and how this looks and feels on
a real phone and with a screen reader.

### Bug reports from errors (no database change)

**Updating from the version with feedback to GitHub.** There is no migration: the schema stays at v10, no `pre-migrate`
copy is written, and a backup holds nothing of this (the trail of steps lives in the browser's session and the server
ring in memory). The feature rides on the GitHub link of the previous subsection: it needs `GITHUB_TOKEN` and
`GITHUB_REPO`, and it has one extra setting, `ERROR_REPORTS` (`on` by default, `off` is a silent kill switch). Without the
GitHub link, or with `ERROR_REPORTS=off`, nothing is offered, the browser keeps no trail of steps and
`POST /api/feedback/error` answers `503` (`error_report_not_configured`). A value that is neither on nor off is a start-up
error that never prints the value.

What it does: when something goes wrong in the app that is probably a bug, the app offers the sheet *Er ging iets mis*.
It shows what will be sent, and *Melden* makes an issue in your repository under your account. Offered: an uncaught error
or an unhandled failed task with a place in the app's own code, a screen the shell could not draw, an answer of the
server with status 500, 501 or 507, and a successful answer that is not the JSON the app expects. An API failure counts
only when the answer carries the app server's own `X-Request-Id`: an error page from a proxy or a captive portal has
none, so it is never mistaken for a bug. Not offered, never: 400, 401, 403, 404, 409, 422 and 429, being offline, a
request that was aborted, browser noise (`ResizeObserver`, a cross-origin `Script error.`, browser extensions), and
anything the app already explains in a Dutch sentence. 502, 503 and 504 only appear in the person's steps.

**1. Create the label `auto-report` first** (*Issues > Labels > New label*), next to `via-app`. Every report carries
`bug`, `via-app` and `auto-report`; the app never creates a label, and what GitHub does with an issue that names a label that
does not exist was **not verified**. The `auto-report` label is also how the app finds an issue again after a restart.

**2. What you see as the owner.** An issue titled `{display name} - {generated title}`, for example
`Anna - Fout op Ritten: POST /api/usage gaf 500`, built only from fixed words, the name of the error, a file of the
app, the screen and the status. The body has English headings: *What happened*, *Steps before the error* (numbered, with
how many seconds before the error), *Technical details* (kind, the error without anything typed, up to 8 frames of the
app's own code, the request id, the status and, for a server error, what the server itself recorded about that same call),
*Context* (app version, screen, browser and system family, size of the screen as phone, tablet or computer, installed or
in a tab, online, the service worker's cache name, UTC time, how often it was seen) and *Reporter note* (what the person
typed, if anything). Everything that is not a fixed line is inside a code fence, so nothing in it can mention
anybody, link, show an image or break out. The first line is a marker `<!-- error-fingerprint: 0123456789abcdef -->` made
by the server from the kind of error, its normalised message, the first frame of the app (without line numbers), the
route and the status.

**3. The same bug twice.** The first report makes the issue. The same fingerprint from another person adds exactly one
comment to the open issue (who, when, their steps, the app version); the same person again within 24 hours changes nothing
and uses no limit. If the matching issue is closed the app makes a new one that says *Previously reported as #N
(closed)* and later reports comment on the new one. After a restart the app reads the first 100 issues with the label
`auto-report` once, trusts only the marker, the number and the open or closed state, and **never creates an issue
blind**: when that read fails the report fails (the person can try again) and nothing is created. The first 100 limit means
that an older issue can be missed after a restart and reported again; close what you have fixed. The list is read again by
the report that follows a creation whose answer was lost (no answer, a 5xx, an answer that was not the issue): GitHub may
have made the issue anyway, and the marker then turns the retry into a comment instead of a second public issue. A clear
refusal (a 4xx) made nothing and does not trigger that second read. A comment whose answer was lost cannot be checked this
way, so a retry can add a second comment.

**4. What is collected, and what never.** The person's steps are at most 30 and at most 10 minutes old, kept in the
browser's session (one tab, cleared at sign-out, mirrored to `sessionStorage` only while reports are on) and sent only
when a report is made: screen names (the screen and the `view` and `date` of an agenda, nothing else of the address),
what was tapped only when the button has a fixed text of the app (never a name, note or amount; any other control is
recorded as its role and screen), the name of a field that changed (never its value), sheets that opened and closed, the
method, path without query, status, request id and duration of the app's own server calls, online or offline, a script
that the content security policy blocked, and an update of the service worker. **Never:** anything typed or chosen in a
field, a password field (it leaves no step at all), notes, other people's names, amounts, odometer readings, tokens, the
secret calendar link, cookies, headers, the content of requests and answers, and screenshots. The server does not trust the
browser for this: it checks the shape and the size (16 KB), removes control, bidirectional and invisible characters,
redacts again and rebuilds the text itself. The sheet tells the person that the report is public and puts their name on it.

**5. Each person chooses, per device.** On the Account page, *Fouten melden*: *Vraag eerst* (the default: the sheet),
*Automatisch melden* (no sheet: the app reports and shows a message with the link; if it fails nothing is shown and it
does not try again) or *Nooit*. The choice is stored in that browser only, so there is no household-wide default: to make your own
phone automatic, press *Automatisch melden* there. The sheet is offered at most 3 times per visit, the same problem at most
once in 10 minutes, never while another sheet is open and never when signed out; the shell's error screen gets a button
*Meld dit probleem* for the same errors. Bearer tokens cannot send a report.

**Limits, all in memory** (they start at zero after a restart, and two app containers would each have their own): 3
reports per person per hour, 10 per person per day, 20 per day for the household, each answered with a Dutch 429 and
`Retry-After` and no call to GitHub; they are separate from the feedback limits. A report that failed at GitHub counts, a repeat
does not. The server keeps a ring of the last 200 server-side errors for one hour (request id, user, route, status, the
name of the error and a redacted message of at most 200 characters, up to 8 frames of the app; never a body or a value) and
attaches the record to a report only for the person whose call it was.

**Logs.** `docker compose logs app | grep error_report` shows `error_report.created`, `error_report.commented`,
`error_report.duplicate`, `error_report.rate_limited` and `error_report.failed` (with a reason code and the status,
never GitHub's text, what was typed or the token). For a report of a failed request they carry `reportedRid`, the request id
of that request (it is also in the issue, as *Request id*): `docker compose logs app | grep <that id>` finds the `error` line
with the stack of the same request. A server-side failure while keeping the record of an error is logged as
`error_ring.failed` (the name of the error only) and never changes the answer of the request.

**Not verified** (nothing here ran against the real GitHub or a real phone): that a real token creates the issue and the
comment, and what the issue looks like on GitHub; real iOS Safari error events; and the real false-positive rate.

### Standing reservations (schema v9)

**Updating from the version with the feedback link or the access tokens (schema v8).** The first start of this
version upgrades the database once more, to schema v9: two new tables (`reservation_series` and
`reservation_series_skips`), three new columns on `reservations` (`series_id`, `series_date`, `series_edited`) and
two indexes. Nothing is rewritten and nothing is back-filled: every reservation that exists keeps being a one-off
reservation, and nobody has a series until they make one. The same rules apply as for the earlier upgrades, with
another copy, `/data/backups/pre-migrate-v8.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full copy of the database as it was
  to `/data/backups/pre-migrate-v8.db`, once, not rotated and not deleted by the daily clean-up. It holds password
  hashes, token digests and calendar secrets like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v8.db`) once you are happy with the new version. If it
  cannot be written (disk full) the app refuses to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from section 11, and start the
  previous version. That loses everything written after the upgrade, including every standing reservation and every
  reservation made from one, and an older app refuses to open a v9 database. If you go back and later try the update
  again, delete `pre-migrate-v8.db` first: the app never overwrites an existing copy.
- If you come from an older version than v8, the app upgrades straight to v9 in one start and writes only the copy
  of the version it found.
- The phones pick up the new screens by themselves: the app files are cached under a new name (`car-static-v12`).

**What it does.** A member makes a weekly rule (weekdays, every 1 to 4 weeks, a start and an end time, a first date,
an end date or none) for themselves, on the *Boeken* screen (*Wekelijks*) or under *Vaste reserveringen*. The app turns
the rule into ordinary confirmed reservations, only inside the 6-month window, and books more as the window moves:
when the series is made, at every start-up of the app and every 30 minutes (the same timer that runs the daily
clean-up and backup, without waiting for its day). Everything that works for a reservation works for these: the
overlap rule, the kilometre registration and its pending list, reminders, tickets, fuel, statistics and the calendar
feed.

- **Guard rails**, all in one table in `src/series-rule.ts` (a constant, not a setting): at most 3 active series per person, every 1 to 4
  weeks, a reservation of less than 24 hours on the wall clock, and a rule must not overlap another active series'
  rule within the next 12 months.
- **A date that is taken** (another reservation is already there) is skipped for good and recorded, so the next top-up
  does not try again. A date that somebody cancelled is skipped for good too.
- **Times are wall-clock times** in the household time zone: 10:00 stays 10:00 after the clocks change. A time that
  does not exist (the hour skipped in spring) is moved forward; a time that happens twice (autumn) takes the first.
  A date whose end would not come after its start is recorded as skipped and never booked.
- **Retention.** The reservations of a series are purged by their end like any reservation. Skip records older than
  the window start are purged, and so is an ended series that nothing references any more. A series without an end
  date is never purged. The admin Retention tab and `npm run cli -- purge` show the two new counts.
- **Deactivating a person** stops their series from today in the same transaction: every future reservation of a
  series is cancelled (also an individually changed one, unless a drive is linked to it) and nothing is booked for them
  any more. History stays. Reactivating the person does **not** bring the series back: they make a new one. Their
  other future one-off reservations stay as they are (as before).
- **Pushes.** When an admin changes or stops somebody's series, that person gets exactly one notification (a change that
  saves what is already there tells nobody). When a top-up finds a date that is taken, the holder gets one notification
  per series per run. Both are in the Dutch text module and are switched off with `PUSH_ENABLED=false` like the others.
- **A change from a date on never double-books.** A date whose new time is taken keeps its current booking and the preview
  lists it as a conflict. That also holds when what is in the way is another date of the same series that stays where it is
  (a shift to a night slot that runs into the next morning's old slot): which dates really move is settled first, and only
  then is anything written, so no two confirmed reservations overlap afterwards.

**Checklist after the update:** [ ] `docker compose exec app ls -l /data/backups` lists `pre-migrate-v8.db`;
[ ] *Boeken* > *Wekelijks*: pick a weekday, see the preview, make the series; the dates show in the Agenda with a repeat
mark; [ ] *Vaste reserveringen* lists it and *Serie stoppen* removes the future dates.

**Not verified:** real phones and a screen reader on the new screens, real push delivery of the two new
notifications, Docker, Caddy, and the live database (the upgrade is tested on synthetic v8 files and a v8 backup).

### Claims on standing reservations (schema v10)

**Updating from the version with standing reservations (schema v9).** The first start of this version upgrades the
database once more, to schema v10: one new nullable column on `reservations` (`claim_holder_id`, with a check that keeps it to a reservation
the person made for themselves, naming somebody else and never part of a series) and one partial index. No table is added, nothing is rewritten
and nothing is back-filled: every reservation that exists keeps `claim_holder_id` empty, and nobody has a claim until
they ask for one. The same rules apply as for the earlier upgrades, with another copy, `/data/backups/pre-migrate-v9.db`:

- Take a backup first (section 12). Right before the upgrade the app writes a full copy of the database as it was
  to `/data/backups/pre-migrate-v9.db`, once, not rotated and not deleted by the daily clean-up. It holds password
  hashes, token digests and calendar secrets like every backup, so treat it as a secret and delete it
  (`docker compose exec app rm /data/backups/pre-migrate-v9.db`) once you are happy with the new version. If it
  cannot be written (disk full) the app refuses to start and the database is left untouched.
- **Going back:** stop the app, restore that file with the restore command from section 11, and start the
  previous version. That loses everything written after the upgrade: every claim, and the occurrences that approving a
  claim deleted (with the record that the date was released), so the holder would have to book those dates again by hand.
  An older app refuses to open a v10 database. If you go back and later try the update again, delete
  `pre-migrate-v9.db` first: the app never overwrites an existing copy.
- If you come from an older version than v9, the app upgrades straight to v10 in one start and writes only the copy
  of the version it found.
- The phones pick up the new screens by themselves: the app files are cached under a new name (`car-static-v13`).
  A phone that has not reloaded yet cannot offer the request; it keeps showing the plain "that time is taken" message.

**What it does.** When a member's own slot collides with nothing but dates of one other person's standing reservation (none
of them started, none with a drive registered), the "that time is taken" answer carries an offer, and the form shows
*Vraag <naam> om akkoord*. Asking makes a **pending reservation of the person who asks** that names the holder: it blocks
nothing. The holder sees it in the Inbox (*Aanvragen voor je vaste reserveringen*), and the person who asked sees it under
*Jouw aanvragen*.

- **Approving releases the whole occurrence.** In one transaction the app checks everything again (the claim is still
  pending and has not started, the person who asked is still active, every reservation in the slot is an unstarted,
  drive-free occurrence of that holder's series and nothing else is there), then **deletes each touched occurrence and
  records the date as *released*** in `reservation_series_skips`, with the person who answered. A released date is never
  booked again: not by the top-up, not by *Deze en alle volgende*, not by a later top-up. The claim becomes a confirmed
  reservation of the person who asked. An occurrence is not shortened or split: if the request was for two hours of a
  six-hour date, the whole date goes. Shortening or splitting is a decision for later.
- **A claim confirms itself when the slot becomes free**, whoever frees it: the holder cancels or moves the date, a
  *Deze en alle volgende* or *Serie stoppen* removes it, the holder is deactivated, or another claim on the same slot is
  approved. One function does this inside the transaction of every change that can free a slot, oldest claim first, so
  one freed slot confirms exactly one claim. The person who asked is told, and the app writes one `claim.settled` log
  line (the claim, the person who asked, the holder and the person who made the change, ids only), the only trace of why
  a claim changed when nobody answered it. An answer is logged as `reservation.approved` or `reservation.declined` with
  `claim: true` (and, when approving, the number of dates released).
- **Who answers.** Only the holder; an admin only when the holder is no longer active (from the admin *Reserveringen*
  table, the admin's own Inbox does not list it). Never the person who asked. The person who asked (or an admin) can
  withdraw it. A claim whose start has passed has lapsed: it reads as expired, drops out of the Inbox, and nobody is told.
- **Limits.** At most 5 open claims per person (a constant in `src/series-rule.ts`, next to the series limits),
  and no two open claims of one person with overlapping times. Two different people may each ask for the same slot; once
  one is approved the other stays pending, is shown as no longer possible, and the holder can decline it.
- **Retention.** A claim is a reservation row and is purged by its end like any other; a released date is purged like any
  skip record, by its date. There is no new counter in the purge result, the CLI line or the admin Retention tab. The admin
  *Reserveringen* tab lists the released dates (which date of whose series, who released it, when).
- **Pushes**, in the Dutch text module and switched off with `PUSH_ENABLED=false` like the others: the holder gets one
  push per claim (however many dates it touches), the person who asked hears when it is approved, declined or confirmed
  by itself, and the holder (and the person who asked, when an admin did it) hears when it is withdrawn. Never the person
  who did it. A lapsing claim sends nothing.
- **Unchanged:** a collision with a one-off reservation, with dates of two holders, with the person's own series, with a
  started occurrence or with one that has a drive stays the plain "that time is taken" answer. The token API and the
  calendar feed show no claim data to anyone but the person who asked (the feed lists her own waiting claim as tentative).

**Checklist after the update:** [ ] `docker compose exec app ls -l /data/backups` lists `pre-migrate-v9.db`;
[ ] two members: one has a standing reservation, the other tries to book a time inside it, taps *Vraag <naam> om akkoord*,
and the holder sees it in the Inbox and approves; the date is gone from the series and does not come back at the next
start-up.

**Not verified:** real phones and a screen reader on the new screens, real push delivery of the three new notifications,
Docker, Caddy, and the live database (the upgrade is tested on synthetic v9 files and a v9 backup).

### Switching things off

- Reminders and every other push (a new fill-up, and everything somebody else does on your behalf):
  `PUSH_ENABLED=false` in `.env`, then `docker compose up -d`.
- Tikkie: empty the three variables.
- Feedback to GitHub: empty `GITHUB_TOKEN` and `GITHUB_REPO` in `.env`, then `docker compose up -d`; the row under Meer
  disappears and nothing is sent. Then revoke the token on GitHub.
- Bug reports from errors: `ERROR_REPORTS=off` in `.env`, then `docker compose up -d`; nothing is offered or recorded in the
  browser any more (the feedback form stays). Each person can also choose *Nooit* on the Account page, for that device.
- Access tokens and calendar links have no global switch: revoke the tokens in the admin Users tab and have each
  person press *Link uitzetten* (a follow-up would be one setting that switches both off).
- Nothing else needs a rollback; fuel costs, drafts, traffic tickets, the kilometre check and the Car tab are simply not used
  (the check has no switch: it shows findings and changes nothing).
