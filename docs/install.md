# Installing Basaltdb

Basaltdb is a self-hosted Postgres dashboard that runs on your VPS as a Docker Compose service in [Dokploy](https://dokploy.com). Its commands, containers, folders and settings are called `basalt`. This guide covers milestones M1 to M6: the dashboard, one Postgres container per enabled major version, projects (a database and user per app) with their access rules and an audit log, backups with restore and disaster recovery, the SQL editor, connecting the Postgres servers you already run, a tables browser and monitoring.

## What you need

- A VPS with [Dokploy installed](https://docs.dokploy.com/docs/core/installation), and 2 GB of RAM or more: building the dashboard needs it. With 2 GB, add swap as Dokploy's page shows.
- A domain for the dashboard whose DNS **A record** points at the VPS.
  - Add an A record only, **no AAAA record**: IPv6 connections would all look like one visitor to the login throttle.
  - Don't put a proxying CDN in front of it (in Cloudflare, set the record to "DNS only"): every visitor would look like the CDN, and one throttle would cover them all.
- This repo on GitHub.

## Install

There is one thing to deploy. The server and the web pages are built into one container, `basalt-app`, which serves both on the same domain; the Postgres servers start beside it.

1. **Make the settings.** On the VPS, as root, with Dokploy installed and your own domain in the last line:

   ```
   mkdir -p /root/basaltdb && cd /root/basaltdb
   curl -fsSLO https://raw.githubusercontent.com/Hyacinth-Chidi/Basaltdb/main/deploy/init.sh
   bash init.sh db.example.com
   ```

   It makes the passwords and keys, reads the addresses of Dokploy's network, and prints a block of settings. It also installs a small service that starts Basaltdb's databases after a reboot (see "After a reboot"). You can run it again safely: it keeps every value it made, in `/root/basaltdb/.env`.

   Don't paste a `deploy/.env` made on your own computer instead: it has that computer's address and network, so logins and the databases would refuse to work.
2. **Create the service.** In a Dokploy project, add a **Docker Compose** service (not Stack).
3. **Connect the repo.** In the service's **Settings → Source**, choose **Git**, with the URL `https://github.com/Hyacinth-Chidi/Basaltdb.git` and the branch `main`. Set the **Compose Path** to `./deploy/docker-compose.yml`, and turn **Autodeploy** off, so a push doesn't change a running install by itself. (If you make the repo private, connect it with Dokploy's GitHub provider instead, and copy `init.sh` to the VPS yourself.)
4. **Paste the settings** into the **Environment** tab and save. Leave **Create .env file** on. Before the first deploy, choose your Postgres versions (see "Choose Postgres versions").
5. **Add the domain** under **Settings → Networking → Domains**: service `basalt-app`, your domain, port `8080`, HTTPS on with a Let's Encrypt certificate. It must be the domain you gave `init.sh`.
6. Click **Deploy**. The first build takes a few minutes.
7. Open `https://<your domain>`. Enter the setup token (`BASALT_SETUP_TOKEN` in the Environment tab), your email and a password of at least 12 characters. You sign in with that email; Basaltdb never sends anything to it.
8. The other steps are optional. **Skip for now** passes the authenticator, which you can add later in **Settings → Account**. Then copy the **recovery kit** (see "Save the recovery kit") and finish setup.

**Two-factor authentication is worth turning on.** The dashboard is on the internet and can read and delete every database. Without an authenticator, your password is all that protects them, so make it long and use it nowhere else.

Already running Postgres, in Dokploy or in other containers? See "Connecting the Postgres you already run" once you're set up.

## Before your live apps depend on it

Work through this once, in order. Live apps move onto Basaltdb only at the end, after a backup has left the VPS.

1. In **Settings → Backups**, set up **Cloudflare R2** (see "Backups" below): **Test connection**, then **Save**.
2. Create a throwaway project, put a row in it, click **Back up now**, then **Restore as new** from that backup and check the row is there. Delete both projects afterwards.
3. **Reboot the VPS once** (`reboot`). Two minutes later, the dashboard must open and **Server health** must show every server online. If not, see "After a reboot".
4. Wait for the first nightly run after saving R2 (03:00 in your `TZ`). That run writes Basaltdb's own data and the recovery list to the bucket, and `restore-from-storage` needs both to rebuild a lost VPS: until then the bucket holds only project backups. The next morning, check that **Settings → Backups** shows last night's run with the recovery list ✓.
5. Only now move live apps onto Basaltdb.

## What to leave alone in Dokploy

- **Cleaning up volumes** deletes every volume that no container uses. A Postgres version you turned off keeps its data in such a volume. The other cleanups (images, build cache, stopped containers) are fine.
- **Deleting the service** with its volumes deletes every database in it.
- **Pull latest images on deploy** (Settings → Deploy): leave it off, or a deploy can restart your databases.
- **Networks** (Settings → Networking): Basaltdb's containers need the ones they have. Don't detach them from `dokploy-network`.

## Save the recovery kit

The kit is `BASALT_SECRET_KEY`. Setup shows it with a copy button.

- Put it **off the VPS**, for example in a password manager.
- It is also in Dokploy's Environment tab and in `/root/basaltdb/.env`, but a lost VPS takes both with it.
- Without it, the stored 2FA secrets and project passwords cannot be decrypted. Every secret would have to be reset from the dashboard.
- If you set up an authenticator, also store the 10 recovery codes you are shown. Each works once, in place of a 6-digit code.

## Choose Postgres versions

Three lines on Basaltdb's **Environment** tab in Dokploy work together. `init.sh` turns on Postgres 18 alone:

```
BASALT_PG_VERSIONS=18
BASALT_PG_PRIMARY_VERSION=18
COMPOSE_PROFILES=pg18
```

Each version uses roughly 100–150 MB of RAM at rest, so match the list to your VPS.

- `BASALT_PG_VERSIONS`: the majors Basaltdb manages. Compose defines 17, 18 and 19.
- `BASALT_PG_PRIMARY_VERSION`: the server that holds Basaltdb's own `basalt` database. Pick it at install and keep it.
- `COMPOSE_PROFILES`: which containers Compose starts. It **must list `pg<major>` for every version in `BASALT_PG_VERSIONS`**, or Basaltdb waits for a server that never starts.

To turn on another version, add it to both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES` (for example `17,18` and `pg17,pg18`), save, and click **Deploy**. Settings → Postgres versions prints the exact lines. The versions already on keep running.

Each version has its own volume (`pg<major>_data`). Removing a version from `COMPOSE_PROFILES` does not stop a container that is already running. To turn one off, also stop its container on the service's **Containers** tab; the data stays in the volume.

**Turn a version off only when it has no projects.** Its projects' apps lose their database the moment the container stops. Delete the version's projects in the dashboard first (Settings → Postgres versions shows each version’s project count), then remove it from both `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES`, deploy, and stop its container. If `BASALT_PG_VERSIONS` leaves out a version that still has projects, Basaltdb refuses to start and names the version: add it back to `BASALT_PG_VERSIONS` (and `pg<major>` to `COMPOSE_PROFILES`), then deploy.

## Networking

- **Dokploy's Traefik serves the dashboard**, with the domain and certificate you set in Dokploy. The dashboard publishes no port of its own.
- **Everything in Dokploy shares one network**, `dokploy-network`, and so do the dashboard and its Postgres servers. That's how your apps reach their databases. It also means any app of yours can open the dashboard's port without going through Traefik, so Basaltdb believes only Traefik about who a visitor is. Anybody else counts as their own container, and can't get around the login throttle by making up addresses.
- **The dashboard manages Postgres over a private network** that only Basaltdb's own containers are on. Postgres refuses the admin user from anywhere else.

## Settings

`init.sh` makes these, and `deploy/.env.example` has a comment on every key. They live on Basaltdb's **Environment** tab in Dokploy; **Deploy** applies a change.

| Key | What it is for |
| --- | --- |
| `BASALT_PUBLIC_ORIGIN` | `https://` and the dashboard's domain, exactly as you open it. If you change the domain in Dokploy, change it here too, or every login is refused. |
| `BASALT_PG_PORT_17`, `_18`, `_19` | The host port each Postgres server is published on (default 5417, 5418, 5419), IPv4 only. This is how apps hosted elsewhere reach a project. |
| `BASALT_INTERNAL_SUBNET`, `BASALT_APP_INTERNAL_IP` | The private network between the dashboard and the Postgres containers, and the dashboard's fixed address in it. `basalt_admin` may log in only from that address; a project's own user may log in from it only into its own database (or a temporary `basalt_restore_<id>` copy during a restore). Change them only if the deploy says "Pool overlaps" (see below). |
| `BASALT_NET_SUBNET`, `BASALT_NET_GATEWAY` | The subnet and gateway of `dokploy-network`. `init.sh` reads them from Docker; don't edit them by hand. |
| `BASALT_TRUST_PROXY` | The container name of the proxy in front. You need it only if yours isn't Dokploy's `dokploy-traefik`. |
| `TZ` | Your time zone, for example `Africa/Lagos`. Nightly backups run at this zone's 03:00. `init.sh` takes the VPS's own. |

## Ports and the firewall

- Each Postgres server is published on the VPS (`0.0.0.0:5417`, `:5418`, `:5419` by default), whether or not any project needs it.
- Postgres itself decides who gets in. A project whose **internet access is off** is refused from the internet: its connection attempt fails with `pg_hba.conf rejects connection`. Turn internet access on for a project and Postgres lets that one project's user in, over TLS only, with its password.
- Docker's published ports bypass UFW (Docker writes its own iptables rules ahead of it), so **don't rely on UFW to close them**. If you want the ports closed at the network edge, use your VPS provider's firewall.
- At the provider's firewall, allow 5417–5419 only from the addresses of the hosts your outside apps run on. While no project has internet access on, you can close those ports there entirely: apps on this VPS reach Postgres over `dokploy-network` and don't use them.
- Basaltdb never mounts the Docker socket.

## Connecting apps

Each project has a connection URL and ready-made snippets (`.env`, Prisma, Drizzle, Node, psql) on its Overview page. Pick the case that matches where your app runs.

**Apps in Dokploy on this VPS.** Copy the "App on this VPS" URL (host `basalt-pg<major>`, port 5432) into the app's Environment tab as `DATABASE_URL`, and deploy it. Internet access can stay off. In a Docker Compose service, Dokploy puts only the services with a domain on `dokploy-network`; add it to another one that needs the database, as below.

**Other containers on this VPS.** Let them join `dokploy-network`:

```yaml
services:
  my-app:
    image: my-app
    environment:
      DATABASE_URL: postgresql://<user>:<password>@basalt-pg18:5432/<database>
    networks: [default, dokploy-network]
    labels: { basalt.stack: "1" }   # so it is started after a reboot too (see "After a reboot")

networks:
  dokploy-network:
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

Basaltdb can manage databases in Postgres servers you already have on this VPS (Postgres 13 to 19). You get backups, restores, the SQL editor and health for them, and your apps keep the URL they use now. Connecting a server changes nothing on it.

**1. Make sure Basaltdb can reach it.**

- **A database you made in Dokploy** is ready as it is. Open it in Dokploy and look at **Internal connection**.
- **Any other container** has to join `dokploy-network` first. In its own Compose file, next to the networks it already has:

  ```yaml
  services:
    old-db:
      image: postgres:16
      networks: [default, dokploy-network]   # keep what was there; "default" if there was no networks: line
      labels: { basalt.stack: "1" }          # so it is started after a reboot too (see "After a reboot")

  networks:
    dokploy-network:
      external: true
  ```

  Run `docker compose up -d` there. That recreates the container, so its apps lose their connection for a few seconds: pick a quiet time. **Check first that its data is in a volume**, because recreating a container without one loses the data. Its Compose file needs a `volumes:` line that ends in `/var/lib/postgresql/data` for Postgres 17 and older, or `/var/lib/postgresql` for 18 and newer.

**2. Connect it.** Open **Server health → Connect existing server**:

- **Host:** for a database in Dokploy, the **Host** under Internal connection. For another container, its own name, as `docker ps` shows it (`myapp-db-1`, for example), not its service name in Compose. Two Compose files can both have a service called `db`, and that name would then lead to either of them. Basaltdb refuses a name that leads to more than one.
- **Port:** 5432, even if it's published under another number.
- **Superuser and password:** for a database in Dokploy, its **User** and **Password**. Otherwise the container's `POSTGRES_USER` (`postgres` if you never set it) and `POSTGRES_PASSWORD`. Basaltdb needs a superuser so a restore can put every owner and permission back. The login is stored encrypted, like your project passwords.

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

- The keys are typed only on that page, never into Dokploy. Basaltdb keeps them encrypted in its own database and never shows the secret again.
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

`TZ` on the Environment tab sets the zone for the nightly run (for example `TZ=Africa/Lagos`); **Deploy** applies it. You can change the time, switch nightly backups off for the whole server, or turn them off for one project (its Backups page). "Off" stops only the nightly run: **Back up now** and the automatic backups before a delete or a replace still happen. If Basaltdb was down at the scheduled time, it catches up when it starts.

## If the VPS is lost

Disaster recovery needs **cloud storage**: backups that were only on the VPS are lost with it. You need the recovery kit (`BASALT_SECRET_KEY`) and your R2 or S3 keys.

On a new VPS:

1. Install Dokploy, then follow "Install" up to step 5. On the Environment tab, **before the first deploy**, replace the value of `BASALT_SECRET_KEY` with the one from your recovery kit (and in `/root/basaltdb/.env`, so both agree). Set `BASALT_PG_VERSIONS`, `BASALT_PG_PRIMARY_VERSION`, `COMPOSE_PROFILES` and `TZ` as they were.
2. Click **Deploy**, and open a terminal on the VPS (`ssh root@<VPS address>`) for the rest.
3. **Don't open the setup page.** Recovery brings back your old admin account.
4. Type the storage secret without it showing on screen or landing in your shell history:

   ```
   read -rs S3_SECRET
   ```

5. Run the recovery. For Cloudflare R2:

   ```
   printf '%s\n' "$S3_SECRET" | docker exec -i $(docker ps -qf label=com.docker.compose.service=basalt-app) basalt restore-from-storage \
     --account-id <account id> --bucket <bucket> --access-key-id <access key id>
   ```

   For other S3 services, use `--endpoint <https://…>` and `--region <region>` instead of `--account-id`. Add `--prefix <folder/>` if you set a folder.
6. Restart the dashboard: `docker restart $(docker ps -qf label=com.docker.compose.service=basalt-app)`.
7. Sign in as before, with your old password (and authenticator, if you had one).
8. Point your apps (or their DNS) at the new VPS. Projects keep their names, users and passwords, so only the host changes.

What to expect:

- The command refuses to run on an install that already has an account or projects, and it never overwrites a project database or user it finds already on a server.
- If a project's Postgres version isn't turned on, it stops before changing anything and tells you which version to add.
- If it stops partway (for example your SSH session drops), run the same command again, with the same storage and folder. It continues where it stopped and keeps the projects it already finished. Until it has finished, the dashboard waits instead of starting and says so in its log (the service's **Logs** tab). The container stays up, so the same `docker exec` command still works, even after a reboot. Restart `basalt-app` only once the command prints “Restart the dashboard now”.

**Lost the recovery kit too?** Add `--without-key`:

- The recovery list's signature can't be checked then, so use it only with a bucket you control.
- Projects get **new passwords**: copy each new URL from the dashboard into its app.
- There is no admin account afterwards: open the setup page with the setup token from the Environment tab and set one up.

**By hand, without Basaltdb.** Each backup is a standard `pg_dump` custom-format file. Download one from the dashboard (or the bucket) and restore it into an empty database as that database's own user:

```
pg_restore --no-owner --no-acl --single-transaction --exit-on-error -d "<connection URL>" <file>.dump
```

## After a reboot

Dokploy's network comes back a moment after Docker does. Docker tries to start each container only once, so the ones on that network, Basaltdb's databases included, can fail and stay down. Dokploy handles that for its own Traefik. For Basaltdb, `init.sh` installs a service that looks every minute for containers labelled `basalt.stack` that Docker failed to start, and starts them. A container you stopped yourself stays stopped.

To see whether it's there and what it did:

```
systemctl list-timers basaltdb-boot.timer
journalctl -u basaltdb-boot.service -b
```

If it isn't, run `bash /root/basaltdb/init.sh` as root again.

## If `dokploy-network` is recreated

Postgres's access rules are built from that network's real subnet and gateway. If you ever delete and recreate it, or reinstall Dokploy, run `bash /root/basaltdb/init.sh` again, copy the new `BASALT_NET_SUBNET` and `BASALT_NET_GATEWAY` lines into the Environment tab, and deploy. Until then your apps are refused.

## If a deploy says "Pool overlaps"

The private network uses a fixed subnet (`10.213.47.0/28`). If another network on the VPS already uses that range, change `BASALT_INTERNAL_SUBNET` and `BASALT_APP_INTERNAL_IP` on the Environment tab to a free `/28` and an address inside it, then deploy.

## Locked out?

Lost your password or authenticator? `reset-admin` removes the admin account so first-run setup can be repeated (you enter the setup token from the Environment tab again and choose a new email and password). There is no reset by email. On the service's **Containers** tab in Dokploy, open a **Terminal** on `basalt-app` and run:

```
basalt reset-admin
```

Locked out by too many wrong attempts? The login throttle lives in memory, so **Restart** on `basalt-app`, in the same place, clears it.

## Updating

Push the new version to GitHub, then click **Deploy** in Dokploy. Database migrations run on start.

The dashboard restarts. Your databases keep running, and so do your apps' connections, unless the update changes the Postgres servers themselves (a newer minor release, say): then each restarts once, which takes a few seconds. Moving data to a newer Postgres major is a backup followed by a restore into that version's server.
