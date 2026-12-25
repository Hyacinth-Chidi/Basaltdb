# Installing Basaltdb

Basaltdb is a self-hosted Postgres dashboard. Its commands, containers, folders and settings are called `basalt`. This guide covers milestones M1 to M6: the dashboard, one Postgres container per enabled major version, Caddy for HTTPS, projects (a database and user per app) with their access rules and an audit log, backups with restore and disaster recovery, the SQL editor, connecting the Postgres containers you already run, a tables browser and monitoring.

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

Already running Postgres in other containers? See "Connecting the Postgres you already run" once you're set up.

## First install on your VPS (checklist)

Work through this once, in order. Live apps move onto Basaltdb only at the end, after a backup has left the VPS.

1. Clone the repo on the VPS: `git clone <your repo URL> /opt/basalt`, then `cd /opt/basalt/deploy`.
2. Point the dashboard's domain at the VPS with a DNS **A record only** (no AAAA).
3. Make sure nothing else uses ports 80 and 443. If a reverse proxy (nginx, Traefik, another Caddy) already holds them, stop it or move it first: Basaltdb's Caddy needs both ports to get its certificate.
4. In `deploy/.env`, set `BASALT_PG_VERSIONS`, `BASALT_PG_PRIMARY_VERSION` and `COMPOSE_PROFILES` (see "Choose Postgres versions"), and `TZ`. Each enabled version uses roughly 100–150 MB of RAM at rest, so match the list to your VPS's memory.
5. Run `bash init.sh`, then `docker compose up -d --build`.
6. Open `https://<your domain>` and finish first-run setup. Save the recovery kit and the recovery codes.
7. In **Settings → Backups**, set up **Cloudflare R2** (see "Backups" below): **Test connection**, then **Save**.
8. Create a throwaway project, put a row in it, click **Back up now**, then **Restore as new** from that backup and check the row is there. Delete both projects afterwards.
9. Wait for the first nightly run after saving R2 (03:00 in your `TZ`). That run writes Basaltdb's own data and the recovery list to the bucket, and `restore-from-storage` needs both to rebuild a lost VPS: until then the bucket holds only project backups. The next morning, check that **Settings → Backups** shows last night's run with the recovery list ✓.
10. Only now move live apps onto Basaltdb.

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

- `BASALT_PG_VERSIONS`: the majors Basaltdb manages. Compose defines 17, 18 and 19.
- `BASALT_PG_PRIMARY_VERSION`: the server that holds Basaltdb's own `basalt` database. Pick it at install and keep it.
- `COMPOSE_PROFILES`: which containers Compose starts. It **must list `pg<major>` for every version in `BASALT_PG_VERSIONS`**, or Basaltdb waits for a server that never starts.

To turn on another version, add it to both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES` (for example `18,19` and `pg18,pg19`), then run `docker compose up -d`. Settings → Postgres versions prints the exact lines. The dashboard never starts containers itself.

Each version has its own volume (`pg<major>_data`). Removing a version from `COMPOSE_PROFILES` does not stop a container that is already running. To turn one off, run `docker compose stop basalt-pg<major>`; the data stays in the volume.

**Turn a version off only when it has no projects.** Its projects' apps lose their database the moment the container stops. Delete the version's projects in the dashboard first (Settings → Postgres versions shows each version’s project count), then remove it from both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES`, run `docker compose up -d`, and stop its container. If `BASALT_PG_VERSIONS` leaves out a version that still has projects, Basaltdb refuses to start and names the version: add it back to `BASALT_PG_VERSIONS` (and `pg<major>` to `COMPOSE_PROFILES`), then run `docker compose up -d`.

## Networking

- The dashboard is reachable **only through Caddy**. `basalt-app` sits on two project networks: `internal` (shared with the Postgres containers) and `edge` (shared with Caddy). It is deliberately not on `basalt_net`, so your own app containers cannot reach port 8080 directly. They could otherwise spoof `X-Forwarded-For` and get around the login throttle. Basaltdb trusts exactly one proxy hop: Caddy.
- The Postgres containers sit on `internal` and `basalt_net`. Ports and who may connect are covered under "Ports and the firewall" and "Connecting apps" below.

## Settings in `.env`

`bash init.sh` fills these, and `.env.example` has a comment on every key. The ones M2 added:

| Key | What it is for |
| --- | --- |
| `BASALT_PG_PORT_17`, `_18`, `_19` | The host port each Postgres server is published on (default 5417, 5418, 5419), IPv4 only. This is how apps hosted elsewhere reach a project. |
| `BASALT_INTERNAL_SUBNET`, `BASALT_APP_INTERNAL_IP` | The private network between the dashboard and the Postgres containers, and the dashboard's fixed address in it. `basalt_admin` may log in only from that address; a project's own user may log in from it only into its own database (or a temporary `basalt_restore_<id>` copy during a restore). Change them only if Compose says "Pool overlaps" (see below). |
| `BASALT_NET_SUBNET`, `BASALT_NET_GATEWAY` | The subnet and gateway of `basalt_net`. `init.sh` reads them from Docker; don't edit them by hand. |
| `TZ` | Your VPS time zone, for example `Europe/Berlin` (M3). Nightly backups run at this zone's 03:00. |

## Ports and the firewall

- Each Postgres server is published on the VPS (`0.0.0.0:5417`, `:5418`, `:5419` by default), whether or not any project needs it.
- Postgres itself decides who gets in. A project whose **internet access is off** is refused from the internet: its connection attempt fails with `pg_hba.conf rejects connection`. Turn internet access on for a project and Postgres lets that one project's user in, over TLS only, with its password.
- Docker's published ports bypass UFW (Docker writes its own iptables rules ahead of it), so **don't rely on UFW to close them**. If you want the ports closed at the network edge, use your VPS provider's firewall.
- At the provider's firewall, allow 5417–5419 only from the addresses of the hosts your outside apps run on. While no project has internet access on, you can close those ports there entirely: Docker apps on this VPS reach Postgres over `basalt_net` and don't use them.
- Basaltdb never mounts the Docker socket.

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

## Connecting the Postgres you already run

Basaltdb can manage databases in Postgres containers you already have on this VPS (Postgres 13 to 19). You get backups, restores, the SQL editor and health for them, and your apps keep the URL they use now. Connecting a server changes nothing on it.

**1. Let the container join Basaltdb's private network.** In that container's own Compose file, add `basalt_internal` next to the networks it already has:

```yaml
services:
  old-db:
    image: postgres:16
    networks: [default, basalt_internal]   # keep what was there; "default" if there was no networks: line

networks:
  basalt_internal:
    external: true
```

Run `docker compose up -d` there. That recreates the container, so its apps lose their connection for a few seconds: pick a quiet time. **Check first that its data is in a volume**, because recreating a container without one loses the data. Its Compose file needs a `volumes:` line that ends in `/var/lib/postgresql/data` for Postgres 17 and older, or `/var/lib/postgresql` for 18 and newer.

For a container you started with `docker run`, use `docker network connect basalt_internal <container>`. That needs no restart, but you have to do it again if you ever recreate the container.

It's this way round on purpose. If the dashboard joined your apps' network instead, every app there could reach its port without going through Caddy.

**2. Connect it.** Open **Server health → Connect existing server**:

- **Host:** the container's own name, as `docker ps` shows it (`myapp-db-1`, for example), not its service name in Compose. Two Compose files can both have a service called `db`, and that name would then lead to either of them. Basaltdb refuses a name that leads to more than one. **Port:** 5432, even if it's published under another number.
- **Superuser and password:** the container's `POSTGRES_USER` (`postgres` if you never set it) and `POSTGRES_PASSWORD`. Basaltdb needs a superuser so a restore can put every owner and permission back. The login is stored encrypted, like your project passwords.

**3. Pick databases.** The list shows each database with its size and owner. **Add** the ones to manage, and check **User your app connects as**: it's the user name in the app's `DATABASE_URL`. The database keeps its own name; only the project's name in Basaltdb follows Basaltdb's rules. The one called `postgres` isn't offered. If your app keeps its tables there, create a database for it and move them first.

**4. Enter the password** your app uses (on the project's Overview). Basaltdb checks it with Postgres before saving it. The SQL editor needs it; backups don't.

What is different for these projects:

- **No internet switch.** Who may connect is up to that server.
- **Backups keep every owner and permission**, because more than one user may own things in there.
- **Replace the current database** pauses the app by moving its database out of the way. Until the restore finishes, the app sees "database is not currently accepting connections". Everything about the database comes back: encoding, settings, permissions, connection limit.
- **Restore as new** makes an ordinary project on one of Basaltdb's own servers, with its own user. It fails if the database uses an extension Basaltdb's servers don't have (PostGIS, for example), or row security policies written for users of the old server. The message says which.
- **Moving the server** to a new Postgres (an upgrade by dump and restore, say): point **Server health → Edit connection** at it. Basaltdb notices it's a different server, checks that it has your databases, and asks you to confirm.
- **Remove from Basaltdb** forgets the project. The database, its users and its data stay.
- **If the VPS is lost**, `restore-from-storage` rebuilds Basaltdb's own projects only. These stay in the list, and you can restore their backups as new projects.
- **The slowest query** shows only if that server already has `pg_stat_statements`. Basaltdb doesn't add it.

The private network is small: about 8 of your own containers fit safely. For more, choose a larger range first (see "If Compose reports “Pool overlaps”" for how), for example `10.213.47.0/26`.

### Give an app its own login

If a project says **Shared login**, its user is a superuser, or is used for other databases too. Changing its password would lock those out as well, so Basaltdb won't. It also opens SQL tabs read-only, because a query there could reach the other databases.

To separate them, give the app a user of its own. Take a backup first, and pick a quiet time: the app has to switch to the new user right after.

1. In `psql`, as the superuser and **connected to the app's database** (`\c shop`), create the user. Use your own names and a long password:

   ```sql
   create role shop_app login password '<long random password>';
   alter database shop owner to shop_app;
   grant all on schema public to shop_app;
   ```

2. Hand over the tables, views, sequences and types. This prints one `alter` line for each. Check the list, then run it (in `psql`, type `\gexec` instead of the last `;` to print and run it in one go):

   ```sql
   select format('alter table %I.%I owner to shop_app;', n.nspname, c.relname)
   from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid
                     and (d.deptype = 'e' or c.relkind = 'S' and d.deptype in ('a', 'i')))
   union all
   select format('alter type %I.%I owner to shop_app;', n.nspname, t.typname)
   from pg_type t join pg_namespace n on n.oid = t.typnamespace
   where n.nspname = 'public' and t.typtype in ('e', 'd')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e');
   ```

   If the app keeps tables in another schema, repeat this with that schema's name, and run `alter schema <name> owner to shop_app;` too. Functions stay with their old owner and keep working.

3. Put the new user and password in the app's `DATABASE_URL`, restart it, and check that it works.
4. In Basaltdb, remove the project and add the database again with the new user.

## Using the SQL editor

Open a project and click **SQL Editor** in the sidebar. Type a query and press **Ctrl + Enter** (or **Run**). If you select part of the text, only that part runs.

**Queries run as the project's own user**, never as the admin. The editor can do what your app's `DATABASE_URL` can do, and nothing more: it can't reach another project's database.

**Limits**, so a query can't take your live app down with it:

- **Time:** a run stops after 60 seconds, counted over all its statements. Change it per project in the project's **Settings → Limits** (1–600 seconds).
- **Locks:** a statement waits at most 10 seconds for a table that's in use, then gives up. Without that, an `ALTER TABLE` waiting behind a long query would make every query your app sends to that table wait too. If it happens, try again at a quiet time.
- **At once:** at most 3 runs per project. Leaving the editor page, or closing the browser tab, cancels what is still running in it.
- **Rows:** the grid shows the first 1,000. **Export CSV** and **Copy as JSON** go up to 100,000 when the run was one plain `SELECT` (Basaltdb runs it again, read-only); for anything else they give you the rows on screen, and the page says so. A query stops once the grid is full, so a `SELECT` that calls a function on every row (say, one that sends or deletes something) runs it only for about the rows you see. The page says so when that happens.
- **Exports:** the time limit counts how long Postgres works on the export, not how long you take to download it. One download may take up to 10 minutes.
- **Size:** one row or value over 64 MB can't be shown or exported. Choose fewer columns, or part of one with `left(column, 1000)`.

`COPY … TO STDOUT` and `COPY … FROM STDIN` don't work here. Use **Export CSV**, or `psql` for loading files.

**Several statements** run all-or-nothing: if one fails, the ones before it are undone. If you write `BEGIN` and `COMMIT` yourself, the text runs exactly as you wrote it.

**Read-only tabs.** Each tab is either **Read & write** or **Read-only**. Postgres itself refuses changes in a read-only tab, so it's the safe choice while you only look around.

**The safety check.** In a Read & write tab, Basaltdb asks you to type the project name before it runs:

- a `DELETE` or `UPDATE` with no `WHERE`
- a `TRUNCATE`
- any `DROP`, and `ALTER TABLE … DROP COLUMN`

The dialog shows about how many rows it affects and the newest backup you could restore. It reads the query, not what the query sets off, so it **doesn't catch**:

- a `WHERE` that matches everything (`where true`)
- deletes inside a function or a `DO` block
- rows removed by `ON DELETE CASCADE`
- `MERGE … THEN DELETE`

Before a risky change, click **Back up now** on the project's Backups page.

**Postgres 19 projects.** The check reads Postgres 18's syntax. If it can't read a query on a Postgres 19 project, it asks for the project name to be safe, even if the query is harmless. Run such a statement on its own: Basaltdb can't split text it can't read, and Postgres refuses several statements sent as one. The same goes, on any version, for a query too deeply nested to check.

**What is kept, and where:**

- **Saved queries** (up to 200 per project) and **History** (the last 500 runs per project, with each query's first 20,000 characters) are in Basaltdb's own database, so its nightly backup includes them. Deleting the project deletes them.
- **Open tabs** stay in your browser, on that computer only. Two windows on the same project share them: what you type, open or close in one shows in the other.
- **The Activity log** (Settings → Activity log) records every Read & write run as `sql.run` and every confirmed safety check as `sql.guard_override`, with the start of the query. If you type a password into a query, it ends up in History and in the log.

## Looking through tables

Open a project and click **Tables** in the sidebar, then pick a table. You see its rows, 50 to a page.

- **Click a column's name** to sort by it. Click again for the other direction, and once more to go back.
- **Add filter** takes a column, a comparison and a value. Every filter has to match. "contains" and "starts with" work on any type and ignore upper and lower case.
- **Open in SQL Editor** opens the same rows as a query, in a read-only tab. To change data, use the SQL editor: this page never can.

It reads as the project's own user, so it shows what your app can see. For a database you connected from an existing server, it needs the app's password first. Long values are cut at 2,000 characters, and pages stop at row 100,000; add a filter to see further.

## Monitoring

**Monitoring** in a project's sidebar shows:

- **Connections** over the last 24 hours, and the project's limit once you get near it
- **Storage** over the last 30 days
- **Cache hits**: how much of what the database read came from memory. If it stays below about 95 % on a busy database, the server may need more memory.
- **Running now**: each query with how long it has been running, and a **Cancel** button. Your app sees "canceling statement due to user request". An "open transaction" has nothing to cancel, but it can hold locks; the app has to end it.
- **Slowest queries**: the ten with the highest average time. On a server you connected, this needs the `pg_stat_statements` extension.

Basaltdb takes a sample every minute and keeps 30 days. A gap in a chart means nothing could be sampled then: Basaltdb or the server was down.

## Finding your way

**Ctrl + K** (⌘K on a Mac) opens a search that goes to any page or project. Inside a project it finds its tables too.

## Backups

Every project is backed up every night (03:00 in your `TZ`), and you can click **Back up now** at any time. Basaltdb also backs a project up on its own before it deletes it and before it replaces it from a backup. Each project keeps its backups for its retention period (Settings → Backups sets the default), and Basaltdb always keeps the newest 3 good ones.

**Out of the box, backups stay on the VPS**, in the `backups` Docker volume. That protects you against mistakes (a bad migration, a wrong `DELETE`), **not against losing the VPS**. Backups to the VPS stop while free disk would drop below 15%, because your live databases share that disk.

**Set up Cloudflare R2 in Settings → Backups:**

1. In Cloudflare, create a bucket.
2. Go to R2 → **Manage API tokens** and create a token with **Object Read & Write**, applied to that bucket only.
3. Copy the **Account ID**, **Access Key ID** and **Secret Access Key** into the page.
4. Click **Test connection**, then **Save**.

- The keys are typed only on that page, never into `.env`. Basaltdb keeps them encrypted in its own database and never shows the secret again.
- **Also save them in your password manager, next to the recovery kit.** If the VPS is lost, `restore-from-storage` asks for them, because the copy in Basaltdb's database is gone with the VPS.
- Other S3-compatible services go under **Other S3**:
  - Backblaze B2: `https://s3.<region>.backblazeb2.com`, with the region as B2 shows it.
  - AWS S3.
  - Wasabi.
  - R2 buckets in the EU jurisdiction: `https://<account>.eu.r2.cloudflarestorage.com`.
- Don't add bucket lifecycle rules that delete objects sooner than your retention. Basaltdb deletes expired backups itself.
- The storage key can read every dump, so keep it scoped to this one bucket.
- Switching storage changes only where **new** backups go. Backups already on the VPS stay listed and restorable until they expire.

**Restoring.** On a project's Backups page, each backup offers two restores:

- **Restore as new** creates a separate project from it. Your apps aren't touched.
- **Replace the current database** works in four steps, and if any of them fails, the live database is left as it was:
  1. Basaltdb loads the backup into a fresh copy and checks it while your app keeps running.
  2. It **pauses your app's connections** while it takes a "Before restore" backup of the database as it is at that moment. That backup is the undo copy, and it misses no write. The pause lasts as long as that backup takes: seconds for small databases, minutes for large ones.
  3. It swaps the fresh copy in.
  4. Apps reconnect.

Restores log in as the project's own user, so nothing inside a backup can act with more rights than the app had.

## Time zone and schedule

`TZ` in `deploy/.env` sets the zone for the nightly run (for example `TZ=Europe/Berlin`) and is applied with `docker compose up -d`. You can change the time, switch nightly backups off for the whole server, or turn them off for one project (its Backups page). "Off" stops only the nightly run: **Back up now** and the automatic backups before a delete or a replace still happen. If Basaltdb was down at the scheduled time, it catches up when it starts.

## If the VPS is lost

Disaster recovery needs **cloud storage**: backups that were only on the VPS are lost with it. You need the recovery kit (`BASALT_SECRET_KEY`) and your R2 or S3 keys.

On a new VPS:

1. Install Basaltdb as in "Install". Before you run `init.sh`, create `deploy/.env` from `.env.example` and put the recovery-kit value in `BASALT_SECRET_KEY` (`init.sh` keeps a key that is already set). Set the same `BASALT_PG_VERSIONS`, `BASALT_PG_PRIMARY_VERSION`, `COMPOSE_PROFILES` and `TZ` as before.
2. Run `bash init.sh`, then `docker compose up -d --build`.
3. **Don't open the setup page.** Recovery brings back your old admin account.
4. Type the storage secret without it showing on screen or landing in your shell history:

   ```
   read -rs S3_SECRET
   ```

5. Run the recovery. For Cloudflare R2:

   ```
   printf '%s\n' "$S3_SECRET" | docker compose exec -T basalt-app basalt restore-from-storage \
     --account-id <account id> --bucket <bucket> --access-key-id <access key id>
   ```

   For other S3 services, use `--endpoint <https://…>` and `--region <region>` instead of `--account-id`. Add `--prefix <folder/>` if you set a folder.
6. `docker compose restart basalt-app`.
7. Sign in with your old password and authenticator.
8. Point your apps (or their DNS) at the new VPS. Projects keep their names, users and passwords, so only the host changes.

What to expect:

- The command refuses to run on an install that already has an account or projects, and it never overwrites a project database or user it finds already on a server.
- If a project's Postgres version isn't turned on, it stops before changing anything and tells you which version to add.
- If it stops partway (for example your SSH session drops), run the same command again, with the same storage and folder. It continues where it stopped and keeps the projects it already finished. Until it has finished, the dashboard waits instead of starting and says so in its log (`docker compose logs basalt-app`). The container stays up, so the same `docker compose exec` command still works, even after a reboot. Restart `basalt-app` only once the command prints “Restart the dashboard now”.

**Lost the recovery kit too?** Add `--without-key`:

- The recovery list's signature can't be checked then, so use it only with a bucket you control.
- Projects get **new passwords**: copy each new URL from the dashboard into its app.
- There is no admin account afterwards: open the setup page with the setup token from `deploy/.env` and set one up.

**By hand, without Basaltdb.** Each backup is a standard `pg_dump` custom-format file. Download one from the dashboard (or the bucket) and restore it into an empty database as that database's own user:

```
pg_restore --no-owner --no-acl --single-transaction --exit-on-error -d "<connection URL>" <file>.dump
```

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

## Upgrading from M4

Run these in `deploy/`:

```
git pull
docker compose up -d --build basalt-app
```

Only the dashboard restarts. There is nothing to change in `.env`. For what's new, see "Connecting the Postgres you already run", "Looking through tables" and "Monitoring".

## Upgrading from M3

Run these in `deploy/`:

```
git pull
docker compose up -d --build basalt-app
```

Only the dashboard restarts, so your apps keep their connections. There is nothing to change in `.env`, and the Postgres servers don't need a restart. For what's new, see "Using the SQL editor", "Connecting the Postgres you already run", "Looking through tables" and "Monitoring".

Coming from M2? Follow "Upgrading from M2" instead: it brings you to the newest version in one go.

## Upgrading from M2

Run these in `deploy/`:

```
git pull
bash init.sh
docker compose up -d --build
```

`init.sh` creates no new secrets. `up -d --build` also creates the new `backups` volume. No `down` is needed.

Then restart each Postgres server once, so it picks up M3's access rules (restores log in as the project's own user). Without this, every restore is refused. Each restart drops that version's connections for a few seconds, so do it at a quiet time, one version at a time:

```
docker compose restart basalt-pg18
docker compose restart basalt-pg17
```

Restart only the versions you run (the `pg…` names in `COMPOSE_PROFILES`). Then add `TZ=<your zone>` to `.env` (without it, nightly backups run at 03:00 UTC) and run `docker compose up -d` again, and set up backup storage (see "Backups").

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
