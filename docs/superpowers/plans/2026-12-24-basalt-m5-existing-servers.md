# Basalt M5 (Existing servers) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner connects the Postgres containers they already run, picks which databases to manage, and gets backups, restores, the SQL editor and settings for them, without Basalt changing anything it wasn't asked to.

**Architecture:** A connected server is a row in `server` with sealed superuser credentials. Everything that found a server by its major version now finds it by a `ServerRef`: a major for Basalt's own servers, `{ connectedId }` for a connected one. Adopted databases are ordinary project rows with `source = 'adopted'`, and the few operations that must differ (delete, restore over, password, limits, internet access) branch on that.

**Tech Stack:** as M1–M4; no new dependency.

**Spec:** `docs/superpowers/specs/2026-12-19-basalt-postgres-dashboard-design.md` §8.7, §8.10, §9, §10

## Global Constraints

- Basalt never drops an adopted database or its users. Removing the project only forgets it.
- Connected credentials are sealed with `BASALT_SECRET_KEY` (AES-256-GCM); they never reach the browser, a log or an error.
- New projects are created only on managed servers.
- An adopted database keeps its name unchanged; the project's name follows the usual rules (3–40 characters).
- Basalt doesn't write a connected server's `pg_hba`, so the internet-access switch is hidden and refused for adopted projects.
- Limited mode disables password reset and connection limit, and opens SQL tabs Read-only.
- No Docker socket. `basalt-app` stays off networks the owner's apps are on.

## Decisions (each with what it costs if wrong)

1. **The existing container joins Basalt's private network, not the other way round.** The spec had `basalt-app` join the existing container's network. Apps on that network could then reach the dashboard's port directly and fake `X-Forwarded-For` to dodge the login throttle, the very thing the Compose file guards against. *Cost:* one `networks:` entry in the other Compose file instead of in Basalt's.
2. **"Can log into other databases too" means it is really used that way.** Postgres lets every role connect to every database by default, so read literally every project would be limited. A login is shared when it owns another database, was granted `CONNECT` on one by name, or has a session on one right now. *Cost:* a shared login that shows none of these isn't noticed; the check runs again right before a password reset or limit change.
3. **Deleting an adopted project is "Remove from Basalt".** The database, its users and its data stay as they are. Its backups expire after its retention period. *Cost:* dropping the database itself is done by hand.
4. **Restore over an adopted database renames the live one away first, then takes the "Before restore" backup of it.** (An empty database holds its name meanwhile: see the decisions.) A connection limit can't pause a superuser login; a database that isn't there under its name pauses everyone. The pause lasts as long as that backup. *Cost:* during it apps see "database does not exist" instead of "too many connections".
5. **That restore runs as the server's superuser**, because only that can put back other owners and grants (§8.7). *Cost:* code inside the backup runs with that server's superuser rights. It is that server's own backup, checked against its checksum, and it never touches Basalt's own servers.
6. **The replacement database is made with the same encoding, locale, grants, settings and connection limit** as the live one. If any can't be copied, the restore stops before the app is paused.
7. **"Restore as new" puts an adopted backup on a managed server** as its own user. *Cost:* a database that needs a superuser-only extension (PostGIS, say) can't be restored that way; the error says which.
8. **Disaster recovery leaves adopted projects in the list but restores nothing for them:** their server isn't Basalt's to rebuild. Their backups can be restored as new. The recovery command says so.
9. **A connected server that comes back on a newer major is simply updated**, not reported as a mismatch. Supported: 13 and newer.
10. **Basalt never adds `pg_stat_statements` to a connected server.** If it's there, the slowest query shows.

## Review Focus

- A database or role name with uppercase, quotes, spaces or a hyphen: every statement quotes it, and backups, restores and the editor work.
- Two adopted databases with the same login: both can be adopted; neither offers a password reset.
- A restart in the middle of a restore over an adopted database: the live database gets its name back.
- The same server connected twice, or one of Basalt's own: refused, by the server's system identifier.
- Wrong or changed superuser password: the server shows offline with the reason, projects show "unreachable", and nothing else on the page breaks.

---

## File structure

| File | Responsibility |
| --- | --- |
| `server/src/db/migrations/007_connected_servers.sql` | constraint change, `limited_reason`, `connection_limit` −1 |
| `server/src/servers/ref.ts` | `ServerRef`, and naming one for messages |
| `server/src/servers/connected.ts` | the connected servers: load, seal, connect, change, disconnect |
| `server/src/servers/inspect.ts` | what a server holds: its databases, their logins, why one is limited |
| `server/src/projects/adopt.ts` | adopt a database; enter its password; remove it |
| `server/src/projects/adopted-db.ts` | the SQL for replacing an adopted database |
| `server/src/http/connected-routes.ts` | the routes |
| `web/src/components/servers/ConnectServerDialog.tsx`, `AdoptDialog.tsx` | connect, then pick databases |
| `web/src/components/projects/EnterPasswordDialog.tsx`, `LimitedNotice.tsx` | password entry; the shared-login notice |

---

### Task 1: Run the database tests without Docker

**Files:** Create `server/test/helpers/native-pg.ts`; modify `server/test/helpers/pg.ts`, `docker-pg-tools.ts`, `app.ts`.

**Produces:** with `BASALT_TEST_PG_HOME=<folder holding 13/, 16/, 17/, 18/, 19/, each a Postgres install>`, `startPg(major)` runs `initdb` and `postgres` from there on a free port of 127.0.0.1, and `DockerPgTools` runs the newest `pg_dump` / `pg_restore` there. Without the variable, nothing changes.

- [ ] `startPg(18)` returns a server that answers `show server_version_num`, with `pg_stat_statements` preloaded and SCRAM passwords
- [ ] `stop()` ends it and removes its data folder
- [ ] The existing integration tests that need only Postgres pass with it; list the ones that still need Docker
- [ ] Commit

### Task 2: `ServerRef`, connected servers, and the directory

**Interfaces — produces:**

```ts
export type ServerRef = number | { connectedId: number };                 // servers/ref.ts
export interface ConnectedServer { id: number; name: string; host: string; port: number; user: string; password: string; majorVersion: number }
export class ConnectedServers {                                           // servers/connected.ts
  load(): Promise<void>; get(id: number): ConnectedServer; list(): ConnectedServer[];
  test(i: ConnectInput): Promise<ServerTestResult>;
  connect(i: ConnectInput, ctx: { ip: string }): Promise<number>;
  change(id: number, i: ConnectPatch, ctx: { ip: string }): Promise<void>;
  disconnect(id: number, ctx: { ip: string }): Promise<void>;
}
AdminPools.get(ref: ServerRef); AdminPools.withDatabase(ref: ServerRef, db, fn); AdminPools.drop(ref: ServerRef)
ProjectRow.server: ServerRef; ProjectRow.limitedReason: LimitedReason | null
```

- [ ] Tests first: connect stores sealed credentials (`admin_credentials_enc` doesn't contain the password); a non-superuser is refused; the same server twice is refused; one of Basalt's own is refused; disconnect is refused while it has projects
- [ ] Implement; `npm test -w server` stays green
- [ ] Commit

### Task 3: Look inside a server and adopt databases

**Interfaces — produces:** `GET /api/servers/:id/databases → AdoptableDatabases`, `POST /api/servers/:id/adopt {dbName, name, roleName} → ProjectSummary`, `POST /api/projects/:name/password {password} → 204`.

- [ ] Tests first: templates and `postgres` aren't listed; owner detected; superuser login → `superuser`; a role owning two databases → `shared`; Basalt's admin user → `basalt_admin`; a plain login → not limited; `"Weird DB"` adopts unchanged with a suggested name `weird-db`; adopting twice is refused
- [ ] Wrong password → 400 `password_wrong` and nothing stored; right one → stored, and the editor runs
- [ ] Reset password and connection limit → 409 `limited` in limited mode; internet access → 409 `not_managed`
- [ ] Delete → the database, role and data are still there; backups get their expiry
- [ ] Commit

### Task 4: Back up and restore adopted databases

- [ ] Tests first: a dump keeps owners and grants (a table owned by a second role, with a grant to a third); replace brings both back; encoding, `ALTER DATABASE … SET`, `CONNECT` grants and connection limit survive a replace
- [ ] A failed "Before restore" backup puts the live database back under its name
- [ ] Recovery: a job left at `pre-backup` or `swapping` puts the live database back
- [ ] Restore as new onto managed 18 works as the new project's own user
- [ ] Disaster recovery neither refuses because of an adopted project nor creates anything for it
- [ ] Commit

### Task 5: The pages

- [ ] Server health: **Connect existing server**, and per connected server **Adopt databases**, **Edit connection**, **Disconnect**
- [ ] Projects table: `existing container` badge. Overview: password placeholder with **Enter password**; shared-login notice
- [ ] Settings: password card (enter or reset), limits, no internet card, **Remove from Basalt**
- [ ] SQL editor: asks for the password when unknown; Read-only default and a warning on switching in limited mode
- [ ] Commit; install guide: "Connecting the Postgres you already run"
