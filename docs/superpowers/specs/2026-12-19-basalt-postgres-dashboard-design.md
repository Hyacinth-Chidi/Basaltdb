# Basalt: a self-hosted, Neon-style dashboard for Postgres

> **Changed on 2026-12-25:** Basalt runs in Dokploy, and Dokploy's Traefik replaces Caddy. Where this document says Caddy, `basalt_net` or a hand-run Compose stack, see [the Dokploy decisions](../plans/2026-12-25-basalt-dokploy-decisions.md).

- **Date:** 2026-12-19
- **Status:** approved by the owner on 2026-12-19, with the version picker included
- **Name:** "Basalt" is a working name and can be changed at any time.
- **Approved mockups:** [mockups/01-visual-style.html](mockups/01-visual-style.html) (option **A · Midnight** was chosen) and [mockups/02-core-screens.html](mockups/02-core-screens.html). PNG screenshots of both are next to them.
- **Proposed mockup:** [mockups/03-version-picker.html](mockups/03-version-picker.html) adds the Postgres version picker and is part of this approval.

---

## 1. Intent and why

The owner runs several **live apps with real users** on one VPS. Each app's Postgres database runs in Docker on that VPS. As the number of projects grew, creating and managing databases from the command line became painful.

They want their own version of Neon's experience on their own server:

> log in → **New project** → database is ready → **copy the URL** into the app → **run SQL** right in the browser.

They want it **well designed and well structured**, not a bare admin page. Because real users depend on this data, **reliability and safety come before features**.

## 2. Who uses it

One person: the owner, as a single admin account. There are no teams, no customers and no shared access in v1.

## 3. Goals, non-goals and anti-goals

### Goals
1. **Create a project in one short form.** A project is a database plus its own user and a strong password. Its connection URL is available right away and can be copied again at any time.
2. **See all projects and the server's health in one place.**
3. **Run SQL in the browser** against any project, with guards against wiping live data.
4. **Automatic nightly backups stored off the VPS**, restorable from the dashboard.
5. **Existing databases** in the owner's current Postgres container(s) show up and can be managed too.
6. **A polished UI** in the approved "Midnight" style.
7. **Choose the Postgres version** (e.g. 17, 18 or 19) when creating a project, from the versions turned on for this VPS. This was the owner's request.

### Non-goals (v1)
- Neon's copy-on-write branching and scale-to-zero.
- Multiple users, teams or role-based access.
- High availability, replication, failover or multiple VPSs.
- One Postgres container per project (see Approaches).
- Deploying or managing the apps themselves.
- Turning on a new Postgres version from the browser. It's one line in the config file plus a restart (§6).
- Moving an existing project to a newer version. An "Upgrade" button (backup, then restore into the newer version's server) is planned for phase 2.
- A light theme and mobile layouts.

### Anti-goals: failure even if everything "works"
- **Risk to live data.** No click or bug may silently destroy data. A restore must never overwrite a database without first taking a fresh safety backup.
- **The dashboard becomes the way in.** Since it holds the keys to every database, weak auth, plaintext stored passwords, exposed superuser credentials or a mounted Docker socket are all unacceptable.
- **Apps depend on the dashboard.** Apps connect to Postgres (or PgBouncer) directly, never through Basalt. If Basalt is down, the apps keep running. Only the admin UI is gone.
- **Lock-in.** Data stays in plain Postgres, readable with standard tools (`psql`, `pg_dump`). There are no custom storage formats.

## 4. Constraints

- **Hardware:** a single VPS running Docker and Docker Compose. Assume modest RAM (2–8 GB). The dashboard container should idle under about 150 MB.
- **Existing setup:** the owner's Postgres already runs in Docker. How many containers there are, their versions and their network names are not yet known, so they're confirmed at install (§17).
- **Where apps run:** apps may run on the same VPS (in Docker) or be hosted elsewhere.
- **Dev machine:** Windows 11 with Docker Desktop 29, Docker Compose v5, Node 26 and git 2.55. There is no pnpm (npm is available).

## 5. Approaches considered

### Where project databases live
| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **One shared Postgres server per enabled major version.** Each project is a database plus its own login role, inside the server of the version chosen for it. The dashboard talks only SQL to Postgres. | Very light on RAM: a project costs almost nothing, and a version costs about 100–150 MB. One place per version to back up. No Docker control is needed, so the dashboard isn't root-equivalent. Choosing a version is free if that version is already turned on. Turning on a new version is a config line plus a restart, not a click. A very heavy app can slow the others on the same version down, which per-project connection limits and the editor's query timeout reduce. |
| B | One Postgres container per project, as Coolify, Dokploy and Baseful do it. | Stronger isolation, and any version per project from a click. But each project costs 100+ MB of RAM, and the dashboard must control Docker (`/var/run/docker.sock` is effectively root), which is a big risk for a web-exposed app. |
| C | Hybrid: shared by default, with an optional dedicated container for a heavy app. | Can be layered on A later. Not in v1. |

**Why A:** it fits a VPS, keeps what's underneath plain and proven, gives the owner a version choice per project, and avoids handing a web app root-level control of the host.

### Build vs. adopt an existing tool
The owner chose to build. These were researched and rejected:
- **NeonD:** its author says it isn't for critical workloads, and it stores data in Neon's own storage format.
- **Baseful:** very early (no releases), mounts the Docker socket, and is FSL-licensed.
- **Coolify / Dokploy:** no SQL editor, and one container per database.
- **Self-hosted Supabase:** one project per install.
- **Xata OSS:** needs Kubernetes.

### Language and framework
**TypeScript end to end:** a Fastify server (API, background jobs) plus a React (Vite) single-page app, shipped as **one container**.
- **Next.js was considered.** A long-running server process suits schedulers, cancellable queries and streaming exports better.
- **Go was considered.** It would be lighter, but the code would be split across two languages.

## 6. Architecture

```
                 Internet
                    │  HTTPS 443                     Postgres 5432 (TLS, pg_hba default-deny)
                    ▼                                         │
             ┌────────────┐                                   │
             │   caddy    │  (auto Let's Encrypt for the      │
             └─────┬──────┘   dashboard domain)               │
                   │ http (internal only)                     │
             ┌─────▼──────────────┐   SQL as basalt_admin   ┌─▼───────────────┐
             │   basalt-app       │────────────────────────▶│ basalt-pg17     │◀── apps on this VPS
             │ Fastify API + SPA  │                         │ basalt-pg18 (*) │    (docker network
             │ scheduler, sampler │──┐                      │ basalt-pg19     │     `basalt_net`)
             │ pg_dump/pg_restore │  │                      │ one per enabled │
             └─────────┬──────────┘  │                      │ version; (*) =  │
                       │             │                      │ primary, holds  │
                       │             │                      │ `basalt` meta   │
                       │             │                      └─────────────────┘
             └─────────┬──────────┘  │ SQL as admin         ┌─────────────────┐
                       │             └─────────────────────▶│ existing pg     │ (owner's current
                       │ S3 API (backups)                   │ container(s)    │  container, "connected")
                       ▼                                    └─────────────────┘
               S3-compatible storage                        ┌─────────────────┐
               (R2 / B2 / Wasabi / AWS / MinIO)             │ basalt-pgbouncer│◀── pooled app connections
                                                            └─────────────────┘   (M6)
```

### Compose services (`deploy/docker-compose.yml`)
- **`basalt-pg<major>`:** **one service per enabled Postgres major version**, e.g. `basalt-pg17`, `basalt-pg18`, `basalt-pg19`. Each uses the official image, pinned to that major's latest minor release.
  - **Which versions are on:** set in `.env`, e.g. `BASALT_PG_VERSIONS=17,18,19`. Compose profiles, or a small generated compose override, start only those. Turning on another version means editing that line and running `docker compose up -d`. The dashboard never starts containers itself.
  - **Primary server:** chosen at install and fixed. It holds the `basalt` metadata database.
  - **Default version for new projects:** a setting. Its initial value is **18**. PostgreSQL 19 was released on 2026-11-19, and for live apps it becomes the default after a couple of bug-fix releases.
  - **Memory:** sized for a small VPS (e.g. a modest `shared_buffers`), so each enabled version idles at roughly 100–150 MB. The builder tunes this and documents it.
  - **Settings on every server:** `shared_preload_libraries=pg_stat_statements`, `ssl=on`, `password_encryption=scram-sha-256`.
  - `pg_hba.conf` is generated by Basalt per server (§10). Each server has its own named data volume.
  - **Published port:** one per server, configurable (`BASALT_PG_PORT_<major>`, defaults e.g. 5417, 5418, 5419). Configurable because the owner's existing container may already use 5432. Published on **IPv4 only** (`0.0.0.0:<port>:5432`) so Docker keeps real client source addresses (§10). `pg_hba` denies everything that isn't explicitly allowed.
- **`basalt-app`:** the dashboard.
  - Fastify serves the API and the built React app.
  - Runs the backup scheduler and the metrics sampler.
  - Includes the **newest** `postgresql-client` major (`pg_dump`, `pg_restore`, `psql`). `pg_dump` can dump older servers but refuses newer ones, so the newest client covers every connected server.
  - Listens only on the internal network.
- **`caddy`:** HTTPS reverse proxy for the dashboard domain. It's optional: if the VPS already has a reverse proxy on 80/443, the owner points that at `basalt-app` instead (§17).
- **`basalt-pgbouncer`:** transaction pooling for "pooled" URLs, covering all enabled versions. Added in milestone M6.
- **Network `basalt_net`:** declared `external` so app containers can join it and reach each `basalt-pg<major>` by name.

### Metadata
Metadata lives in a dedicated **`basalt` database on the primary server**, with schema migrations applied on startup. It holds:
- the admin account, sessions and recovery codes
- servers and projects
- backups
- saved queries and query history
- metric samples
- settings
- the audit log

### Secrets
- **Master key:** `BASALT_SECRET_KEY` (32 random bytes) comes from an env or secret file.
- **Encryption at rest:** project passwords and connected-server credentials are stored encrypted with AES-256-GCM.
- **If the key is lost,** the stored passwords are unrecoverable and every project's password must be reset from the dashboard. This is documented in the install guide.

### Admin access to Postgres
- **Basalt-managed servers** (one per version): `basalt-app` connects to each as `basalt_admin`, a superuser created at install. It needs superuser for `CREATE DATABASE`/`ROLE`, `pg_reload_conf()` and `pg_cancel_backend`.
- **Connected servers:** the owner provides a superuser connection.
- **Project queries:** the SQL editor does **not** use admin credentials for project queries (§8.5).

## 7. Core objects

- **Server:** a Postgres instance Basalt manages.
  - **Kinds:** `managed` servers are Basalt's own, one per enabled major version, created from compose. `connected` servers are the owner's existing containers.
  - On startup Basalt registers every enabled managed server, and checks each one's real `server_version` against the expected major.
  - Fields: name, host, port, major version, kind, primary (yes/no), status, encrypted admin credentials.
- **Project:** one database plus its owner login role on one server.
  - Name rules: 3–40 characters, lowercase letters, digits and hyphens, starting with a letter. The database and role names are the project name with `-` changed to `_`, and must be unique per server. Reserved names: `postgres`, `template0`, `template1`, `basalt`, and anything starting with `pg_`.
  - Fields: server, db name, role name, encrypted password (empty for adopted projects until set), internet access (default off), backups enabled (default on), retention days (default 14), connection limit (default 40), editor query timeout (default 60 s), source (`created` | `adopted`), created at.
- **Backup:** project, kind (`scheduled` | `manual` | `pre-restore` | `pre-delete`), started and finished times, size, status, storage key, checksum, error message.
- **Saved query and query history:** per project. History is capped at 500 entries per project, oldest dropped first.
- **Audit log:** every state-changing action, with timestamp and IP.
  - Covered: login, failed login, create/delete project, password reveal and reset, internet toggle, backup and restore, connect server.
  - Also covered: every SQL editor run in Read & write mode, with the statement text truncated to 2 KB, and every guard override.

## 8. Screens and behaviour

The structure has **two levels**, as in the mockups:
- **Every signed-in page uses the same sidebar; there is no top menu** (owner's decision, 2026-12-22, replacing the M1 top nav). Top to bottom: the brand, **New project**, the project switcher, the project's links (only while a project is open), the **Server** links (All projects, Server health, and **Settings**, which opens into a submenu: Account, Public address, New-project defaults, Postgres versions, Backups, Activity log), and the account at the bottom. The bar above each page holds only the breadcrumb. Anything new goes into the sidebar as a submenu of the item it belongs to.
- **Project pages** use a left sidebar: project switcher, **Overview · SQL Editor · Tables · Backups · Monitoring · Settings**, then **All projects · Server health**.

### 8.1 First run and login

> **Changed on 2026-12-25 (owner's decision):** the admin signs in with an **email** instead of a username, and only the setup token, email and password are required. The authenticator, its recovery codes and the recovery kit are offered at setup and can be skipped; two-factor authentication is turned on and off in Settings → Account. Login asks for the code after the password, and only when it is on. See [the sign-in decisions](../plans/2026-12-25-basalt-sign-in-decisions.md).

- **First-run setup.** The setup page is reachable only while no admin exists. It creates the single admin (username plus a password of at least 12 characters) and **requires TOTP 2FA enrolment** via QR code. It shows **10 one-time recovery codes**.
- **Recovery kit.** The setup also gives a **recovery kit**: `BASALT_SECRET_KEY` plus the backup storage details, to be saved **off the VPS** (e.g. in a password manager). Setup can't be finished until the owner ticks "I saved it". Without the kit, a lost VPS means every project password has to be reset (§8.7, disaster recovery).
- **Login.** Password plus a 6-digit code (or a recovery code). Rate limit: 5 failed attempts per 15 minutes per IP. Error messages are generic.
- **Sessions.** Server-side, with an httpOnly + Secure + SameSite=Lax cookie. They expire after 12 h idle or 7 days at most. "Log out other sessions" is in Settings.
- **Lockout recovery.** A CLI command inside the container (`basalt reset-admin`) resets the password and/or 2FA.

### 8.2 Projects (home): mockup 02, section 2
- **Server strip:** VPS CPU %, memory used/total, disk used/total of the Postgres data volume, and last night's backups (succeeded / total).
- **Project table:** name with health dot, server, size, connections (current / limit), last backup, created date, and a row link.
- **Badges:** `new` (first 24 h) and `existing container` (adopted projects).
- **Other controls:** search, **New project**, and a **Ctrl K** command palette that jumps to projects, tables and pages.
- **Empty state** (no projects yet): one clear "Create your first project" action.

### 8.3 New project: mockup 02, section 1, plus mockup 03 for the version picker
**Form fields:**
- **Name:** validated as you type, showing the derived database and user name.
- **Postgres version:** one card per enabled managed version, showing its project count. The default version is pre-selected and tagged **Recommended**. A version newer than the default is tagged **Newest**. A hint links to Settings → Postgres versions, which explains how to turn on another version.
  - New projects are created only on managed servers. Connected servers are for adopted databases.
  - Database and role names must be unique per server, so the same project name can't be reused on another version while the first exists. Name checks span all managed servers.
- **Nightly backups:** on.
- **Allow connections from the internet:** off.

**Create runs these steps:**
1. Generate a 32-character random password (URL-safe alphabet).
2. `CREATE ROLE <role> LOGIN PASSWORD … CONNECTION LIMIT <limit>`
3. `CREATE DATABASE <db> OWNER <role>`
4. `REVOKE ALL ON DATABASE <db> FROM PUBLIC`, so other projects' roles can't even connect. On PG 15+ the `public` schema is owned by the database owner. On older connected servers, also `REVOKE CREATE ON SCHEMA public FROM PUBLIC`.
5. Save the encrypted password and the project row.
6. If internet access is on, regenerate `pg_hba.conf` and reload.

**If any step fails,** undo the earlier steps (drop the database and role) and show the error. All identifiers are quoted and validated, and the server never concatenates user text into SQL.

**On success, step 2 of the dialog shows:**
- the URL with an **App on this VPS / Hosted elsewhere** toggle
- **Show** and **Copy**
- snippet tabs: **.env, Prisma, Drizzle, Node (pg), psql**
- the actions **Open SQL Editor** and **Go to project**

**URL formats:**
- **App on this VPS (Docker):** `postgresql://<role>:<pw>@basalt-pg<major>:5432/<db>`. A hint explains that the app's container must join `basalt_net`.
- **Hosted elsewhere:** `postgresql://<role>:<pw>@<public host>:<that version's published port>/<db>?sslmode=require`. The public host (domain or IP) is set in Settings. If internet access is off, this tab shows a one-click "Turn on internet access" instead of a URL.
  - **Apps on the VPS that don't run in Docker** use this path as well, with internet access on and `127.0.0.1` as the host.
  - **Why:** Postgres can't tell those connections apart from proxied outside traffic (§10), so they get no special "local" allowance.
- **Self-signed certificate and Node clients:** recent `pg`-based clients (node-postgres, Drizzle) may treat `sslmode=require` as full verification. The Node and Drizzle snippets must produce URLs that work with v1's self-signed certificate (e.g. `uselibpqcompat=true`). The builder verifies this against the current `pg-connection-string` behaviour.
- **Pooled (M6):** the same as the above but `basalt-pgbouncer:6432`. Snippets add the right per-tool flags (e.g. Prisma's `pgbouncer=true`).

### 8.4 Project Overview: mockup 01, option A
- **Header:** name, health pill, created date, table count, user name, and an **Open SQL Editor** button.
- **Connect card:** the VPS/elsewhere toggle, pooled switch (M6), Show/Copy, and copy-as chips.
- **Stat cards:** storage, active connections / limit, last backup, slowest query in the last 24 h.
- **Largest tables:** top 3–5 by size, with row estimates and a link to Tables.
- **Backups:** the last 3, with a link to restore.
- **Health pill:**
  - **Warning** if last night's backup failed, connections are over 80 % of the limit, or disk is over 85 %.
  - **Unreachable** if the server can't be reached.
  - **Healthy** otherwise.

### 8.5 SQL Editor: mockup 05 (layout), mockup 02 sections 3–4 (first approved version)
**Layout:**
- **Left panel:** a schema panel listing tables with row estimates. Tables expand to show columns, types and primary key. There's a filter box, then saved queries.
- **Editor:** tabs, kept in browser storage per project.
- **Toolbar:** the tab's **Read-only / Read & write** switch (it sits here, not in the bar above the page, which holds only the breadcrumb), Format, Explain, Save, and **Run** (Ctrl + Enter runs the selection, or everything if nothing is selected). A **Cancel** button appears while a query runs.
- **Autocomplete:** from the schema, using the PostgreSQL dialect.

**Who runs the query:** it runs **as the project's own role**, not as admin, so a bug can't touch other projects.
- **Adopted projects without a known password:** the editor asks the owner to enter the current password (checked with a test connection) or to reset it.

**Execution rules:**
- A dedicated connection per run, with `statement_timeout` set to the project's editor timeout (default 60 s, configurable from 5 s to 10 min).
- Multiple statements are allowed. The results area shows the rows from the last statement that returns rows, plus row counts for the others.
- The grid shows up to **1,000 rows** with a "showing first 1,000" note. **Export CSV / Copy as JSON** streams up to 100,000 rows.
- **Read-only toggle (per tab):** runs inside a `READ ONLY` transaction, so nothing in that tab can change data. New tabs default to **Read & write**, as in the approved mockup.

**Guard for live data:**
- **How it detects:** the query is parsed with the real Postgres parser (`libpg-query`, WASM), never regex.
- **What triggers it:** `DROP` (table, schema, database, etc.), `TRUNCATE`, `DELETE` or `UPDATE` with no `WHERE`, and `ALTER TABLE … DROP COLUMN`.
- **What the dialog shows:**
  - the statement
  - **estimated rows affected:** the planner estimate from `EXPLAIN` without `ANALYZE`, or the table's row estimate for `TRUNCATE`/`DROP`
  - the latest restorable backup time
- **To run it anyway,** the owner must type the project name. Overrides are written to the audit log.
- **Normal queries** run immediately. If parsing fails, the query is sent anyway and Postgres reports the syntax error.

**Other features:** saved queries (server-side, per project) and query history (per project).

### 8.6 Tables (browser)
This is **read-only in v1**. Pick a table and see paginated rows (50 per page) with column sort, simple filters (column, operator, value), column types and a row estimate. There's an **Open in SQL Editor** action that pre-fills a `SELECT`. Data changes go through the SQL editor and its guard.

### 8.7 Backups
**Per project:** a list of backups (date, kind, size, duration, status), with **Back up now**, **Download** and **Restore…**

**Restore options:**
- **Into a new database (default, zero risk).** Creates `<db>_restore_<yyyymmdd_hhmm>` as its own project, so you can inspect it and copy data back.
- **Replace the current database.** The owner types the project name. Basalt first takes a **pre-restore backup**, warns that apps will see errors for a moment, terminates connections, drops and recreates the database from the dump, and sets the owner back to the project role.

**Format and storage:**
- **Created projects** are dumped with `pg_dump -Fc --no-owner --no-acl`. **Adopted projects** are dumped *with* ownership and grants, because on their server other roles may hold grants that a restore must keep.
- **Where dumps go (owner's decision, 2026-12-22):** to a folder on the VPS (a Docker volume) until cloud storage is set up, then to Cloudflare R2 or another S3-compatible service (endpoint, region, bucket, access key, secret, optional prefix) as a multipart upload. Storage is chosen and configured only on the global Backups page: the keys are typed there and sealed in Basalt's database, never in `.env`. A local backup is refused, or stopped, if it would leave less than 15% of the disk free, because the live databases share that disk. Switching storage changes where new backups go; existing backups stay where they are.
- A checksum is recorded.
- Roles are not dumped. Basalt recreates them from its metadata.
- **Manifest.** Every night a small `manifest.json` is written next to the dumps, listing each project, its server, database and role names, and the dump key. On their own, the dumps are standard `pg_dump` files that can be restored by hand.

**Disaster recovery (the VPS is gone):** part of the backups milestone.
1. Do a fresh install on a new VPS with the **same `BASALT_SECRET_KEY`** from the recovery kit.
2. Run `basalt restore-from-storage`. It restores the `basalt` metadata database, recreates each project's role **with its original password** (decrypted with the key), and restores each project's latest dump.
3. Apps then only need their host changed (or not at all, if DNS moves).

Disaster recovery needs cloud storage: backups kept only on the VPS are lost with it. `restore-from-storage` takes the storage keys at run time, because the dashboard's database is what it rebuilds.

Without the key, the same command restores the data and issues new passwords.

The manual procedure is documented, and an automated test runs a full recover-from-storage drill.

**Schedule and retention:**
- Nightly at **03:00** VPS local time (configurable).
- Delete backups older than the project's retention (default **14 days**), but **always keep the latest 3 successful backups**.
- A failed backup is marked failed, turns the project's health to Warning, and is retried once 30 minutes later.

**The metadata database (`basalt`) is backed up nightly too**, because it holds the encrypted passwords.

**Settings → Backups** has the storage choice (This VPS, Cloudflare R2, Other S3) with a **Test connection** button, the schedule with a **Nightly backups on/off** switch for the whole server, last night's summary, and the backups of deleted projects and of Basalt's own data. Each project's Backups page also has its own on/off switch (the project's existing backups setting). Off stops the nightly run only: Back up now and the backups taken before a delete or a replace still run.

**Coverage:** adopted projects on connected servers are backed up the same way.

**Phase 2:** notifications when a backup fails (email, Telegram or webhook), and encryption of backups before upload.

### 8.8 Monitoring (per project)
- **Storage** over 30 days (daily samples).
- **Connections** now and over 24 h (sampled every 60 s, stored as aggregates).
- **Slowest queries:** the top 10 by mean time from `pg_stat_statements` for this database. On connected servers this appears only if the extension is available.
- **Cache hit ratio.**
- **Queries running right now,** each with a Cancel button.

Samples are kept for 30 days.

### 8.9 Project settings
- **Display name:** can be renamed. The database name stays.
- **Reset password:** generates a new one. Basalt warns that the old password stops working immediately and the app's URL must be updated.
- **Limits:** connection limit and editor query timeout.
- **Internet access** toggle.
- **Backups:** on/off toggle and retention.
- **Delete project:** type the name. Basalt takes a **pre-delete backup**, kept for the retention period, then `DROP DATABASE … WITH (FORCE)` and `DROP ROLE`.

### 8.10 Server health (global)
- **VPS:** CPU and memory from `/proc`, which shows host values inside a container, and disk usage of the data volume via `statfs`.
- **Each server:** Postgres version, uptime, total connections vs `max_connections`, memory used, and project count.
- **Server list:** the managed servers (one per enabled version, primary marked) plus connected servers, with status and a **Connect existing server** action.

### 8.11 Settings (global)
Each item below is its own page in the sidebar's Settings submenu.
- **Account:** password, re-enrol 2FA, regenerate recovery codes, sessions.
- **Public host** for "hosted elsewhere" URLs.
- **Backups:** storage, schedule and default retention.
- **Defaults for new projects:** Postgres version (initially 18), connection limit 40, backups on, internet off, editor timeout 60 s.
- **Postgres versions:** a read-only view of each enabled version, its server name, port, memory and project count. It shows the exact `.env` line and command to turn another version on (or off, which is only allowed when the version has no projects).
- **Audit log** viewer.
- **About / version.**

## 9. Existing databases ("connected servers")

- **Install leaves the existing containers untouched.**
- **Connect existing server.**
  - The owner attaches `basalt-app` to the existing container's Docker network (a documented compose `networks:` entry). They then enter the host (container name), port and superuser credentials, and Basalt tests the connection.
  - Basalt lists the server's databases (excluding `postgres` and templates). The owner picks which to **adopt**.
  - Each adopted database becomes a project (`source = adopted`) with its owner role detected.
- **Passwords for adopted projects are unknown.**
  - The connection URL shows a password placeholder until the owner enters the current password (checked with a test connection) or resets it.
  - Resetting warns that the app must be updated.
- **Shared or superuser app logins.** This is common with the official image, where apps connect as `POSTGRES_USER`, a superuser. If the database's app login is a **superuser**, or can log into **other databases too**, or is **the same role Basalt uses as admin** for that server, the project is adopted in **limited mode**, with a visible "shared login" notice:
  - **Password reset and connection limit are disabled**, because changing them would affect other apps or Basalt itself. The page explains why.
  - **The SQL editor opens Read-only by default.** Switching a tab to Read & write shows a "this login can reach other databases" warning. The guard still applies.
  - **Backups and restore work.** Restore-in-place keeps ownership and grants.
  - **A "Give this app its own login" helper** (create a dedicated role, move ownership, and show the new URL) is phase 2. Until then, the notice links to a documented manual procedure.
- **Database names that break Basalt's project name rules** (uppercase, other characters, too long) are adopted unchanged. The project's display name is a cleaned-up version, and the real database name is shown as-is.
- **What works on adopted projects:** backups, the SQL editor, Tables, Monitoring and Settings all work. New projects are always created on a managed server.
- **Moving an adopted database onto a managed server** is not in v1. It's a documented manual procedure, with a dashboard-assisted migration planned for phase 2.

## 10. Networking and security

**Dashboard:**
- Reachable only through HTTPS via Caddy. `basalt-app` isn't published on the host.
- **Hardening:** strict security headers and CSP, CSRF protection (SameSite cookie plus a token on state-changing requests), and input validation on every endpoint (zod).
- **Optional IP allowlist:** a setting, off by default.

**Postgres access:** for each managed server, `pg_hba.conf` is generated by Basalt, written to a volume shared with that `basalt-pg<major>`, and applied with `pg_reload_conf()`. The rules, in this order:
1. `basalt_admin`: only from `basalt-app`'s own container address.
2. **Reject the `basalt_net` gateway address** (`host all all <gateway>/32 reject`).
3. Project roles: from the rest of the `basalt_net` subnet (other containers), with `scram-sha-256`.
4. `hostssl <db> <role> 0.0.0.0/0`, with `scram-sha-256`: **only for projects with internet access on**.
5. Everything else: `reject`.

**Why rule 2 exists:** connections that Docker proxies arrive from the network's gateway address. That includes host-loopback traffic and, without the IPv4-only publish, outside IPv6 traffic. Without rule 2, "internet access off" would not reliably block the internet. A regression test must check that a connection from the gateway address is rejected for a project with internet access off.

**Connected servers:** Basalt doesn't write their `pg_hba`, so the internet-access toggle is hidden for adopted projects.

**Postgres TLS:**
- **v1:** a self-signed certificate generated at install. It works with `sslmode=require`: encrypted, but the server's identity isn't verified.
- **Phase 2:** a real certificate for the public host, so apps can use `verify-full`.

**Hard rules:**
- **No Docker socket** is ever mounted.
- **Superuser credentials** live only in `basalt-app`'s environment or secret file. Connected servers' credentials are stored encrypted.
- **Revealing a project password** (Show) is written to the audit log.

**Dependencies:** versions are pinned, and the image is built from the lockfile.

**PgBouncer (M6):**
- Transaction mode, default pool 20 per database/user.
- Authenticates through `auth_query` with a dedicated low-privilege lookup role. A generated userlist is an acceptable alternative (builder's choice).
- Pooled URLs are reachable on `basalt_net` only in v1.

## 11. Visual design

- **Style:** "Midnight" (mockup 01 A and mockup 02). The tokens:
  - background `#0b0c10` · panel `#121419` · border `#23272f`
  - text `#d9dde5` · strong `#f3f5f8` · muted `#8a93a5`
  - accent `#34d399` (text on accent `#03140c`) · danger `#ef4444` / `#f87171` · warning `#fbbf24`
- **Fonts:** Inter for the UI and JetBrains Mono for code. Both are **bundled in the image** (no CDN), because the dashboard may be IP-restricted.
- **Sizing:** base size 13 px, 8 px radius on controls, 10–12 px on panels.
- **Icons:** Lucide line icons, matching the mockups.
- **Desktop first:** at least 1280 px wide, still usable at 1024 px. Mobile isn't a goal. Dark theme only.
- **Interaction:**
  - Keyboard: Ctrl K palette, Ctrl Enter to run.
  - Feedback: loading skeletons, empty states, and "Copied" toasts.
  - Destructive actions always require typing the name.
- **The mockups are the reference for layout and density.** Copy and minor spacing may be refined.

## 12. Tech stack

The builder may swap minor libraries if they keep the same role. Verify the current API of each library before use.
- **Runtime:** current Node LTS, pinned in the Dockerfile.
- **Server:**
  - Fastify (+ cookie, static, rate-limit plugins), `pg` (node-postgres), zod
  - a migration tool for the `basalt` database
  - `libpg-query` (SQL parser), `@aws-sdk/client-s3` + `@aws-sdk/lib-storage`
  - a cron library with a database advisory lock, so backups never run twice
  - argon2 (password hashing), a TOTP library
- **Web:** React + Vite + TypeScript, Tailwind CSS, TanStack Router and TanStack Query, CodeMirror 6 (`@codemirror/lang-sql`, PostgreSQL dialect, schema completion), TanStack Table, Lucide.
- **Tests:**
  - Vitest for unit tests: name rules, URL builders, guard detection, `pg_hba` generation.
  - **Integration tests against real Postgres** via Testcontainers. Docker is available locally.
  - Playwright for the main flows: setup, then 2FA login, create project, copy URL, run SQL, the guard dialog, backup, and restore into a new database.
- **Repo layout:** `server/`, `web/`, `deploy/` (compose, Caddyfile, Postgres config, `.env.example`), `docs/`.

## 13. Install and upgrade

1. Clone the repo on the VPS (e.g. `/opt/basalt`). Copy `.env.example` to `.env`, then set the domain, the Postgres versions to enable (`BASALT_PG_VERSIONS`), the primary version and the ports.
2. Generate secrets with `deploy/init.sh`: `BASALT_SECRET_KEY`, the `basalt_admin` password and the self-signed Postgres certificate.
3. Run `docker compose up -d --build`.
4. Open `https://<domain>`, then create the admin and enrol 2FA.
5. In Settings → Backups, set up Cloudflare R2 (or another S3-compatible service) and click **Test connection**. Until then backups stay on the VPS.
6. Connect the existing Postgres server(s) and adopt their databases.

**Upgrades:** `git pull && docker compose up -d --build`. Migrations run on start. Minor Postgres releases arrive by bumping the pinned image tags. Moving a project to a newer major version is the phase-2 "Upgrade" button. Until then, the documented route is backup, then restore into the newer version's server.

## 14. Delivery milestones

Each milestone ends in something usable:
1. **M1 Foundation:**
   - repo, compose (pg, app, caddy), `basalt` database and migrations
   - first-run setup, login with 2FA, sessions
   - the Midnight app shell (top nav plus project sidebar)
   - basic Server health
2. **M2 Projects:**
   - create, list and delete projects
   - URLs and snippets; password show, copy and reset
   - internet access (`pg_hba`), the Overview page, the audit log
3. **M3 Backups:**
   - storage settings, nightly scheduler, manual backup
   - list, download, restore into a new database, restore in place
   - pre-restore and pre-delete backups, retention, metadata backup
   - manifest, `restore-from-storage` and the recovery drill
   - *Deploy to the VPS here. No live app moves onto Basalt before backups exist.*
4. **M4 SQL Editor:**
   - editor, schema panel, run and cancel
   - timeout, read-only mode, the guard
   - saved queries, history, export
5. **M5 Existing servers:** connect a server, adopt its databases, handle adopted passwords, limited mode for shared or superuser logins.
6. **M6 Polish:** Tables browser, Monitoring, PgBouncer pooled URLs, Ctrl K palette, empty states and final visual polish.

## 15. What was decided, and by whom

**Decided by the owner:**
- Build their own dashboard rather than adopt an existing tool.
- The databases serve live apps, so safety comes first.
- The **Midnight** look.
- The core screens as shown in mockup 02 ("all good").
- The proposals agreed in conversation: per-project database + user + password, nightly off-VPS backups, the guarded SQL editor, a locked-down single-user dashboard with 2FA, existing databases showing up, and no branching or scale-to-zero in v1.
- Build it in this workspace.
- **Choose the Postgres version when creating a project.**

**The designer's calls (the owner can override any of these):**
- Approach A: one shared server per enabled Postgres version, not one container per project. The TypeScript / Fastify / React stack.
- Versions are turned on in the config file, not from the browser. 18 is the initial default, with 19 marked "Newest". An "Upgrade to a newer version" button is planned for phase 2.
- Backups at 03:00, kept 14 days, always keeping the latest 3.
- Internet access off by default. Editor timeout 60 s. New tabs default to Read & write.
- Tables browser read-only in v1. Restore defaults to a new database.
- Dark theme only. The name "Basalt".
- A self-signed Postgres certificate in v1. PgBouncer in M6.
- The milestone order. Backups come before the SQL editor so nothing goes live without them.
- The newest Postgres client tools. Configurable ports, published on IPv4 only.
- No special "local" access for non-Docker apps on the VPS. They use the internet-access path.
- A recovery kit at setup, plus `restore-from-storage` disaster recovery in the backups milestone.
- Limited mode for adopted databases whose app login is shared or a superuser.

## 16. Left to the builder

- Exact library choices within §12, the code structure, and the API shape.
- Meta-database schema details.
- Exact copy and microcopy, and small layout adjustments that stay within the mockups.
- Session and rate-limit implementation details within the numbers given.
- Whether pooled-connection auth uses `auth_query` or a generated userlist.

## 17. To confirm with the owner at install time

None of these block building.
- How many Postgres containers exist today, their versions, Docker network names, and whether apps reach them by container name.
- Which login each existing app uses (a superuser like `postgres` means limited mode, §9), and whether the existing container already publishes port 5432 on the host.
- Whether any app runs on the VPS outside Docker. It would use the internet-access path, §8.3.
- Where the git remote lives, so the VPS can clone the repo. Needed by M3.
- Whether the VPS already runs a reverse proxy on 80/443 (nginx, Traefik, Caddy). If it does, the bundled Caddy is skipped.
- The dashboard domain and the public host for "hosted elsewhere" URLs.
- Which S3-compatible storage to use for backups: **answered 2026-12-22**, Cloudflare R2, set up in Settings → Backups.
- Which Postgres versions to turn on (suggested: 17 and 18, plus 19 if wanted), and how much RAM the VPS has.
