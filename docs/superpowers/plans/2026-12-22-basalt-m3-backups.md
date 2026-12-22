# Basalt M3 (Backups) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every project is backed up every night and on demand: to a folder on the VPS out of the box, and off the VPS once the owner sets up Cloudflare R2 (or another S3-compatible service) in Settings → Backups. Nightly backups can be turned off for the whole server or for one project. Storage keys are entered only on that page and kept sealed in Basalt's database, never in `.env`. The owner can see, download and restore any backup, into a new database or over the current one. A project is backed up before it is deleted or replaced. Old backups expire on a retention rule that never drops the newest good ones. Basalt's own data and a signed recovery list are backed up too, and if the VPS is lost, one command rebuilds everything from storage. After this milestone Basalt can be installed on the VPS.

**Architecture:**
- **Dumps stream straight to where they're kept.** `basalt-app` runs the newest `pg_dump` / `pg_restore` (Postgres 19 client), connected as `basalt_admin` over the internal network, which pg_hba rule 1 already admits. A dump is piped through a SHA-256 hash into the current **backup store**: by default a file in the `backups` volume on the VPS (written as `.partial`, renamed when complete), or, once cloud storage is set up, an S3 multipart upload (`@aws-sdk/lib-storage`). Both stores share one interface. A restore pipes the stored object through the same hash into `pg_restore`.
- **Local backups never starve the live databases.** The backups volume shares the disk with Postgres, so a local backup is refused up front, and stopped mid-write, if it would leave less than 15% of the disk free.
- **A restore never writes into a live database.** It loads into a fresh database owned by the project role (`--role`, so no object is ever owned by the superuser) and checks the checksum. Only then does the result go live: as a new project, or by a rename swap that takes seconds.
- **One job runs at a time.** An in-process queue and a Postgres advisory lock on the primary serialize backups and restores, so a small VPS never runs two dumps at once and the disaster-recovery command can't race the dashboard. Nightly runs, retention and the 30-minute retry are driven by an in-process scheduler in the VPS's local time (`TZ`).
- **Disaster recovery reads only the bucket**, so it needs cloud storage: backups on the VPS are lost with it. Each night a `manifest.json` is written next to the dumps, listing every project's latest dump and the metadata dump. It is signed with a key derived from `BASALT_SECRET_KEY`. `basalt restore-from-storage` verifies it, restores the `basalt` database, recreates each role with its original password and loads each project's latest dump.

**Tech Stack:** As M2, plus `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` (server), `@testcontainers/minio` (server dev), and `postgresql-client-19` from the PGDG apt repository in the image. Check the AWS SDK and MinIO module APIs with Context7 before writing code against them.

**Spec:** [docs/superpowers/specs/2026-12-19-basalt-postgres-dashboard-design.md](../specs/2026-12-19-basalt-postgres-dashboard-design.md). Read §6, §7 (Backup), §8.7, §8.9 (delete), §8.11 (Backups), §13 and §14 before starting. Mockups: `docs/superpowers/specs/mockups/04-backups.html` §1–§4 and §3b (new screens), plus `01-visual-style.html` option A (Overview "Last backup" card and Backups panel) and `02-core-screens.html` §2 (Projects "Last night's backups" card and "Last backup" column).

**Branch:** work on `basalt-m3`, created from `main` at the commit that adds this plan.

**Rulings made while planning (each serves the spec's stated intent; the owner can override any):**
1. **Replace-in-place loads into a temporary database and swaps by rename.** The spec says "drops and recreates the database from the dump". Instead, the live database stays untouched until the backup has fully loaded and its checksum matches. The swap (block connections, end sessions, rename old away, rename new in, drop old) takes seconds. Cost: it needs free disk for a second copy, which is checked first.
2. **Restores run as the project role** (`pg_restore --role=<role>`). Every restored object is owned by that role from the start, which is the spec's "sets the owner back to the project role" without a moment where a superuser owns attacker-shaped objects (for example a `SECURITY DEFINER` function).
3. **Signed manifest and checksums checked before anything goes live.** The spec records a checksum. This plan also verifies it on every restore, and signs the manifest with HMAC-SHA256 under a key derived from `BASALT_SECRET_KEY`, so a tampered bucket can't feed the superuser-run metadata restore. `--without-key` is the explicit escape for the spec's "without the key" path.
4. **All backups of a deleted project are kept until its retention period after the delete**, not only the pre-delete one, so "Restore as new" works for that whole window.
5. **A failed pre-delete backup stops the delete.** The dialog then offers "Delete without a backup", which is audited. There is always somewhere to back up to (the VPS folder by default), so there is no unprotected delete path. With local storage the dialog says the backup stays on this VPS only (mockup 04 §4).
6. **Backups and restores run in the background** and the UI polls their status. The exception is the pre-delete backup, which the delete request waits for.
7. **A missed nightly run is caught up once at startup.** If Basalt was down at 03:00, it runs at the next start.
8. **Backups remember the storage location they were written to** (`local`, or the cloud endpoint, bucket and folder). Backups on the VPS stay downloadable, restorable and expirable whatever the current setting, because the folder is always there. After the owner changes the cloud endpoint, bucket or folder, older cloud backups are listed as "In previous storage": they can't be downloaded, restored or expired from the dashboard.
9. **Time zone comes from `TZ` in `.env`** (passed to `basalt-app`, default `UTC`). The container's local time is the spec's "VPS local time".
10. **Restore into a new database may target a newer Postgres version.** This is §13's documented upgrade route, offered in the dialog.
11. **The `basalt-` name prefix is reserved** for Basalt's temporary databases (`basalt_restore_<id>`, `basalt_old_<id>`). Existing projects are unaffected.
12. **Downloads stream through the dashboard and are audited.** No presigned URLs: the bucket never has to be reachable from the browser.
13. **Health turns Warning** when a project's latest backup attempt failed, or when backups are on but there has been no good backup for 48 hours (and the project is older than that).
14. **Disaster recovery runs in the running app container** (`docker compose exec basalt-app basalt restore-from-storage …`), because pg_hba admits `basalt_admin` only from the dashboard's fixed address. The advisory lock keeps the dashboard's own jobs out while it runs, and the guide says to restart the app afterwards.
15. **Backups go to the VPS until cloud storage is set up** (owner's request, 2026-12-22). Storage is chosen in Settings → Backups: **This VPS** (the default), **Cloudflare R2** (Account ID, bucket and keys; the endpoint is derived), or **Other S3**. Nightly backups, retention, downloads and restores work the same in every mode, and the pages say plainly when backups exist only on the VPS.
16. **Storage keys live only in the dashboard** (owner's request, 2026-12-22). They're typed in Settings → Backups and sealed in the `setting` table. No env var or config file carries them. The one exception is `restore-from-storage`, which takes them at run time because the dashboard's database is what it rebuilds.
17. **Saving cloud storage tests it first.** Save runs the same write, read and delete check as Test connection, and a failing check saves nothing, so tonight's backups never head for a broken bucket. Switching storage never moves existing backups; only new backups go to the new place.
18. **No top menu at all; one sidebar everywhere** (owner's request, 2026-12-22: "submenu of the menu it's related to in the sidebar", "be consistent"). Task 10 moves Projects, Server health and Settings into the sidebar the project pages already use, with New project at its top and the account at its bottom, and turns Settings into a submenu of pages. Each project's backups stay in its sidebar. The server-wide part (storage, schedule, last night, and the backups of deleted projects and of Basalt's own data) is the **Backups** page of the Settings submenu, at `/settings/backups`.
19. **Nightly backups can be turned off** (owner's request, 2026-12-22), for the whole server (a switch in Settings → Backups, default on) and for one project (a switch on its Backups page; the same `backups_enabled` flag as its Settings). Off stops the nightly run only. Back up now, and the safety backups before a delete or a replace, still run, because they are what makes those undoable. Existing backups still expire on schedule. A project whose nightly backups are off never gets the "no good backup for 48 hours" Warning.

**Not in this plan:**
- **Phase 2:** backup encryption, failure notifications, and a real certificate.
- **M5:** adopted projects (dumped with owners and grants), connected servers.
- **Presigned downloads and per-project schedules.**
- **Moving existing backups between storages.** Switching storage only changes where new backups go.
- **The actual install on the VPS.** It is done with the owner after merge, following `docs/install.md` (Task 14 writes the checklist).

## Global Constraints

- **All M1 and M2 Global Constraints still apply.** That includes names, no Docker socket, Midnight tokens, the error JSON shape, the SQL-safety rules, and Testcontainers tags in `server/test/helpers/images.ts`.
- **Superuser SQL inside a project database** goes only through `AdminPools.withDatabase` (pinned `search_path=pg_catalog,pg_temp`) and is schema-qualified. Tool sessions (`pg_dump`, `pg_restore`) get the same pin through `PGOPTIONS='-c search_path=pg_catalog,pg_temp'`. Database contents are attacker-controlled.
- **Dump command:** `pg_dump -Fc --no-owner --no-acl --lock-wait-timeout=60s -d <db>`. It never uses plain format.
- **Restore command:** `pg_restore --no-owner --no-acl --role=<owner role> --single-transaction --exit-on-error -d <target db>`.
  - It never restores into a live project database.
  - The stream's SHA-256 must equal the backup row's `sha256` before the target goes live; on a mismatch the target is dropped.
  - The metadata database (DR only) is restored without `--role`, because it belongs to `basalt_admin`.
- **Tool process environment is built from scratch:** `PATH`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGCONNECT_TIMEOUT=10`, `PGAPPNAME=basalt`, `PGOPTIONS`. Nothing else from `process.env`. The password is passed only there, never in arguments. Error messages carry at most the last **2 KB** of stderr.
- **Backup storage:**
  - **Modes:** `local` (the default while nothing is saved), `r2` and `s3`. The settings live only in the `setting` key `backup_storage`. No env var or config file carries storage settings or keys.
  - **Local:** the folder `config.localBackupDir` (env `BASALT_LOCAL_BACKUP_DIR`, default **`/var/lib/basalt/backups`**, the Compose volume `backups`).
    - Files are written as `<key>.partial` with mode `0600`, fsynced, then renamed. A key that resolves outside the folder is refused.
    - Location string: **`local`**. Local storage never uses a prefix.
  - **Disk floor:** a local backup is refused before it starts when `free − estimate < 15% × total`, where the estimate is the database's `pg_database_size`. It is also stopped mid-write, with the partial file removed, when free space falls below **15%** of the disk (checked every **64 MiB** written). The message names the free and the needed space.
  - **Cloud:**
    - Any S3-compatible service, through `@aws-sdk/client-s3` with `forcePathStyle` (setting, default **true**), `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'` (R2, B2 and MinIO compatibility).
    - Uploads use `Upload` with `partSize` **16 MiB** and `queueSize` **2**.
    - Location string: **`s3|<endpoint without trailing slash>|<bucket>|<prefix>`**.
  - **R2:** the Account ID is exactly 32 lowercase hex characters. Endpoint **`https://<accountId>.r2.cloudflarestorage.com`**, region **`auto`**, path style on.
  - Object keys (both stores) are built only from validated names, ids and timestamps:
    - `<prefix>projects/<name>/<UTC yyyy-mm-ddTHH-MM-SSZ>-<kind>-<id>.dump`
    - `<prefix>basalt/<UTC ts>-meta-<id>.dump`
    - `<prefix>manifest.json`
    - The prefix is `''` or ends with `/`.
- **Storage secret:** sealed with `BASALT_SECRET_KEY` (`seal`/`open` from `crypto/secretbox.ts`) in the `setting` table. It is never returned by the API, logged or audited.
- **Schedule:**
  - Nightly at **03:00** local time (setting), in this order: every ready project with backups on → the metadata dump → the manifest → retention.
  - The schedule has an on/off switch, default **on**. While it's off, the slot runs retention only.
  - Each project that fails is retried **once, 30 minutes** later (`attempt = 2`).
  - Default retention for new projects is **14** days (setting).
- **Retention:**
  - For a live project, delete backups older than its `retention_days`, but always keep its **newest 3 succeeded** backups of any kind.
  - Never delete a backup in an unreachable location (a previous cloud location) or one a running restore uses. Local backups are always reachable.
  - Orphaned backups (project deleted) expire at `expires_at` (delete time plus the project's retention).
  - Metadata dumps follow the default retention with the same keep-3 rule.
- **Kinds and their labels:** `scheduled` "Nightly", `manual` "Manual", `pre-restore` "Before restore", `pre-delete` "Before delete", `meta` "Nightly" (shown as "Basalt's own data").
- **Restore-into-new project name:** `<base>-restore-<yyyymmdd>-<hhmm>`. The timestamp is the backup's start in local time. `<base>` is the source project name, cut to fit **40** characters with no trailing hyphen. The new project has default limits, internet access **off**, backups **on**, and a new password.
- **Jobs:**
  - One backup or restore runs at a time per process, through `JobQueue`. Each job holds the session advisory lock `pg_try_advisory_lock(7351001)` on the primary's `postgres` database while it runs.
  - A second job for the same project → **409 `busy`**.
- **New error codes:** `busy` 409, `not_enough_disk` 409, `backup_failed` 502, `storage_error` 502, `restore_failed` 500, `not_restorable` 409.
- **Audit:**
  - `backup.storage_changed` (detail `{ mode, endpoint?, bucket?, prefix? }`, never a key) and `backup.schedule_changed`.
  - `backup.manual` and `backup.downloaded`.
  - `restore.started`, `restore.succeeded` and `restore.failed`, with detail `{ mode, backupId, target }`.
  - `project.deleted` gains detail `{ backup: 'taken' | 'skipped' }`.
  - Scheduled backups aren't audited; the backup table is their record.
- **Mockups:** `04-backups` §0 (one sidebar on every page; it replaces the top nav of `02` §2 and the top bar's New project and avatar in `01`), §1 (project Backups page), §1b (its nightly backups off), §2 (restore dialog: both modes, progress, result), §3 (Settings → Backups, Cloudflare R2 chosen), §3b (storage on this VPS, the default), §4 (delete dialog states). Overview and Projects bits follow `01` option A and `02` §2.

## Review Focus

1. **A restore that fails, or a dump that is corrupted or tampered with, must never replace or half-replace a live database.** Covered by Task 6 tests:
   - `replace keeps the live database when pg_restore fails`
   - `replace with a checksum mismatch drops the temporary database and leaves live untouched`
   - `startup recovery puts the old database back after a crash mid-swap`
2. **A hostile project database must not gain superuser through backup or restore.** Restored objects belong to the project role, and a planted `search_path` or database setting doesn't steer the tools. Covered by:
   - Task 3: `restored objects are owned by the project role` and `tool env pins search_path and contains nothing else from process.env`
   - Task 6: `a SECURITY DEFINER function survives restore owned by the project role`
3. **Storage that is down, has wrong credentials, or sits on a nearly full disk must fail loudly, and a local backup must never fill the disk the live databases use.** That means a failed row, a Warning, and one retry, never a silent gap. Covered by:
   - Task 2: `put aborts and removes the partial file when free space falls below 15%`
   - Task 4: `a failed upload marks the backup failed with the storage message` and `a local backup that would leave less than 15% of the disk free fails without writing`
   - Task 5: `a project that fails at 03:00 is retried once at 03:30` and `health is warning after a failed nightly backup`
4. **Retention must never delete the last good backups.** That includes every backup being old, failed rows mixed in, a running restore, a previous cloud location, and local backups after a switch to the cloud. Covered by Task 5 pure tests of `selectExpired`.
5. **The VPS is gone.** Rebuilding from the bucket with the key restores data, original passwords and the admin login, and a tampered manifest is refused. Covered by Task 9:
   - `drill: rebuilds projects, passwords and admin from storage alone`
   - `refuses a manifest whose signature does not match`
   - `without the key: restores data and issues new passwords`

---

## File map

**Server (new):**
- `server/src/db/migrations/004_backups.sql`
- `server/src/backups/`:
  - `repo.ts`: BackupRepo, RestoreJobRepo, NightlyRunRepo
  - `settings.ts`: BackupSettings
  - `store.ts` (the `BackupStore` interface, `StorageError`, hashing), `local-store.ts`, `object-store.ts`
  - `pg-tools.ts`
  - `keys.ts`
  - `manifest.ts`
  - `queue.ts`
  - `service.ts`: BackupService
  - `retention.ts`
  - `schedule.ts`
  - `scheduler.ts`
  - `restore.ts`: RestoreService
  - `disaster-recovery.ts`
- `server/src/cli/restore-from-storage.ts`
- `server/src/http/backup-routes.ts`

**Server (changed):**
- `projects/names.ts`, `projects/service.ts` (create retention, remove with pre-delete), `projects/pg-admin.ts` (temp database, swap, rename)
- `projects/stats.ts` (health input)
- `config.ts` (`localBackupDir`)
- `http/app.ts`, `http/project-routes.ts`, `start.ts`, `cli/index.ts`, `startup/guards.ts` (message)
- `shared/src/index.ts`, `shared/fixtures/project-names.json`

**Server tests:**
- `server/test/helpers/minio.ts`, `server/test/helpers/docker-pg-tools.ts`
- `helpers/pg.ts` (network + alias), `helpers/images.ts` (MinIO tag)
- New: `backup-repo.int`, `local-store`, `object-store.int`, `pg-tools.int`, `manifest`, `backup-service.int`, `schedule`, `retention`, `scheduler.int`, `restore.int`, `project-delete-backup.int`, `backup-routes.int`, `dr-drill.int`, `cli-args` (`.test.ts` files)

**Web:**
- `web/src/components/shell/AppLayout.tsx`, `AppSidebar.tsx` (replacing `TopNav.tsx`, `GlobalLayout.tsx` and `ProjectSidebar.tsx`), `web/src/lib/nav.ts` (+ test)
- `web/src/pages/settings/`: `AccountPage.tsx`, `PublicAddressPage.tsx`, `DefaultsPage.tsx`, `PostgresVersionsPage.tsx`, `ActivityPage.tsx`, `BackupsPage.tsx` (replacing `pages/SettingsPage.tsx`)
- `web/src/lib/backups.ts` (+ test)
- `web/src/components/backups/`: `BackupsTable.tsx`, `RestoreDialog.tsx`, `RestoreProgress.tsx`, `StorageForm.tsx`, `ScheduleForm.tsx`, `NightlySummary.tsx`
- `web/src/pages/project/BackupsPage.tsx`
- Changed: `router.tsx`, `ProjectLayout.tsx`, `AccountMenu.tsx`, `OverviewPage.tsx`, `ProjectsPage.tsx`, `ProjectsTable.tsx`, `ProjectSettingsPage.tsx`, `api/queries.ts`

**Deploy and docs:**
- `Dockerfile`, `deploy/docker-compose.yml`, `deploy/.env.example`, `deploy/docker-compose.e2e.yml`, `docs/install.md`
- `e2e/m3.spec.ts`, `e2e/helpers.ts`

---

### Task 1: Schema, shared types, settings and repositories

**Files:**
- Create: `server/src/db/migrations/004_backups.sql`, `server/src/backups/repo.ts`, `server/src/backups/settings.ts`
- Modify:
  - `shared/src/index.ts`
  - `shared/fixtures/project-names.json`, `server/src/projects/names.ts`
  - `server/src/projects/service.ts` (create uses the default retention)
  - `server/src/startup/guards.ts` (message)
- Test: `server/test/backup-repo.int.test.ts`, `server/test/meta.int.test.ts` (migration list), `server/test/names.test.ts`, `server/test/guards.int.test.ts`

**Interfaces:**
- Produces, in the migration (exact):
```sql
create table backup (
  id serial primary key,
  project_id int references project(id) on delete set null,
  project_name text,                -- null only for kind 'meta'
  db_name text not null,
  role_name text,                   -- null only for kind 'meta'
  major_version int not null,
  kind text not null check (kind in ('scheduled','manual','pre-restore','pre-delete','meta')),
  status text not null default 'running' check (status in ('running','succeeded','failed')),
  location text not null,
  storage_key text not null,
  size_bytes bigint,
  sha256 text,
  error text,
  attempt int not null default 1,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  expires_at timestamptz
);
create index backup_project_started on backup (project_id, started_at desc);
create table restore_job (
  id serial primary key,
  backup_id int not null,
  mode text not null check (mode in ('new','replace')),
  source_project_id int,
  target_project_id int references project(id) on delete set null,
  target_name text not null,
  status text not null default 'running' check (status in ('running','succeeded','failed')),
  step text not null default 'starting',
  temp_db text, old_db text, pre_backup_id int,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create table nightly_run (
  id serial primary key,
  slot timestamptz not null unique,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  projects_total int not null default 0,
  projects_ok int not null default 0,
  meta_ok boolean,
  manifest_ok boolean
);
```
- Produces, in `shared/src/index.ts`:
```ts
export type BackupKind = 'scheduled' | 'manual' | 'pre-restore' | 'pre-delete' | 'meta';
export type BackupStatus = 'running' | 'succeeded' | 'failed';
export interface BackupView {
  id: number; projectName: string | null; projectDeleted: boolean; majorVersion: number; kind: BackupKind;
  status: BackupStatus; startedAt: string; finishedAt: string | null; sizeBytes: number | null; error: string | null;
  attempt: number; expiresAt: string | null; storage: 'vps' | 'cloud' | 'previous'; restorable: boolean; downloadable: boolean;
}
export interface BackupPage { entries: BackupView[]; nextBefore: number | null }
export interface ProjectBackupInfo {
  storage: 'vps' | 'cloud'; backupsEnabled: boolean; nightlyEnabled: boolean;   // the project's switch and the server's
  last: { at: string; status: BackupStatus; sizeBytes: number | null } | null;
  nextAt: string | null; storedCount: number; storedBytes: number;
}
export interface ProjectBackups { info: ProjectBackupInfo; entries: BackupView[] }
export type StorageMode = 'local' | 'r2' | 's3';
export interface RemoteStorageView {
  accountId: string | null; endpoint: string; region: string; bucket: string; prefix: string;
  accessKeyId: string; secretSet: boolean; forcePathStyle: boolean;
}
export interface BackupStorageView {
  mode: StorageMode;
  remote: RemoteStorageView | null;   // the saved cloud settings, kept while the mode is local
  local: { path: string; freeBytes: number | null; totalBytes: number | null; backupBytes: number };
}
export type BackupStorageRequest =    // a secret left out keeps the saved one; the first cloud save needs one
  | { mode: 'local' }
  | { mode: 'r2'; accountId: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey?: string }
  | { mode: 's3'; endpoint: string; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey?: string; forcePathStyle: boolean };
export interface StorageTestResult { ok: boolean; message: string }
export interface BackupSchedule { enabled: boolean; time: string; defaultRetentionDays: number; timeZone: string }   // timeZone is read-only
export interface BackupScheduleRequest { enabled: boolean; time: string; defaultRetentionDays: number }
export interface NightlySummary {
  slot: string | null; projectsTotal: number; projectsOk: number; metaOk: boolean | null; manifestOk: boolean | null;
  manifestAt: string | null; nextRunAt: string | null; firstBackupTonight: string[]; storage: 'vps' | 'cloud'; nightlyEnabled: boolean;
}
export interface RestoreRequest { mode: 'new' | 'replace'; targetMajor?: number; confirmName?: string }
export type RestoreStep = 'starting' | 'pre-backup' | 'creating' | 'loading' | 'checking' | 'swapping' | 'done';
export interface RestoreJobView {
  id: number; mode: 'new' | 'replace'; status: BackupStatus; step: RestoreStep; targetName: string;
  error: string | null; startedAt: string; finishedAt: string | null; preBackupId: number | null;
}
```
  - `ProjectSummary` gains `lastBackup: { at: string; status: BackupStatus } | null` and `nextBackupAt: string | null`.
  - `DeleteProjectRequest` gains `skipBackup?: boolean`.
- Produces, in `server/src/backups/repo.ts`:
  - `BackupRow` (camel-case of the table)
  - `BackupRepo`:
    - `insertRunning(b: NewBackup): Promise<BackupRow>`
    - `finish(id, r: { sizeBytes: number; sha256: string }): Promise<BackupRow>`
    - `fail(id, error: string): Promise<BackupRow>`
    - `get(id)`
    - `listForProject(projectId, limit)`
    - `pageOther(filter: { before?: number; limit: number })`: rows with no live project, meaning deleted projects' backups and meta backups, newest first
    - `latestSucceeded(projectId)`
    - `latestAttempt(projectId)` (kinds other than `meta`)
    - `orphanProject(projectId, expiresAt: Date)` (sets `expires_at` on every row of that project; the FK sets `project_id` null on delete)
    - `markRunningFailed(reason): Promise<number>`
    - `delete(id)`
    - `stats(projectId): Promise<{ count: number; bytes: number }>`
    - `bytesIn(location: string): Promise<number>` (succeeded rows)
    - `deleteInLocation(location: string): Promise<number>` (rows only; used by disaster recovery)
  - `RestoreJobRepo`: `insert`, `setStep(id, step, extra?: { tempDb?; oldDb?; preBackupId?; targetProjectId? })`, `finish(id)`, `fail(id, error)`, `get(id)`, `listRunning()`.
  - `NightlyRunRepo`: `start(slot): Promise<number | null>` (null if the slot already exists), `finish(id, summary)`, `latest()`.
- Produces, in `server/src/backups/settings.ts`:
  - `BackupSettings(meta, key)`:
    - `getStorage(): Promise<StorageConfig>` (`{ mode: 'local' }` when nothing is saved)
    - `getStorageView(local: BackupStorageView['local']): Promise<BackupStorageView>`
    - `setStorage(req: BackupStorageRequest): Promise<void>`:
      - derives R2's endpoint, region and path style;
      - keeps the sealed secret when `secretAccessKey` is omitted and one is saved, and refuses a first cloud save without one;
      - `{ mode: 'local' }` keeps the saved cloud settings, so switching back needs no retyping;
      - it doesn't test the storage (the route does).
    - `getSchedule(): Promise<{ enabled: boolean; time: string; defaultRetentionDays: number }>` (defaults `true`, `'03:00'`, `14`)
    - `setSchedule(...)`
    - `getLastNightlySlot()` / `setLastNightlySlot()` (setting keys `backup_storage`, `backup_schedule`)
  - Declared and exported here; Task 2 imports them from `settings.ts`:
    ```ts
    export interface RemoteConfig { endpoint: string; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean }
    export type StorageConfig = { mode: 'local' } | { mode: 'r2' | 's3'; accountId: string | null; remote: RemoteConfig };
    export function r2Endpoint(accountId: string): string;   // https://<accountId>.r2.cloudflarestorage.com
    ```
  - `NewProject` (projects/repo.ts) gains `retentionDays: number`, written by `insertCreating`.

- [ ] **Step 1: Write the failing tests.**
  - `backup-repo.int.test.ts`:
    - `backup rows survive their project's delete with expires_at set`
    - `latestAttempt ignores meta backups`
    - `pageOther lists only deleted-project and meta backups and pages by id`
    - `nightly run start returns null for a slot that already ran`
    - `storage secret is stored sealed and never appears in getStorageView`
    - `setStorage without a secret keeps the saved one`
    - `first cloud setStorage without a secret is refused`
    - `getStorage is local when nothing is saved`
    - `r2 settings derive https://<id>.r2.cloudflarestorage.com, region auto and path style`
    - `switching to local keeps the saved cloud settings`
  - `names.test.ts` (fixture rows): `basalt-tmp` is reserved ("“basalt-tmp” is reserved. Pick another name.").
  - `guards.int.test.ts`: the removed-version message says "(including unfinished creates or deletes)".
  - A create test: a new project's `retention_days` comes from `getSchedule().defaultRetentionDays`.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- backup-repo names guards meta projects`. Expect failures: missing table, module and message.
- [ ] **Step 3: Implement.**
  - The migration.
  - The repos and settings, with SQL parameterized only.
  - The reserved prefix: any `dbName` starting with `basalt_` is refused. Add the fixture rows so `web` shares the rule.
  - The guard message.
  - `ProjectService.create` reads the default retention, through a `BackupSettings` injected as an optional dependency (default 14 when absent).
- [ ] **Step 4: Run the tests and see them pass.** Run the same command and expect PASS; `npm test -w web -- project-name` also passes.
- [ ] **Step 5: Commit.** `feat(m3): backup schema, shared types, backup settings and repos`

### Task 2: Backup stores: a folder on the VPS and S3-compatible storage

**Files:**
- Create: `server/src/backups/store.ts`, `server/src/backups/local-store.ts`, `server/src/backups/object-store.ts`, `server/test/helpers/minio.ts`
- Modify:
  - `server/package.json` (deps `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`; dev `@testcontainers/minio`)
  - `server/test/helpers/images.ts` (`MINIO_IMAGE`, pinned tag)
  - `server/src/config.ts` (`localBackupDir` from `BASALT_LOCAL_BACKUP_DIR`, default `/var/lib/basalt/backups`)
- Test: `server/test/local-store.test.ts`, `server/test/object-store.int.test.ts`, `server/test/config.test.ts`

**Interfaces:**
- Produces:
```ts
// store.ts
export interface PutResult { sizeBytes: number; sha256: string }
export class StorageError extends Error { readonly kind: 'auth' | 'not_found' | 'network' | 'disk_full' | 'other' }
export interface BackupStore {
  location(): string;                    // 'local' | 's3|<endpoint>|<bucket>|<prefix>'
  put(rel: string, body: Readable, opts?: { signal?: AbortSignal }): Promise<PutResult>;
  putJson(rel: string, value: unknown): Promise<void>;
  get(rel: string, opts?: { signal?: AbortSignal }): Promise<Readable>;
  getJson<T>(rel: string): Promise<T>;
  delete(rel: string): Promise<void>;    // not-found counts as success
  test(): Promise<void>;                 // put, get (compare bytes), delete `.basalt-test-<randomToken(8)>`
}
export function hashingCounter(): Transform & { result(): PutResult };   // sha256 and byte count as bytes pass
export function normalizePrefix(p: string): string;   // '' | 'a/b/' (strips leading '/', adds trailing '/')
// local-store.ts
export interface DiskSpace { freeBytes: number; totalBytes: number }
export class LocalStore implements BackupStore {
  constructor(root: string, o?: { statfs?: (path: string) => Promise<DiskSpace> });   // default: fs.promises.statfs (bavail × bsize, blocks × bsize)
  disk(): Promise<DiskSpace>;
  ensureRoom(estimateBytes: number): Promise<void>;   // StorageError 'disk_full' when free − estimate < 15% × total
}
// object-store.ts (RemoteConfig is imported from ./settings.js, declared in Task 1)
export class ObjectStore implements BackupStore { constructor(cfg: RemoteConfig) }
```
- Both stores' `put` hash the bytes as they stream (`hashingCounter`) and return the result once the write is complete.
- `LocalStore.put` writes `<root>/<rel>.partial`, creating parent folders, with mode `0600`.
  - It checks `disk()` every 64 MiB and aborts below the floor with `disk_full` "Stopped: the disk is down to 15% free".
  - On success it fsyncs and renames. Any failure removes the partial file.
  - A `rel` that resolves outside `root` throws before touching the disk.
- `ObjectStore.put` uses `Upload`. An aborted or failed upload must not leave a multipart upload behind (`leavePartsOnError: false`).
- `StorageError` messages are human-readable and never contain the secret:
  - 401/403 → `kind: 'auth'`, "the storage refused the credentials (403)"
  - NoSuchBucket → `'not_found'`, "bucket <name> doesn't exist"
  - DNS, connection or timeout → `'network'`
  - Local write errors → `'other'` with the error code, e.g. "couldn't write to /var/lib/basalt/backups (EACCES)"

- [ ] **Step 1: Write the failing tests.**
  - `local-store.test.ts` (a temp folder and a fake `statfs`):
    - `put writes the file, returns its size and sha256, and leaves no .partial`
    - `get returns the same bytes`
    - `put aborts and removes the partial file when free space falls below 15%`
    - `ensureRoom refuses when the estimate would leave less than 15% free, naming both sizes`
    - `a key that escapes the folder is refused`
    - `delete of a missing key succeeds`
  - `object-store.int.test.ts`, against a MinIO container (`helpers/minio.ts` returns a `RemoteConfig` for a freshly created bucket):
    - `put streams a 20 MiB body as multipart and returns its size and sha256`
    - `get returns the same bytes`
    - `delete of a missing key succeeds`
    - `test() succeeds on a good bucket`
    - `test() fails with kind auth for a wrong secret and the message does not contain the secret`
    - `test() fails with kind not_found for a missing bucket`
  - `normalizePrefix` table test.
  - `config.test.ts`: `localBackupDir defaults to /var/lib/basalt/backups and follows BASALT_LOCAL_BACKUP_DIR`.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- local-store object-store config`; it fails with module not found.
- [ ] **Step 3: Implement** `store.ts`, `local-store.ts` and `object-store.ts`. The S3 client is `S3Client({ endpoint, region, forcePathStyle, credentials, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })` with `Upload({ partSize: 16 MiB, queueSize: 2, leavePartsOnError: false })`.
- [ ] **Step 4: Run the tests and see them pass.**
- [ ] **Step 5: Commit.** `feat(m3): backup stores for a VPS folder and S3-compatible storage, with streaming sha256`

### Task 3: Postgres client tools in the image and in tests

**Files:**
- Create: `server/src/backups/pg-tools.ts`, `server/test/helpers/docker-pg-tools.ts`
- Modify:
  - `Dockerfile`: runtime stage installs `postgresql-client-19` from apt.postgresql.org for bookworm (signed-by key file), then cleans the apt lists. Build tools are not left installed.
  - `server/test/helpers/pg.ts`: `startPg(major, password?, opts?: { network?: StartedNetwork; alias?: string })`
  - `server/test/compose.test.ts`: the Dockerfile installs `postgresql-client-<max of COMPOSE_PG_VERSIONS>`
- Test: `server/test/pg-tools.int.test.ts`

**Interfaces:**
- Produces:
```ts
export type PgTool = 'pg_dump' | 'pg_restore';
export interface ToolTarget { major: number; database: string }
export interface ToolRun {
  stdin: Writable; stdout: Readable;
  done: Promise<void>;      // rejects with ToolError
  kill(): void;
}
export class ToolError extends Error { readonly exitCode: number | null; readonly stderrTail: string }  // tail ≤ 2 KB
export interface PgTools { run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun }
export class LocalPgTools implements PgTools { constructor(config: Config) }   // endpoint from config.pgEndpoints[major]
export const DUMP_ARGS: readonly string[];                         // ['-Fc','--no-owner','--no-acl','--lock-wait-timeout=60s']
export function restoreArgs(role: string | null): string[];        // --no-owner --no-acl [--role=<role>] --single-transaction --exit-on-error
```
- `LocalPgTools` spawns the binary from `PATH` with the env from the Global Constraints. `PGDATABASE` is `target.database`. A missing binary rejects `done` with "pg_dump isn't installed in this container".
- `DockerPgTools(network, hostFor: (major) => string, password)` (test helper) runs `docker run --rm -i --network <net> -e PGHOST -e PGPORT … <PG_IMAGES[19]> <tool> …`. Values go through the child env, so nothing secret appears in the command line, and the stdio is piped the same way.

- [ ] **Step 1: Write the failing tests.** Start pg18 on a test network with alias `pg18`. Create a project role and database the way `pgAdmin.createRoleAndDatabase` does. As the role, create:
  - a table with rows, a sequence, a view and an index on an expression;
  - a `SECURITY DEFINER` plpgsql function;
  - `create extension pgcrypto` (trusted).

  Then write these tests:
  - `dump then restore into a fresh database recreates every object and row`
  - `restored objects are owned by the project role`: the `pg_class`/`pg_proc` owners equal the role, and none is `basalt_admin`
  - `a database-level search_path does not reach tool sessions`: with `ALTER DATABASE … SET search_path = public` on the source, dump and restore still succeed and produce the same objects. The pin itself is proven by the env-builder test below.
  - `pg_restore fails and nothing is left in the target when the stream is cut halfway` (`--single-transaction`)
  - `ToolError carries the stderr tail`
  - `tool env pins search_path and contains nothing else from process.env` (unit test of the exported `toolEnv(endpoint, user, password, database)`: exactly the Global Constraints keys, `PGOPTIONS` = `-c search_path=pg_catalog,pg_temp`)
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- pg-tools compose`.
- [ ] **Step 3: Implement `pg-tools.ts`, the test helper, the `startPg` network option and the Dockerfile change.**
  - If a dump of a database the role fully owns produces a TOC entry the role can't apply (for example a comment on an extension it doesn't own), keep `--exit-on-error`.
  - Drop exactly those entries with a `pg_restore -l` / `-L` list built in `restoreArgs`' caller, and name them in a code comment and the report.
- [ ] **Step 4: Run the tests and see them pass.** Build the image locally: `docker build -t basalt-check .` then `docker run --rm --entrypoint pg_dump basalt-check --version` prints `pg_dump (PostgreSQL) 19.`.
- [ ] **Step 5: Commit.** `feat(m3): pg_dump/pg_restore runner and Postgres 19 client in the image`

### Task 4: Backup service, manifest and job queue

**Files:**
- Create: `server/src/backups/keys.ts`, `server/src/backups/manifest.ts`, `server/src/backups/queue.ts`, `server/src/backups/service.ts`
- Modify: `server/src/projects/pg-admin.ts`: `databaseSize(pool, db): Promise<number>` (here rather than Task 6, because the disk floor needs it)
- Test: `server/test/manifest.test.ts`, `server/test/backup-service.int.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3, `ProjectRepo`, `ServerRegistry.managedServer`, `AdminPools`.
- Produces:
```ts
// keys.ts
export function projectKey(name: string, kind: BackupKind, id: number, at: Date): string;  // projects/<name>/<UTC ts>-<kind>-<id>.dump
export function metaKey(id: number, at: Date): string;                                    // basalt/<UTC ts>-meta-<id>.dump
export const MANIFEST_KEY = 'manifest.json';
// manifest.ts
export interface Manifest {
  version: 1; writtenAt: string; primaryMajor: number;
  meta: { key: string; sha256: string; at: string } | null;
  projects: Array<{ name: string; majorVersion: number; dbName: string; roleName: string; backup: { key: string; sha256: string; at: string } }>;
}
export interface SignedManifest { body: Manifest; hmac: string }
export function signManifest(key: Buffer, body: Manifest): SignedManifest;   // HMAC-SHA256, subkey = HKDF-SHA256(key, salt '', info 'basalt manifest v1', 32)
export function verifyManifest(key: Buffer, m: SignedManifest): boolean;     // constant-time; canonical JSON = keys sorted
// queue.ts
export class JobQueue {
  constructor(o: { connectPrimary: () => Promise<pg.Client>; logger: HbaLogger }); // a dedicated client per job, never one from AdminPools
  busy(projectKey: string): boolean;
  run<T>(projectKey: string | null, fn: () => Promise<T>): Promise<T>; // serial; holds pg_try_advisory_lock(7351001) on that client while fn runs; waits (retry every 5 s) if another process holds it
}
// service.ts
export class BackupFailed extends Error { readonly backup: BackupRow }
export class BackupService {
  constructor(o: {
    repo: BackupRepo; projects: ProjectRepo; settings: BackupSettings; tools: PgTools; queue: JobQueue;
    meta: pg.Pool; config: Config; registry: ServerRegistry; logger: HbaLogger;
    local: LocalStore; storeFor?: (c: RemoteConfig) => ObjectStore; clock?: () => Date;
  });
  currentStore(): Promise<BackupStore>;                    // the local folder, or the saved cloud store
  storeAt(location: string): Promise<BackupStore | null>;  // 'local' → the folder; the current cloud location → its store; else null
  backupProject(project: ProjectRow, kind: Exclude<BackupKind, 'meta'>, opts?: { attempt?: number; inQueue?: boolean }): Promise<BackupRow>; // queued; resolves when done; throws BackupFailed. inQueue: true = the caller already runs inside JobQueue.run for this project (restore's pre-restore backup): run directly, skip the busy check
  startManual(name: string, ctx: { ip: string }): Promise<BackupRow>;  // returns the running row at once, audited 'backup.manual'
  backupMeta(): Promise<BackupRow>;
  writeManifest(): Promise<void>;
  openDownload(id: number, ctx: { ip: string }): Promise<{ stream: Readable; filename: string; sizeBytes: number | null }>; // audited 'backup.downloaded'
  recoverInterrupted(): Promise<void>;   // running rows → failed "Interrupted by a restart"
}
```
- **`backupProject`:**
  1. Checks the busy project (`busy`) and picks `currentStore()`.
  2. Inserts the running row with `location` and `storage_key`.
  3. For the local store, runs `ensureRoom(databaseSize)`. A refusal fails the row with the disk message and nothing is written.
  4. Inside the queue, pipes `pg_dump` stdout into `store.put`.
  5. Awaits both. On any failure it kills the tool, aborts the upload, best-effort deletes the key, and marks the row failed with a human message:
     - "Postgres 17 isn't running"
     - "pg_dump failed: <stderr tail>"
     - "Couldn't upload: <StorageError message>" (cloud)
     - "Couldn't save on this VPS: <StorageError message>" (local)
- **Download filename:** `<project or basalt>-<local yyyymmdd-hhmm>-<kind>.dump`. Failed rows, rows in other storage and running rows are refused with `409 not_restorable`.
- **`writeManifest`:** lists each ready project's latest succeeded backup *in the current location* and the latest succeeded meta backup, signs the manifest with `config.secretKey`, and `putJson`s it to the current store.

- [ ] **Step 1: Write the failing tests.**
  - `manifest.test.ts`:
    - `sign then verify is true`
    - `changing any field breaks verification`
    - `key order doesn't matter`
    - `a different key fails`
  - `backup-service.int.test.ts` (pg18 on a network, DockerPgTools, a `LocalStore` in a temp folder; MinIO where a test says so):
    - `with nothing saved, a manual backup writes a pg_dump archive to the local folder whose sha256 matches the file`: check the `PGDMP` magic and the hash
    - `with cloud storage saved, a backup goes to the bucket and older local backups stay downloadable` (MinIO)
    - `a local backup that would leave less than 15% of the disk free fails without writing` (a fake `statfs`)
    - `a failed upload marks the backup failed with the storage message`: MinIO, wrong secret
    - `a dump of a stopped server fails with "isn't running"`
    - `a second backup of the same project while one runs is busy`
    - `meta backup and manifest list the latest good backups and verify with the key`
    - `startup recovery marks running rows failed`
    - `the queue runs jobs one at a time and honours the advisory lock held by another session`
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test -w server -- manifest backup-service`.
- [ ] **Step 5: Commit.** `feat(m3): backup service, signed manifest and serial job queue`

### Task 5: Scheduler, retention and health

**Files:**
- Create: `server/src/backups/schedule.ts`, `server/src/backups/retention.ts`, `server/src/backups/scheduler.ts`
- Modify: `server/src/projects/stats.ts` (health input), and wherever `ProjectSummary` is built (add `lastBackup`, `nextBackupAt`)
- Test: `server/test/schedule.test.ts`, `server/test/retention.test.ts`, `server/test/scheduler.int.test.ts`, `server/test/stats-health.test.ts` (or the existing health test file)

**Interfaces:**
- Produces:
```ts
// schedule.ts (local time, pure)
export function parseHhmm(s: string): { h: number; m: number } | null;   // 'HH:MM', 00:00–23:59
export function nextRun(from: Date, hhmm: string): Date;                 // first local HH:MM strictly after `from`; on a DST gap, the first valid instant after it
export function lastSlot(now: Date, hhmm: string): Date;                 // most recent local HH:MM at or before `now`
// retention.ts (pure)
export interface RetentionRow { id: number; projectId: number | null; status: BackupStatus; startedAt: Date; location: string; expiresAt: Date | null; kind: BackupKind }
export function selectExpired(rows: RetentionRow[], o: {
  now: Date; reachable: (location: string) => boolean; retentionDaysByProject: Map<number, number>; metaRetentionDays: number; protectedIds: Set<number>;
}): number[];
export async function applyRetention(deps: { repo: BackupRepo; storeAt: (location: string) => Promise<BackupStore | null>; projects: ProjectRepo; settings: BackupSettings; restores: RestoreJobRepo; clock: () => Date; logger: HbaLogger }): Promise<{ deleted: number; kept: number }>;
// scheduler.ts
export class BackupScheduler {
  constructor(o: { backups: BackupService; repo: BackupRepo; runs: NightlyRunRepo; projects: ProjectRepo; settings: BackupSettings; restores: RestoreJobRepo; clock?: () => Date; setTimer?: (fn: () => void, ms: number) => { cancel(): void }; logger: HbaLogger });
  start(): Promise<void>;               // catch-up if the last slot never ran, then arm nextRun (local storage counts)
  rearm(): Promise<void>;               // after a schedule change: cancel the timer and arm nextRun again
  stop(): void;
  runNightly(slot: Date): Promise<NightlySummary>;
  summary(): Promise<NightlySummary>;
  nextRunAt(): Promise<Date>;
}
```
- **`projectHealth`** gains a fifth argument, `backup: { lastAttemptFailed: boolean; noGoodBackupFor48h: boolean }`. Either one makes the result `'warning'`; unreachable still wins. `noGoodBackupFor48h` is false while the project's or the server's nightly backups are off.
- **`ProjectSummary.nextBackupAt`** is the next run while both the project's and the server's nightly backups are on, else null. `lastBackup` is the latest attempt of kind ≠ meta.
- **`runNightly`:**
  - It is a no-op when `NightlyRunRepo.start(slot)` returns null.
  - While the schedule is off, it runs retention only and records a summary with `projectsTotal` 0.
  - It backs up projects sequentially, through `backupProject(…, 'scheduled')`, then the meta backup, the manifest and retention, and records the summary.
  - It arms one retry timer at slot + 30 min for the failed projects (`attempt: 2`) and updates `projects_ok` after the retry.
  - `firstBackupTonight` lists projects created since the last slot.

- [ ] **Step 1: Write the failing tests.**
  - `schedule.test.ts`:
    - `nextRun at 02:59 is today 03:00`
    - `at 03:00 is tomorrow 03:00`
    - `at 23:00 is tomorrow`
    - `parseHhmm rejects 24:00, 3:00 and 03:60`
    - a DST case run under `process.env.TZ = 'Europe/Berlin'`: the night of 2027-03-28, with schedule `02:30`, gives the first valid instant after the gap
  - `retention.test.ts`:
    - `keeps the newest 3 succeeded even when all are older than retention`
    - `deletes failed rows older than retention`
    - `never deletes rows in a previous cloud location`
    - `still expires local rows after a switch to the cloud`
    - `never deletes protected (restore in progress) rows`
    - `orphaned rows go only after expires_at`
    - `meta rows use the meta retention with keep-3`
  - `scheduler.int.test.ts` (fake clock and timer):
    - `runs projects, then meta, then manifest, then retention, in that order`
    - `a project that fails at 03:00 is retried once at 03:30`
    - `a slot runs only once even if start() is called twice`
    - `start() catches up a missed slot once`
    - `start() runs with the default local storage`
    - `with nightly backups off, the slot runs retention only`
    - `a project with backups off is skipped at 03:00 but Back up now still works`
  - Health:
    - `health is warning after a failed nightly backup`
    - `warning when there has been no good backup for 48 hours`
    - `healthy for a project younger than 48 hours with no backup yet`
    - `no 48-hour warning while the project's or the server's nightly backups are off`
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.**
- [ ] **Step 5: Commit.** `feat(m3): nightly scheduler, retention and backup-aware health`

### Task 6: Restore service

**Files:**
- Create: `server/src/backups/restore.ts`
- Modify:
  - `server/src/projects/pg-admin.ts`: `createDatabaseFor(pool, { db, owner })` (CREATE DATABASE … OWNER, REVOKE ALL FROM PUBLIC); `swapDatabase(pool, { live, incoming, old })`; `renameDatabase(pool, from, to)`. (`databaseSize` comes from Task 4.) Names are validated with the existing `ident()`; temporary names match `^basalt_(restore|old)_[0-9]+$`.
  - `server/src/projects/names.ts`: `restoreProjectName(base: string, at: Date): string`
  - `server/src/projects/service.ts`: `createForRestore(p: { name: string; majorVersion: number }): Promise<{ project: ProjectRow; password: string; rollback(): Promise<void> }>`. It reuses `create`'s checks, role, marker, row and defaults (internet off, backups on), with no audit row; `rollback` is `create`'s undo (dropOwnedProject, then delete the row)
  - Create `shared/fixtures/restore-names.json` (rows `{ base, startedAt, expected }`), the cases for `restoreProjectName`; Task 11's web preview reads the same file
- Test: `server/test/restore.int.test.ts`, `server/test/names.test.ts`

**Interfaces:**
- Produces:
```ts
export class RestoreService {
  constructor(o: { backups: BackupService; repo: BackupRepo; jobs: RestoreJobRepo; projects: ProjectService; projectRepo: ProjectRepo;
    tools: PgTools; queue: JobQueue; pools: AdminPools; registry: ServerRegistry; settings: SettingsRepo; vps: VpsSource; meta: pg.Pool; config: Config; logger: HbaLogger; clock?: () => Date });
  start(backupId: number, req: RestoreRequest, ctx: { ip: string }): Promise<RestoreJobView>;  // validates synchronously, then runs in the queue
  get(id: number): Promise<RestoreJobView>;
  recoverInterrupted(): Promise<void>;
}
```
- **Validation, before the job exists:**
  - The backup must be succeeded, in a reachable store (`BackupService.storeAt` isn't null), and not `meta`, else `409 not_restorable`.
  - Replace:
    - needs the backup's project to still exist and `confirmName` to equal its name (`400 confirm_mismatch`);
    - neither project may be busy (`409 busy`);
    - the server must be online (`409 version_unavailable`);
    - the free disk from `vps.latest()` must be at least `databaseSize × 1.2 + 256 MiB` when known (`409 not_enough_disk`, naming both sizes).
  - New: `targetMajor` defaults to the backup's major if enabled and online, else the smallest enabled online major ≥ it. A target older than the backup is a `400`.
- **New:** `creating` (via `createForRestore`, name from `restoreProjectName`; a taken name gives `409 name_taken`) → `loading` (pipe `store.get` through the hash into `pg_restore` with `restoreArgs(newRole)`) → `checking` (hash = row `sha256`) → `done`. Any failure drops the new project through `createForRestore`'s rollback and fails the job.
- **Replace:**
  1. `pre-backup`: `backups.backupProject(project, 'pre-restore', { inQueue: true })`. On failure the job fails and nothing changes.
  2. `loading`: into `basalt_restore_<jobId>` owned by the project role.
  3. `checking`.
  4. `swapping`, in one admin session on `postgres`:
     - `ALTER DATABASE live WITH ALLOW_CONNECTIONS false`
     - terminate its backends
     - `RENAME live TO basalt_old_<jobId>`
     - `RENAME incoming TO live`
     - then `DROP DATABASE basalt_old_<jobId> WITH (FORCE)`
     - If the second rename fails, rename the old database back and re-allow connections.
  5. `done`.
  - On failure before the swap, drop the temporary database, leave live untouched and fail the job.
- **`recoverInterrupted`**, for each running job:
  - If the live database is missing and `basalt_old_<id>` exists, rename it back and re-allow connections.
  - Drop any leftover `basalt_restore_<id>`.
  - For a `new` job with a target project, drop it through `dropOwnedProject`.
  - Fail the job with "Interrupted by a restart".
- **Audit:** `restore.started` when the job is accepted; `restore.succeeded` or `restore.failed` at the end.

- [ ] **Step 1: Write the failing tests** (pg18 on a network, DockerPgTools, a `LocalStore` in a temp folder unless MinIO is named; the source project has rows, a view and a `SECURITY DEFINER` function):
  - `restore into new creates <name>-restore-<yyyymmdd>-<hhmm> with the backup's rows and its own password`
  - `restore into new on a newer major` (pg17 → pg18, two servers)
  - `a SECURITY DEFINER function survives restore owned by the project role`
  - `replace brings back the backup's rows and keeps the project's role and password`
  - `replace takes a pre-restore backup first`
  - `replace keeps the live database when pg_restore fails`: corrupt the middle bytes of the backup file in place
  - `replace with a checksum mismatch drops the temporary database and leaves live untouched`: overwrite the file with a different valid dump
  - `replace is refused with not_enough_disk when the VPS has too little free space` (a fake `vps`)
  - `startup recovery puts the old database back after a crash mid-swap`: simulate it by running only the first rename in a test, leaving a running job row, then calling `recoverInterrupted`
  - `meta and failed backups are not restorable`
  - `restore into new from a backup in cloud storage` (MinIO)
  - `restoreProjectName` runs every row of `shared/fixtures/restore-names.json`, which includes `invoice-app` / 2026-12-22 03:00 → `invoice-app-restore-20261222-0300`, a 40-character base cut to 15 characters, and a base whose cut ends in a hyphen
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.**
- [ ] **Step 5: Commit.** `feat(m3): restore into a new database or over the current one, never in place`

### Task 7: Pre-delete backup

**Files:**
- Modify: `server/src/projects/service.ts` (`remove`), `server/src/http/project-routes.ts` (delete body)
- Test: `server/test/project-delete-backup.int.test.ts`

**Interfaces:**
- **Consumes:** `backupProject(project, 'pre-delete')`, `BackupRepo.orphanProject`.
- **Produces:** `ProjectService.remove(name, confirmName, ctx, opts?: { skipBackup?: boolean })`.
  - `ProjectService` takes an optional `backups` dependency.
  - Order:
    1. confirm the name;
    2. reject a busy project (`409 busy`);
    3. probe the server;
    4. unless `skipBackup`, run the pre-delete backup to the current store (on failure: `502 backup_failed` with the backup's message; the project untouched);
    5. drop (unchanged M2 path);
    6. `orphanProject(id, now + retention_days)` before the row delete;
    7. audit `project.deleted` with `{ backup }`.
  - Delete body schema: `{ confirmName: string; skipBackup?: boolean }`.

- [ ] **Step 1: Write the failing tests.**
  - `delete takes a pre-delete backup and keeps the project's backups until its retention`
  - `a failed pre-delete backup stops the delete with backup_failed and the project still works`
  - `skipBackup deletes without a backup and audits backup: skipped`
  - `with nothing saved, the pre-delete backup goes to the local folder`
  - `delete while a backup of the project runs is busy`
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.** Also re-run `npm test -w server -- projects project-routes`, which are M2's delete tests and must still pass.
- [ ] **Step 5: Commit.** `feat(m3): back a project up before deleting it`

### Task 8: HTTP routes and startup wiring

**Files:**
- Create: `server/src/http/backup-routes.ts`
- Modify:
  - `server/src/http/app.ts`: `AppDeps` gains `backups`, `restores`, `scheduler`, `backupSettings`
  - `server/src/http/project-routes.ts`: project backups and summary fields
  - `server/src/start.ts`: build `LocalStore(config.localBackupDir)`, `LocalPgTools`, `JobQueue`, the services and the scheduler; call `backups.recoverInterrupted()` and `restores.recoverInterrupted()` after project recovery; `scheduler.start()` after `listen`; close order: scheduler stop → queue drain (kill the running tool) → existing closes
- Test: `server/test/backup-routes.int.test.ts`

**Interfaces (all behind the session guard and CSRF as in M2):**
- `GET /api/backups/storage` → `BackupStorageView`, with `local` filled from `LocalStore.disk()` and `BackupRepo.bytesIn('local')`
- `PUT /api/backups/storage` (`BackupStorageRequest`, zod, discriminated on `mode`):
  - `r2`: `accountId` matches `^[0-9a-f]{32}$`. `s3`: the endpoint must be an `http(s)://` URL. Both: bucket 3–63 characters of `[a-z0-9.-]`; prefix ≤ 200 characters with no `..`.
  - For `r2` and `s3` it first runs `test()` against the new settings (an omitted secret uses the saved one). A failure answers **502 `storage_error`** with the storage's message and saves nothing.
  - → 204; audited `backup.storage_changed` with detail `{ mode, endpoint, bucket, prefix }` for cloud or `{ mode: 'local' }`.
- `POST /api/backups/storage/test` (an `r2` or `s3` `BackupStorageRequest`; an omitted secret uses the saved one) → `StorageTestResult`. It always answers 200 with `ok` and a message, never the secret. `mode: 'local'` is a 400.
- `GET /api/backups/schedule` → `BackupSchedule`. `timeZone` comes from `Intl.DateTimeFormat().resolvedOptions().timeZone`.
- `PUT /api/backups/schedule` (`BackupScheduleRequest`; `enabled` boolean, time `HH:MM`, retention 1–365) → 204; the scheduler re-arms; audited.
- `GET /api/backups/summary` → `NightlySummary`
- `GET /api/backups/other?before=<id>` → `BackupPage` (`pageOther`, page size 50): deleted projects' and Basalt's own backups
- `GET /api/projects/:name/backups` → `ProjectBackups` (latest 100)
- `POST /api/projects/:name/backups` → 202 `BackupView`
- `GET /api/backups/:id/download` → 200 stream:
  - `content-type: application/octet-stream`
  - `content-disposition: attachment; filename="<filename>"`
  - `cache-control: no-store`
- `POST /api/backups/:id/restore` (`RestoreRequest`) → 202 `RestoreJobView`
- `GET /api/restores/:id` → `RestoreJobView`
- `DELETE /api/projects/:name` body gains `skipBackup`
- `GET /api/projects` and `/api/projects/:name/overview` carry the new summary fields. Overview also gains `backups: BackupView[]`, the latest 3.

- [ ] **Step 1: Write the failing tests.**
  - `storage GET never contains the secret, and neither does the audit row`
  - `PUT storage validates endpoint, bucket and prefix`
  - `storage test reports ok:false with a readable message for a wrong secret`
  - `back up now returns 202 and the row turns succeeded`
  - `with nothing saved, back up now writes to the local folder`
  - `PUT r2 derives the endpoint and saves only after a passing test`
  - `PUT cloud storage with a wrong secret is 502 storage_error and saves nothing`
  - `download streams the object with attachment headers and is audited`
  - `restore into new via the API, then GET /api/restores/:id reaches done`
  - `schedule PUT rejects 24:00 and re-arms nextRunAt`
  - `schedule PUT with enabled false makes nextBackupAt null for every project`
  - `backup endpoints need a session and state-changing ones need the CSRF token`
  - `the projects list shows lastBackup and nextBackupAt`
  - `main starts with nothing saved (local storage) and stops cleanly` (extend `main.int.test.ts`)
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test -w server -- backup-routes main http`, then `npm run typecheck -w server`.
- [ ] **Step 5: Commit.** `feat(m3): backup and restore API, scheduler wired into startup`

### Task 9: Disaster recovery from storage

**Files:**
- Create: `server/src/backups/disaster-recovery.ts`, `server/src/cli/restore-from-storage.ts`
- Modify: `server/src/cli/index.ts` (new command and usage line)
- Test: `server/test/dr-drill.int.test.ts`, `server/test/cli-args.test.ts`

**Interfaces:**
- Produces:
```ts
export interface DrOptions {
  config: Config; storage: RemoteConfig; tools: PgTools; withoutKey: boolean; log: (line: string) => void;
  adminPool?: (major: number) => pg.Pool;   // defaults to new AdminPools(config).get
}
export interface DrResult {
  restored: string[]; empty: string[]; skipped: Array<{ name: string; reason: string }>;
  passwords: 'original' | 'new'; adminNeedsSetup: boolean;
}
export async function restoreFromStorage(o: DrOptions): Promise<DrResult>;
// cli/restore-from-storage.ts
export interface DrArgs { endpoint: string; bucket: string; region: string; prefix: string; accessKeyId: string; forcePathStyle: boolean; withoutKey: boolean }
export function parseDrArgs(argv: string[]): DrArgs | { error: string };  // --account-id (R2, derives the endpoint) or --endpoint, plus --bucket and --access-key-id, required; --region default 'auto'; --prefix ''; --path-style true|false (default true); --without-key
```
- **The secret** comes from env `BASALT_RESTORE_SECRET_ACCESS_KEY`, or else one line from stdin. Its absence is an error message, not a prompt loop. This one-off variable exists only for this command; the dashboard never reads storage keys from the environment.
- **It needs cloud storage.** A bucket with no `manifest.json` is refused with "No recovery list in this bucket. Disaster recovery needs backups in cloud storage."
- **Steps:**
  1. Take the job advisory lock (fail if held: "Basalt is running a backup; try again in a minute").
  2. **Fresh check:** the meta database must have no admin user and no project. Otherwise refuse with "This install already has an account or projects; restore-from-storage only runs on a fresh install".
  3. Read `manifest.json`. With the key, `verifyManifest` must pass, else refuse "The recovery list's signature doesn't match this BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key". With `--without-key`, skip the check and say so.
  4. Restore the meta dump into `basalt_incoming` (no `--role`), check its sha256, `DROP DATABASE <meta> WITH (FORCE)`, rename incoming to meta, and run migrations.
  5. Mark running backup and restore rows failed, and delete the rows with `location = 'local'`: their files were on the lost VPS.
  6. With the key, `checkSecretKey` must pass. Without it:
     - delete the admin user, sessions and recovery codes (the `reset-admin` repo calls);
     - rewrite `key_check` for the current key;
     - re-seal the storage secret with the given secret;
     - give every project a new password (sealed).
  7. For each ready project in meta:
     - If its major isn't enabled, skip it with "Postgres <n> isn't turned on". Otherwise create the role with its password's SCRAM verifier, the marker, the database and the revoke (`createRoleAndDatabase`).
     - If the manifest lists a backup, load it with `restoreArgs(role)` and check the sha256; otherwise leave it empty and list it.
     - Delete project rows that are not ready.
  8. Print a summary without any password.
- **CLI output** ends with "Restart the dashboard now: docker compose restart basalt-app".

- [ ] **Step 1: Write the failing tests.**
  - `cli-args.test.ts`: required flags, defaults, unknown flag, `--path-style maybe` rejected, `--account-id` derives the R2 endpoint.
  - `dr-drill.int.test.ts` (MinIO; "old" pg17 and pg18 on a network; then fresh pg17 and pg18 with the same admin password):
    - `drill: rebuilds projects, passwords and admin from storage alone`. Build an old install through the real services: admin set up, two projects with data (one on 17, one on 18, one with internet on), `runNightly`. Run `restoreFromStorage` against the fresh servers. Assert:
      - the rows are equal;
      - each role logs in with its original password;
      - `AdminRepo` verifies the old password and TOTP secret;
      - the internet project's row still says on.
    - `refuses a manifest whose signature does not match` (tamper with one field)
    - `refuses to run on an install that already has an admin`
    - `without the key: restores data and issues new passwords`: passwords differ, rows equal, no admin user, `key_check` matches the new key
    - `a project on a version that isn't turned on is skipped with a reason`
    - `a bucket without a recovery list is refused`
    - `backup rows that were on the old VPS are dropped`
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.**
- [ ] **Step 5: Commit.** `feat(m3): basalt restore-from-storage and the recovery drill`

### Task 10: One sidebar for every page

The owner asked for no top menu anywhere. Every signed-in page gets the sidebar the project pages already have, and Settings opens into a submenu of pages (mockup 04 §0, §1 and §3). This replaces M1's top nav and splits the one long Settings page.

**Files:**
- Create:
  - `web/src/components/shell/AppLayout.tsx`: the sidebar, a breadcrumb bar and the page column, for every signed-in route
  - `web/src/components/shell/AppSidebar.tsx`, grown from `ProjectSidebar.tsx` (which is removed)
  - `web/src/lib/nav.ts`, `web/src/lib/nav.test.ts`
  - `web/src/pages/settings/`: `AccountPage.tsx`, `PublicAddressPage.tsx`, `DefaultsPage.tsx`, `PostgresVersionsPage.tsx`, `ActivityPage.tsx`, each a page around its existing section
- Modify:
  - `web/src/router.tsx`: one layout route (`AppLayout`) above `/projects`, `/server-health`, `/settings/*` and `/projects/$name/*`; `/settings` redirects to `/settings/account`
  - `web/src/components/shell/ProjectLayout.tsx`: still loads the project and shows the not-found, error and loading states, but no longer draws a frame or a top bar
  - `web/src/components/shell/AccountMenu.tsx`: the trigger is the sidebar's account row, and the menu opens upward
  - `e2e/m1.spec.ts`, `e2e/m2.spec.ts`, `e2e/helpers.ts`: navigate through the sidebar and the Settings submenu (they run in Task 14)
- Remove: `web/src/components/shell/TopNav.tsx`, `web/src/components/shell/GlobalLayout.tsx`, `web/src/pages/SettingsPage.tsx` (its Postgres-versions part moves to `PostgresVersionsPage.tsx`)

**Interfaces:**
- Produces, in `web/src/lib/nav.ts`:
```ts
export interface Crumb { label: string; to?: string }
export function crumbsFor(pathname: string): Crumb[];   // every crumb but the last has `to`
export const SETTINGS_PAGES: ReadonlyArray<{ to: string; label: string }>;
// Account /settings/account, Public address /settings/public-address, New-project defaults /settings/defaults,
// Postgres versions /settings/postgres, Activity log /settings/activity. Task 13 inserts Backups /settings/backups before Activity log.
export function sidebarState(pathname: string): { projectName: string | null; settingsOpen: boolean };
```

**Behaviour:**
- **The sidebar, top to bottom:**
  - the brand, then a full-width "New project" button;
  - the project switcher ("Choose a project" when none is open);
  - the **Project** group (Overview, SQL Editor, Tables, Backups, Monitoring, Settings), only while a project is open. Pages from later milestones stay disabled, as in M2;
  - the **Server** group: All projects (with the count), Server health, and Settings. Settings is a link to `/settings` plus a chevron button (`aria-expanded`) that opens the submenu;
  - the footer: "Postgres <n> · " while a project is open, "<n>% disk used", then the account row (avatar, "<username> · 2FA on") that opens the account menu.
- The Settings submenu is open on every `/settings/*` page and can be toggled elsewhere.
- **The breadcrumb bar** holds only the crumbs from `crumbsFor`; earlier crumbs are links. It has no buttons or menus.
- Page widths follow the project pages (max 1100 px). The Midnight tokens don't change.

- [ ] **Step 1: Write the failing tests** in `nav.test.ts`:
  - `crumbsFor`: `/projects` → Projects; `/projects/shop-api` → Projects › shop-api; `/projects/shop-api/settings` → Projects › shop-api › Settings; `/server-health` → Server health; `/settings/postgres` → Settings › Postgres versions; an unknown path → `[]`.
  - `sidebarState`: the project name for `/projects/shop-api/backups`, null for `/projects`; `settingsOpen` only under `/settings/`.
  - `SETTINGS_PAGES` has the order above.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w web -- nav`.
- [ ] **Step 3: Implement** the layout, the sidebar, the settings pages, the routes and the e2e navigation changes.
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test -w web` and `npm run typecheck -w web`. Screenshot Projects, Server health, a project's Overview and every Settings page against the dev stack, and compare them with mockup 04 §0, §1 and §3. Check by keyboard that every sidebar item is reachable with Tab.
- [ ] **Step 5: Commit.** `feat(m3-web): one sidebar for every page; Settings becomes a submenu`

### Task 11: Web foundation for backups

**Files:**
- Create: `web/src/lib/backups.ts`, `web/src/lib/backups.test.ts`
- Modify:
  - `web/src/api/queries.ts`: hooks for every Task 8 endpoint. Project backups refetch every 3 s while any entry is running, else every 30 s with the background flag. The restore job refetches every 2 s until it's done.
  - `web/src/components/shell/AppSidebar.tsx`: the project's Backups link enabled
  - `web/src/router.tsx`: `/projects/$name/backups`
  - `web/src/pages/project/OverviewPage.tsx`: "Last backup" stat card and Backups panel (latest 3, "Restore…" link to the project Backups page), mockup 01 option A
  - `web/src/pages/ProjectsPage.tsx` and `web/src/components/projects/ProjectsTable.tsx`: "Last night's backups" card and "Last backup" column, mockup 02 §2
- Test: `web/src/lib/backups.test.ts`

**Interfaces:**
- Produces:
```ts
export function kindLabel(k: BackupKind): string;                  // Nightly | Manual | Before restore | Before delete
export function formatWhen(iso: string, now: Date): string;        // 'Today, 03:00' | 'Yesterday, 03:30' | 'Dec 19, 16:42' | 'Dec 19 2025, 16:42' (other year)
export function formatTook(startIso: string, endIso: string | null, now: Date): string; // '0:42', '12:05', '1:02:10'; running → '0:18 so far'
export function lastBackupCell(s: ProjectSummary, now: Date): { text: string; tone: 'ok' | 'bad' | 'muted' }; // '✓ Today 03:00' | '✕ Failed' | 'Tonight 03:00' (none yet) | 'Off' (the project's or the server's nightly backups are off)
export function nightlyCard(n: NightlySummary): { value: string; tone: 'ok' | 'bad' | 'muted'; note: string | null };
export function restoreNamePreview(base: string, startedAtIso: string): string; // same rule as server restoreProjectName
```
- `restoreNamePreview` runs the rows of `shared/fixtures/restore-names.json`, which Task 6 created for the server rule.

- [ ] **Step 1: Write the failing tests.**
  - `kindLabel` covers all kinds.
  - `formatWhen` covers today, yesterday, this year and another year.
  - `formatTook` covers three lengths and running.
  - `lastBackupCell` covers four states.
  - `nightlyCard` covers all ok, some failed, never run, nightly backups off ("Off"), and the note "Saved on this VPS only" when storage is local.
  - `restoreNamePreview` runs the fixture rows.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w web -- backups`.
- [ ] **Step 3: Implement the lib, the hooks, the navigation and the two page changes.**
- [ ] **Step 4: Run the tests and see them pass.** Run `npm run typecheck -w web`. Screenshot the Overview and Projects pages against the dev stack, compare them with mockups 01 and 02, and put the screenshots in the scratchpad, not the repo.
- [ ] **Step 5: Commit.** `feat(m3-web): backup hooks, labels, navigation and overview/projects backup cards`

### Task 12: Project Backups page and restore dialog

**Files:**
- Create:
  - `web/src/pages/project/BackupsPage.tsx`
  - `web/src/components/backups/BackupsTable.tsx` (shared with Task 13; prop `showProject`)
  - `web/src/components/backups/RestoreDialog.tsx`
  - `web/src/components/backups/RestoreProgress.tsx`
- Modify: `web/src/router.tsx`

**Behaviour (mockup 04 §1, §2):**
- **Header:** a "Nightly backups on/off" switch bound to the project's `backupsEnabled` (the existing project update; same flag as its Settings), the "Back up now" button (disabled while one runs; a 409 shows its message as a toast), and a summary strip with Last backup, Next backup with the time zone, Kept for, and Backups stored. The meta line ends with a "Storage settings" link to `/settings/backups`.
- **Off:** with the project's switch off, the warning box from mockup 04 §1b ("Nightly backups are off for this project. Its N existing backups are kept until they expire…"). With the server's switch off, the box says nightly backups are off for every project and links to `/settings/backups`.
- **Where backups are kept,** from the storage query: with cloud storage the header meta reads "Saved off the VPS to <provider> · <bucket>" (mockup 04 §1). On this VPS it reads "Saved on this VPS", and a slim notice above the table says "Backups are only on this VPS." with a "Set up Cloudflare R2" link to `/settings/backups`.
- **The table** shows rows with a running spinner and "so far", a failed row with the error text under the status, and Download (a plain link to the download endpoint) plus Restore… only when `downloadable` / `restorable`. "In previous storage" rows (an older cloud location) show that text instead of the actions.
- **RestoreDialog:**
  - The two choices, with "Into a new database" pre-selected and tagged Recommended.
  - New: shows the name preview and a version select limited to enabled online majors ≥ the backup's.
  - Replace: shows the three steps from the mockup with the backup size, and requires typing the project name.
  - On submit, switch to `RestoreProgress`, which polls the job and shows the steps (✓, running, pending).
  - On success:
    - New: "Open new project".
    - Replace: a toast "Restored shop-api from <when>" and invalidated project queries.
  - On failure: the error text, and for replace "Your database wasn't changed" when the job failed before `swapping`.
  - The dialog can be closed while the job runs; the page shows a "Restore running" notice from the job query.

- [ ] **Step 1: Write the failing tests** for `restoreChoices(backup: BackupView, servers: ServerView[]): { majors: number[]; defaultMajor: number | null; replaceAllowed: boolean }` in `web/src/lib/backups.ts`:
  - `majors` are the managed servers that are online with a major ≥ the backup's, ascending.
  - `defaultMajor` is the backup's major if it is in `majors`, else the first entry, else null.
  - `replaceAllowed` is `!backup.projectDeleted`.
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement the components.**
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test -w web` and typecheck. Screenshot the page and the dialog in all three states against the dev stack and compare them with mockup 04 §1–§2.
- [ ] **Step 5: Commit.** `feat(m3-web): project backups page and restore dialog`

### Task 13: Settings → Backups and the delete dialog

**Files:**
- Create:
  - `web/src/pages/settings/BackupsPage.tsx` (route `/settings/backups`; crumbs Settings › Backups)
  - `web/src/components/backups/StorageForm.tsx`, `ScheduleForm.tsx`, `NightlySummary.tsx`
- Modify:
  - `web/src/router.tsx` and `web/src/lib/nav.ts`: the route, and "Backups" in `SETTINGS_PAGES` before Activity log (extend the `nav.test.ts` order test)
  - `web/src/pages/project/ProjectSettingsPage.tsx` (delete dialog and Backups section copy)

**Behaviour (mockup 04 §3, §3b, §4):**
- **StorageForm ("Where backups go"):**
  - A `Segmented` choice: **This VPS** (the default), **Cloudflare R2**, **Other S3**.
  - **This VPS:** the folder path, the free disk ("31 GB free of 80 GB") and the space used by backups. It shows the warning "These backups live on the same disk as your databases. If the VPS is lost, they're lost too." and a "Set up Cloudflare R2" button that switches the choice. Save appears only when switching back from cloud.
  - **Cloudflare R2:** Account ID (its hint shows the derived endpoint), Bucket, Folder (optional), Access key ID and Secret access key. Below them: "Keys are kept encrypted in Basalt, never in a file on the server." and where to find them (Cloudflare → R2 → Manage API tokens).
  - **Other S3:** endpoint, region, bucket, folder (optional), access key ID and secret, with a path-style switch (default on) under "More options".
  - The secret placeholder is "Saved · type to replace" when one is set; it is required on the first cloud save.
  - Cloud buttons: "Test connection" (sends the form as typed and shows the ok or failure box) and "Save" (the server tests again first; a failure shows the same box and nothing changes).
  - The header badge reads "This VPS only" for local, "✓ Connected" after a passing test or save in this session, and "Saved" otherwise.
- **Local banner** at the top of the page while storage is This VPS: "Backups are only on this VPS. They protect against mistakes, not against losing the server." with a "Set up Cloudflare R2" link (mockup 04 §3b).
- **ScheduleForm:** the "Nightly backups" switch for the whole server ("Off stops the nightly run for every project. Back up now, and the backups before a delete or a replace, still run."), the time and the default retention, with the time-zone hint and the keep-3 note.
- **NightlySummary:** three cards: last night, Basalt's own data, and the recovery list. With local storage the middle card shows the disk used by backups, the free space and the 15% floor instead (mockup 04 §3b).
- **The "Deleted projects and Basalt's own data" table** (`GET /api/backups/other`), headed by the note "A live project's backups are on its own Backups page.":
  - Rows of deleted projects show "deleted <date>" and "Kept until <date>", with "Restore as new…", which opens `RestoreDialog` locked to new.
  - The Basalt's-own-data row offers Download only.
  - Load more, as in the audit log.
- **Delete dialog** (project settings):
  - **Backs up to the cloud:** copy "Basalt first backs up <db> (kept for N days)…" and the button "Back up and delete" (spinner text "Backing up…").
  - **Backs up to this VPS:** the same, with "to this VPS" in the copy and the hint "The backup stays on this VPS only." with a "Set up Cloudflare R2" link.
  - **On `backup_failed`:** keep the dialog open with the danger box and the message, and show the "Delete without a backup" checkbox. Ticking it switches the button to "Delete without backup", which sends `skipBackup: true`.
- **The project Backups section** copy drops "arrive in a later update" and reads "Nightly at <time>, kept <N> days".

- [ ] **Step 1: Write the failing tests** in `web/src/lib/backups.ts`:
  - `storageFormState(view: BackupStorageView, draft: BackupStorageRequest): { secretRequired: boolean; canSave: boolean; canTest: boolean; endpointPreview: string | null }`:
    - the secret is required for a cloud mode when `!view.remote?.secretSet`;
    - R2 needs a 32-character lowercase hex Account ID, and `endpointPreview` is the derived endpoint (S3: the typed endpoint; local: null);
    - Save needs every required field, a valid `http(s)` endpoint for S3, and a change from the view (a mode switch counts);
    - Test needs the same fields but no change, and is never available for local.
  - `deleteDialogMode(lastErrorCode: string | null, skipTicked: boolean): 'backup-then-delete' | 'backup-failed' | 'skip-backup'`. The "to this VPS" copy comes from the storage mode.
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test -w web` and typecheck. Screenshot Settings → Backups in both storage modes and the three delete states, and compare them with mockup 04 §3, §3b and §4.
- [ ] **Step 5: Commit.** `feat(m3-web): Settings → Backups with storage choice, schedule switch and deleted projects' backups; delete backs up first`

### Task 14: Deploy, install guide and full-stack e2e

**Files:**
- Modify:
  - `deploy/docker-compose.yml`: `basalt-app` gets `TZ: ${TZ:-UTC}` and the volume `backups:/var/lib/basalt/backups`, with a top-level `backups` volume
  - `Dockerfile`: create `/var/lib/basalt/backups` owned by `node`, so a new volume starts writable by the app
  - `deploy/.env.example`: `TZ=UTC`, with the comment "Your VPS time zone, e.g. Europe/Berlin. Nightly backups run at this zone's 03:00."
  - `docs/install.md`
  - `e2e/helpers.ts`
  - `server/test/compose.test.ts`: the e2e file's MinIO tag equals `MINIO_IMAGE`, and `basalt-app` mounts the `backups` volume at `/var/lib/basalt/backups`
- Create:
  - `deploy/docker-compose.e2e.yml`: a `minio` service with the pinned tag, on `edge`, published on `127.0.0.1:9000` only, dev credentials from the file. Used only with `-f deploy/docker-compose.yml -f deploy/docker-compose.e2e.yml`.
  - `e2e/m3.spec.ts`

**install.md gains these sections:**
1. **"Backups":**
   - Out of the box, backups go to the `backups` volume on the VPS. They protect against mistakes, not against losing the VPS. Local backups stop at 15% free disk.
   - **Set up Cloudflare R2 in Settings → Backups:**
     1. In Cloudflare, create a bucket.
     2. R2 → Manage API tokens → create a token with Object Read & Write, applied to that bucket only.
     3. Copy the Account ID, Access Key ID and Secret Access Key into the page.
     4. Test connection, then Save.
   - The keys are typed only on that page, never into `.env`. Save them in your password manager next to the recovery kit: `restore-from-storage` asks for them if the VPS is lost.
   - Other S3-compatible services go under "Other S3": Backblaze B2 (`https://s3.<region>.backblazeb2.com`, region as shown), AWS S3, Wasabi, and EU-jurisdiction R2 buckets (`https://<account>.eu.r2.cloudflarestorage.com`).
   - Don't add bucket lifecycle rules shorter than your retention. The storage key can read every dump, so keep it bucket-scoped.
   - Switching storage changes where new backups go. Backups already on the VPS stay listed and restorable until they expire.
2. **"Time zone and schedule":** `TZ`.
3. **"If the VPS is lost":** the exact sequence:
   1. Install on a new VPS with the recovery-kit `BASALT_SECRET_KEY` in `.env` *before* `init.sh` (init.sh keeps an existing key).
   2. `docker compose up -d --build`.
   3. Don't open the setup page.
   4. `read -rs S3_SECRET`.
   5. `printf '%s\n' "$S3_SECRET" | docker compose exec -T basalt-app basalt restore-from-storage --account-id … --bucket … --access-key-id …` (R2; other services use `--endpoint` and `--region`).
   6. `docker compose restart basalt-app`.
   7. Sign in with your old account.
   8. Point apps (or DNS) at the new VPS.
   - Also the `--without-key` variant, and the manual route with plain `pg_restore` from a downloaded dump.
   - Disaster recovery needs cloud storage: backups that were only on the VPS are lost with it.
4. **"First install on your VPS (checklist)":**
   - The git remote clone.
   - DNS A record only.
   - Ports 80/443, and an existing reverse proxy.
   - `BASALT_PG_VERSIONS`, the RAM note, and `TZ`.
   - `init.sh`, `up`, setup, **Cloudflare R2 in Settings → Backups** (Test connection, then Save), and **Back up now on a throwaway project, then restore it as new**. Live apps move only after this, once backups leave the VPS.
5. **"Upgrading from M2":** `git pull`, re-run `init.sh` (no new secrets), and `up -d --build`, which also creates the `backups` volume. Nothing else changes.

**e2e (`m3.spec.ts`, Compose stack with the e2e override):**
1. Sign in. There is no top menu. Sidebar → Settings → Backups shows "This VPS" and the local banner, with nothing to set up.
2. Create a project and insert rows over the elsewhere URL with internet on, or through a container as M2 did.
3. Back up now; the row reaches "Done". `docker compose exec basalt-app ls /var/lib/basalt/backups/projects/<name>` lists one `.dump`.
4. Download; the file starts with `PGDMP`.
5. Restore into new; open the new project; the rows are there. Turn the project's nightly backups off on its Backups page: the notice shows and the Projects list says "Off". Turn them back on.
6. Create the bucket with `@aws-sdk/client-s3` from the test against `http://127.0.0.1:9000`. Choose Other S3 (`http://minio:9000`) and Save with a wrong secret first: the failure box shows and the mode stays "This VPS". Then Test connection with the right secret (ok) and Save.
7. Change rows, then Back up now: the new backup is in the bucket. Replace from the first (local) backup: the rows are back and a "Before restore" backup is listed.
8. Delete the project; "Back up and delete" succeeds; under Backups → Deleted projects its "Before delete" row offers Restore as new.
9. `docker compose exec basalt-app pg_dump --version` prints 19.
10. Clean up the e2e projects and switch storage back to This VPS, so the run is repeatable.

- [ ] **Step 1: Write `m3.spec.ts` and the guide sections.**
- [ ] **Step 2: Rebuild the `basalt` stack with the override** (never `down -v`) and run `npx playwright test -c e2e/playwright.config.ts` with `E2E_COMPOSE=1`. M1, M2 and M3 must all pass.
- [ ] **Step 3: Fix any guesses in the spec.** Report product bugs instead of patching product code here.
- [ ] **Step 4: Run `npm test` (server and web).**
- [ ] **Step 5: Commit.** `test(m3): full-stack backups e2e; install guide for storage, recovery and the first VPS install`
