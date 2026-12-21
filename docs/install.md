# Installing Basalt

Basalt is a self-hosted Postgres dashboard. This guide covers milestone M1: the dashboard, one Postgres container per enabled major version, and Caddy for HTTPS.

## What you need

- A VPS with Docker and the Docker Compose plugin.
- A domain whose DNS **A record** points at the VPS, with ports 80 and 443 open (Caddy gets the certificate on its own).
  - Add an A record only, **no AAAA record**: Caddy is published on IPv4 only, because IPv6 connections would all look like one client to the login throttle.
  - Don't put a proxying CDN in front of the domain: every visitor would look like the CDN, and one throttle would cover them all.
  - Docker must be the normal (rootful) install. Rootless Docker's port forwarding hides client addresses.

## Install

1. Clone the repo on the VPS, for example into `/opt/basalt`, and `cd /opt/basalt/deploy`.
2. Run `bash init.sh`. It creates `deploy/.env` from `.env.example`, fills the three empty secrets (`BASALT_SECRET_KEY`, `BASALT_PG_ADMIN_PASSWORD`, `BASALT_SETUP_TOKEN`), creates the Docker network `basalt_net`, and prints the setup token. It never overwrites a value that is already set, so you can run it again safely.
3. Edit `deploy/.env`: set `BASALT_DOMAIN` and `BASALT_PUBLIC_ORIGIN` (`https://` plus the same domain, no trailing slash). Check the Postgres versions (see below).
4. Run `docker compose up -d --build`. The first build takes a few minutes.
5. Open `https://<your domain>`. Enter the setup token, then create the admin account (a password of at least 12 characters) and enrol 2FA by scanning the QR code with an authenticator app.
6. Save the **recovery kit** (next section), tick "I saved it", and finish setup.

Later milestones add backup storage, project creation and connecting existing Postgres servers.

## Save the recovery kit

The kit is `BASALT_SECRET_KEY`. Setup shows it with a copy button and will not finish until you confirm you saved it.

- Put it **off the VPS**, for example in a password manager.
- It also lives in `deploy/.env`, but a lost VPS takes that copy with it.
- Without it, the stored 2FA secrets (and, in later milestones, project passwords) cannot be decrypted. Every secret would have to be reset from the dashboard.
- Also store the 10 one-time recovery codes the setup page shows. Each works once, in place of a 6-digit code.

## Choose Postgres versions

`deploy/.env` has three lines that work together:

```
BASALT_PG_VERSIONS=17,18
BASALT_PG_PRIMARY_VERSION=18
COMPOSE_PROFILES=pg17,pg18
```

- `BASALT_PG_VERSIONS`: the majors Basalt manages. Compose defines 17, 18 and 19.
- `BASALT_PG_PRIMARY_VERSION`: the server that holds Basalt's own `basalt` database. Pick it at install and keep it.
- `COMPOSE_PROFILES`: which containers Compose starts. It **must list `pg<major>` for every version in `BASALT_PG_VERSIONS`**, or Basalt waits for a server that never starts.

To turn on another version, add it to both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES` (for example `18,19` and `pg18,pg19`), then run `docker compose up -d`. The Settings page prints the exact lines. The dashboard never starts containers itself.

Each version has its own volume (`pg<major>_data`). Removing a version from `COMPOSE_PROFILES` does not stop a container that is already running. To turn one off, run `docker compose stop basalt-pg<major>`; the data stays in the volume.

## Networking

- **Postgres is not exposed outside Docker in M1.** No Postgres port is published on the host. Port publishing, `pg_hba` rules and TLS arrive in M2.
- Apps on the same VPS reach Postgres by joining the external Docker network `basalt_net` and connecting to `basalt-pg<major>:5432`. `init.sh` creates the network.
- The dashboard is reachable **only through Caddy**. `basalt-app` sits on two project networks: `internal` (shared with the Postgres containers) and `edge` (shared with Caddy). It is deliberately not on `basalt_net`, so your own app containers cannot reach port 8080 directly. They could otherwise spoof `X-Forwarded-For` and get around the login throttle. Basalt trusts exactly one proxy hop: Caddy.
- Basalt never mounts the Docker socket.

## Locked out?

Lost your password or authenticator? `reset-admin` removes the admin account so first-run setup can be repeated (you enter the setup token from `deploy/.env` again and enrol a new password and 2FA):

```
docker compose exec basalt-app basalt reset-admin
```

Locked out by too many wrong attempts? The login throttle lives in memory, so `docker compose restart basalt-app` clears it.

## Upgrade

```
git pull
docker compose up -d --build
```

Database migrations run on start. Minor Postgres releases arrive by bumping the pinned image tags in `deploy/docker-compose.yml`. Moving data to a newer Postgres major is a backup followed by a restore into that version's server.
