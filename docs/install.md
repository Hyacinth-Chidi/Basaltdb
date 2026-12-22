# Installing Basalt

Basalt is a self-hosted Postgres dashboard. This guide covers milestones M1 and M2: the dashboard, one Postgres container per enabled major version, Caddy for HTTPS, and projects (a database and user per app) with their access rules and an audit log.

## What you need

- A VPS with Docker and the Docker Compose plugin.
- A domain whose DNS **A record** points at the VPS, with ports 80 and 443 open (Caddy gets the certificate on its own).
  - Add an A record only, **no AAAA record**: Caddy is published on IPv4 only, because IPv6 connections would all look like one client to the login throttle.
  - Don't put a proxying CDN in front of the domain: every visitor would look like the CDN, and one throttle would cover them all.
  - Docker must be the normal (rootful) install. Rootless Docker's port forwarding hides client addresses.

## Install

1. Clone the repo on the VPS, for example into `/opt/basalt`, and `cd /opt/basalt/deploy`.
2. Run `bash init.sh`. It creates `deploy/.env` from `.env.example`, fills the three empty secrets (`BASALT_SECRET_KEY`, `BASALT_PG_ADMIN_PASSWORD`, `BASALT_SETUP_TOKEN`), creates the Docker network `basalt_net`, records its subnet and gateway in `.env`, and prints the setup token. It never overwrites a value that is already set, so you can run it again safely.
3. Edit `deploy/.env`: set `BASALT_DOMAIN` and `BASALT_PUBLIC_ORIGIN` (`https://` plus the same domain, no trailing slash). Check the Postgres versions (see below).
4. Run `docker compose up -d --build`. The first build takes a few minutes.
5. Open `https://<your domain>`. Enter the setup token, then create the admin account (a password of at least 12 characters) and enrol 2FA by scanning the QR code with an authenticator app.
6. Save the **recovery kit** (next section), tick "I saved it", and finish setup.

Later milestones add backup storage and connecting existing Postgres servers.

## Save the recovery kit

The kit is `BASALT_SECRET_KEY`. Setup shows it with a copy button and will not finish until you confirm you saved it.

- Put it **off the VPS**, for example in a password manager.
- It also lives in `deploy/.env`, but a lost VPS takes that copy with it.
- Without it, the stored 2FA secrets and project passwords cannot be decrypted. Every secret would have to be reset from the dashboard.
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

To turn on another version, add it to both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES` (for example `18,19` and `pg18,pg19`), then run `docker compose up -d`. Settings → Postgres versions prints the exact lines. The dashboard never starts containers itself.

Each version has its own volume (`pg<major>_data`). Removing a version from `COMPOSE_PROFILES` does not stop a container that is already running. To turn one off, run `docker compose stop basalt-pg<major>`; the data stays in the volume.

**Turn a version off only when it has no projects.** Its projects' apps lose their database the moment the container stops. Delete the version's projects in the dashboard first (Settings → Postgres versions shows each version’s project count), then remove it from both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES`, run `docker compose up -d`, and stop its container. If `BASALT_PG_VERSIONS` leaves out a version that still has projects, Basalt refuses to start and names the version: add it back to `BASALT_PG_VERSIONS` (and `pg<major>` to `COMPOSE_PROFILES`), then run `docker compose up -d`.

## Networking

- The dashboard is reachable **only through Caddy**. `basalt-app` sits on two project networks: `internal` (shared with the Postgres containers) and `edge` (shared with Caddy). It is deliberately not on `basalt_net`, so your own app containers cannot reach port 8080 directly. They could otherwise spoof `X-Forwarded-For` and get around the login throttle. Basalt trusts exactly one proxy hop: Caddy.
- The Postgres containers sit on `internal` and `basalt_net`. Ports and who may connect are covered under "Ports and the firewall" and "Connecting apps" below.

## Settings in `.env`

`bash init.sh` fills these, and `.env.example` has a comment on every key. The ones M2 added:

| Key | What it is for |
| --- | --- |
| `BASALT_PG_PORT_17`, `_18`, `_19` | The host port each Postgres server is published on (default 5417, 5418, 5419), IPv4 only. This is how apps hosted elsewhere reach a project. |
| `BASALT_INTERNAL_SUBNET`, `BASALT_APP_INTERNAL_IP` | The private network between the dashboard and the Postgres containers, and the dashboard's fixed address in it. Only `basalt_admin` may log in from that address. Change them only if Compose says "Pool overlaps" (see below). |
| `BASALT_NET_SUBNET`, `BASALT_NET_GATEWAY` | The subnet and gateway of `basalt_net`. `init.sh` reads them from Docker; don't edit them by hand. |

## Ports and the firewall

- Each Postgres server is published on the VPS (`0.0.0.0:5417`, `:5418`, `:5419` by default), whether or not any project needs it.
- Postgres itself decides who gets in. A project whose **internet access is off** is refused from the internet: its connection attempt fails with `pg_hba.conf rejects connection`. Turn internet access on for a project and Postgres lets that one project's user in, over TLS only, with its password.
- Docker's published ports bypass UFW (Docker writes its own iptables rules ahead of it), so **don't rely on UFW to close them**. If you want the ports closed at the network edge, use your VPS provider's firewall.
- At the provider's firewall, allow 5417–5419 only from the addresses of the hosts your outside apps run on. While no project has internet access on, you can close those ports there entirely: Docker apps on this VPS reach Postgres over `basalt_net` and don't use them.
- Basalt never mounts the Docker socket.

## Connecting apps

Each project has a connection URL and ready-made snippets (`.env`, Prisma, Drizzle, Node, psql) on its Overview page. Pick the case that matches where your app runs.

**Docker apps on this VPS.** Join the external network `basalt_net` and use the "App on this VPS" URL (host `basalt-pg<major>`, port 5432). Internet access can stay off:

```yaml
services:
  my-app:
    image: my-app
    environment:
      DATABASE_URL: postgresql://<user>:<password>@basalt-pg18:5432/<database>
    networks: [basalt_net]

networks:
  basalt_net:
    external: true
```

Don't give a container the "Hosted elsewhere" URL or `127.0.0.1`. Inside a container, `127.0.0.1` is the container itself. Reaching the VPS's public address from a container depends on how Docker routes that traffic back in, and it needs the project's internet access turned on anyway. Use `basalt-pg<major>:5432`.

**Apps hosted elsewhere.** Turn on **Allow connections from the internet** for the project (the Overview panel has a button for it, and so does the project's Settings page). Set **Settings → Public address** to the hostname apps should connect to (it defaults to the dashboard's domain). Give that name an A record only, no AAAA record: the database ports are published on IPv4 only, so a client that tries IPv6 first can fail to connect. Then use the "Hosted elsewhere" URL: `postgresql://<user>:<password>@<public host>:<published port>/<database>?sslmode=require`.

**Apps on this VPS, outside Docker.** Turn internet access on and use the "Hosted elsewhere" URL with host `127.0.0.1` and the published port.

**The self-signed certificate.** Each server makes its own TLS certificate, so traffic is encrypted but apps can't verify who they are talking to. With `sslmode=require` that is fine for `psql` and most drivers. Node's `pg` needs `uselibpqcompat=true` too, or it rejects the certificate:

```
postgresql://<user>:<password>@<public host>:5418/<database>?sslmode=require&uselibpqcompat=true
```

The Node, Drizzle and Prisma snippets in the dashboard already include it.

Turning internet access off takes effect at once: Postgres drops that project's open connections from the internet and refuses new ones.

## If `basalt_net` is recreated

Postgres's access rules are built from `basalt_net`'s real subnet and gateway. If you ever delete and recreate the network, run `bash init.sh` again (it records the new values), then `docker compose up -d`.

## If Compose reports "Pool overlaps"

The private network uses a fixed subnet (`10.213.47.0/28`). If another network on the VPS already uses that range, change `BASALT_INTERNAL_SUBNET` and `BASALT_APP_INTERNAL_IP` in `deploy/.env` to a free `/28` and an address inside it, then run `docker compose up -d`.

## Locked out?

Lost your password or authenticator? `reset-admin` removes the admin account so first-run setup can be repeated (you enter the setup token from `deploy/.env` again and enrol a new password and 2FA):

```
docker compose exec basalt-app basalt reset-admin
```

Locked out by too many wrong attempts? The login throttle lives in memory, so `docker compose restart basalt-app` clears it.

## Upgrading from M1

Do this at a quiet time: `docker compose down` stops every database, so your apps lose their connections until `up` finishes. Run these in `deploy/`:

```
git pull
bash init.sh
docker compose down
docker compose up -d --build
```

- `git pull` comes first: the old `init.sh` knows nothing about the new `basalt_net` values, and the old code would be rebuilt for nothing.
- `init.sh` adds the new `basalt_net` values to `.env` and keeps everything already there.
- The `down` is needed because the private network now has a fixed subnet, and Compose can't change a network that is in use. **Never add `-v`**: the volumes hold your data. A plain `down` keeps them.
- After the upgrade the Postgres ports are published on all interfaces of the VPS (`0.0.0.0:5417` and so on). Postgres refuses projects whose internet access is off, but read "Ports and the firewall" above before you go on.

## Upgrade

```
git pull
docker compose up -d --build
```

Database migrations run on start. Minor Postgres releases arrive by bumping the pinned image tags in `deploy/docker-compose.yml`. Moving data to a newer Postgres major is a backup followed by a restore into that version's server.
