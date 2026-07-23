# Meridian Scanner

Meridian is a server-side Binance USD-M perpetual market scanner. The public
website is served by the `web` service; a separate `scanner` service runs the
engine continuously, even when no visitor has the website open.

## Services

- `web` — Express website, authentication, API and server-sent events.
- `scanner` — Playwright-owned scanner engine and shared SQLite snapshots.
- Persistent data — `/opt/meridian/data` on the VPS. It contains `scanner.db`
  and `users.json`; it is intentionally excluded from Git.

## VPS deployment

Requirements: Ubuntu VPS, Docker Engine with Docker Compose v2, a domain
reverse-proxied to `127.0.0.1:3000`, and a private `.env` file.

```bash
cd /opt/meridian
git pull
docker compose build
docker compose up -d --force-recreate
curl http://127.0.0.1:3000/api/scanner/status
```

The expected steady state is `poolSize: 400`, non-empty `lastRun` timestamps
for `15m`, `1h` and `4h`, and `state: "running"`. A new deployment may remain
`initializing` for several minutes while it primes candles and levels.

## Environment

Create `/opt/meridian/.env` from `.env.example`. Never commit this file.

Required for authentication:

```text
APP_ORIGIN=https://meridianscanner.com
AUTH_SECRET=<long random secret>
```

Optional Google OAuth values:

```text
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

Google OAuth redirect URI:

```text
https://meridianscanner.com/auth/google/callback
```

Optional Telegram delivery:

```text
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

## Health and diagnostics

```bash
docker compose ps
docker compose logs --tail 100 scanner
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/api/scanner/status
```

The scanner keeps a lease in SQLite so only one worker can own the engine. It
also has a snapshot watchdog, bounded upstream request timeouts and Docker
restart policies. Browser pages only display server data; they never run the
400-market scanner.

## Backups

GitHub does not contain live alerts, users, or scanner history. Back up
`/opt/meridian/data` every day to storage outside the VPS. A VPS rebuild or a
missed-payment cancellation can otherwise permanently remove that data.

Before any destructive maintenance, stop the stack and make a dated archive:

```bash
cd /opt/meridian
docker compose stop
tar -czf /root/meridian-data-$(date +%F).tar.gz data
docker compose up -d
```

For daily production backups, copy the archive to a separate provider (for
example an encrypted object-storage bucket). Do not upload `.env`, `users.json`
or database files to a public GitHub repository.
