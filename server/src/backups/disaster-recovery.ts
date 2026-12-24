import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';
import { AdminRepo } from '../auth/admin-repo.js';
import type { Config } from '../config.js';
import { randomToken } from '../crypto/tokens.js';
import { createPool, quoteIdent, runMigrations } from '../db/meta.js';
import { createProjectDatabase, createProjectRole, databaseExists, dbOrRoleExists, dropOwnedProject } from '../projects/pg-admin.js';
import { ProjectRepo, type ProjectRow } from '../projects/repo.js';
import { generateProjectPassword, scramVerifier } from '../projects/secrets.js';
import { AdminPools } from '../servers/admin-pools.js';
import { checkSecretKey, DR_IN_PROGRESS_KEY, StartupError } from '../startup/guards.js';
import { MANIFEST_KEY } from './keys.js';
import { LocalStore } from './local-store.js';
import { verifyManifest, type Manifest, type SignedManifest } from './manifest.js';
import { ObjectStore } from './object-store.js';
import { restoreArgs, type PgTools } from './pg-tools.js';
import { JOB_LOCK, primaryClient } from './queue.js';
import { BackupRepo, RestoreJobRepo } from './repo.js';
import { checkLoaded, loadArchive, StageFailed, stageVerified } from './restore.js';
import { BackupSettings, type RemoteConfig } from './settings.js';
import { normalizePrefix, StorageError, type BackupStore, type PutResult } from './store.js';

export interface DrOptions {
  config: Config; storage: RemoteConfig; tools: PgTools; withoutKey: boolean; log: (line: string) => void;
  /** Cloudflare R2's account id when the storage is R2 (--account-id); saved with the storage settings. */
  accountId?: string | null;
  adminPool?: (major: number) => pg.Pool; // defaults to new AdminPools(config).get
  /** The backup folder, where each dump is downloaded and verified before pg_restore reads it. Default: config.localBackupDir. */
  local?: LocalStore;
}
export interface DrResult {
  restored: string[]; empty: string[]; skipped: Array<{ name: string; reason: string }>;
  passwords: 'original' | 'new'; adminNeedsSetup: boolean;
}

/** A refusal or failure, for the owner: the CLI prints its message alone. It never carries the storage secret. */
export class DrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DrError';
  }
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));
/** Where Basalt's own data is loaded and made ready before it replaces this install's (empty) database. */
const INCOMING = 'basalt_incoming';
const DAY_MS = 86_400_000;
const LOCK_HELD = 'Basaltdb is running a backup; try again in a minute';
const NOT_FRESH = 'This install already has an account or projects; restore-from-storage only runs on a fresh install';
const NO_MANIFEST = 'No recovery list in this bucket. Disaster recovery needs backups in cloud storage.';
const BAD_SIGNATURE = "The recovery list's signature doesn't match this BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key";
const OTHER_KEY = "Basaltdb's data in the recovery list was sealed with another BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key";
const RESUME_OTHER_KEY = 'The recovery that stopped partway was started with another BASALT_SECRET_KEY: set that key and run restore-from-storage again.';
const INTERRUPTED = 'Interrupted: the VPS it ran on was lost (Basaltdb was restored from cloud storage)';

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const dumpSchema = z.object({ key: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), at: z.string() });
const manifestSchema = z.object({
  version: z.literal(1),
  writtenAt: z.string(),
  primaryMajor: z.number().int(),
  meta: dumpSchema.nullable(),
  projects: z.array(z.object({
    name: z.string(), majorVersion: z.number().int(), dbName: z.string(), roleName: z.string(), backup: dumpSchema,
  })),
});
type Dump = z.infer<typeof dumpSchema>;

const locationSchema = z.object({ accountId: z.string().nullable(), endpoint: z.string(), bucket: z.string(), prefix: z.string() });
type Location = z.infer<typeof locationSchema>;

/**
 * Ruling R25: what a recovery that stopped partway continues from, kept in Basalt's database (setting
 * dr_in_progress) from just before the swap until the very end. `dumps` are each ready project's, by id, as the
 * recovery list named them when the recovery began; `started` is recorded before a project's CREATE ROLE, `done`
 * once its data is loaded and checked, or it was skipped and removed.
 */
const progressSchema = z.object({
  version: z.literal(1),
  storage: locationSchema,
  withoutKey: z.boolean(),
  dumps: z.record(z.string(), dumpSchema),
  started: z.array(z.number().int()),
  done: z.array(z.object({
    id: z.number().int(), name: z.string(), kind: z.enum(['restored', 'empty', 'skipped']), reason: z.string().optional(),
  })),
});
type Progress = z.infer<typeof progressSchema>;
type Done = Progress['done'][number];

interface Ctx {
  config: Config; storage: RemoteConfig; accountId: string | null; tools: PgTools; withoutKey: boolean;
  log: (line: string) => void; adminPool: (major: number) => pg.Pool; local: LocalStore;
  /** The text with the storage secret masked: for everything that leaves restoreFromStorage. */
  redact: (text: string) => string;
  /** Set once Basalt's restored data is in place (or a recovery that stopped partway is continued). */
  partway: boolean;
}

/** `created`: this run created the project's role, so removeProject may drop it and the database it owns (R25). */
type Outcome = { kind: 'restored' } | { kind: 'empty' } | { kind: 'skipped'; reason: string; created: boolean };

/**
 * Rebuilds a fresh install from cloud storage alone: Basalt's own database, then each ready project's role (with its
 * password), database and latest dump, as the signed recovery list (manifest.json) names them. With `withoutKey` the
 * list's signature isn't checked, and everything sealed with the lost key is replaced: the admin account goes (setup
 * runs again) and project passwords are new. Either way the storage given becomes the storage setting (R26).
 *
 * Each dump is downloaded into the backup folder and its sha256 checked before pg_restore reads any of it. Basalt's
 * own dump loads as the admin (it belongs to basalt_admin) into basalt_incoming, where it is also migrated and
 * cleaned up; only then does it replace this install's database, so a refusal or failure before that (a ready
 * project on a Postgres version that isn't turned on, R23, or whose role or database is already there, R25) leaves
 * the install as it was. Each project dump loads as the project's own login (R20); a project that can't be restored
 * is removed, its backups kept as a deleted project's. If the run stops after the swap, running it again continues
 * where it stopped (R25). Holds the job lock throughout, so the dashboard's backups and restores wait.
 */
export async function restoreFromStorage(o: DrOptions): Promise<DrResult> {
  const secret = o.storage.secretAccessKey;
  const redact = (s: string): string => (secret === '' ? s : s.split(secret).join('***'));
  const pools = o.adminPool ? null : new AdminPools(o.config);
  const c: Ctx = {
    config: o.config, storage: o.storage, accountId: o.accountId ?? null, tools: o.tools, withoutKey: o.withoutKey,
    log: (line) => o.log(redact(line)),
    adminPool: o.adminPool ?? ((major) => pools!.get(major)),
    local: o.local ?? new LocalStore(o.config.localBackupDir),
    redact,
    partway: false,
  };
  try {
    return await withJobLock(c.config, () => recover(c));
  } catch (e) {
    if (!c.partway) throw new DrError(redact(e instanceof DrError ? e.message : `Disaster recovery stopped: ${reason(e)}`));
    throw new DrError(redact(`Recovery stopped partway: ${reason(e).replace(/\.$/, '')}. `
      + 'Run the same restore-from-storage command again to continue; finished projects are kept.'));
  } finally {
    await pools?.closeAll();
  }
}

async function recover(c: Ctx): Promise<DrResult> {
  const install = await inspectInstall(c.config);
  if (install !== 'fresh') refuseOtherRecovery(c, install);
  const store = new ObjectStore(c.storage);
  const folder = c.storage.prefix === '' ? '' : `, folder ${c.storage.prefix}`;
  c.log(`Reading the recovery list in bucket ${c.storage.bucket} at ${c.storage.endpoint}${folder}`);
  // Read on a re-run too: it proves the storage given still opens the bucket before anything changes.
  const manifest = await readManifest(c, store);
  let progress: Progress;
  if (install === 'fresh') {
    if (manifest.meta === null) throw new DrError("The recovery list has no backup of Basaltdb's own data, so there is nothing to restore from.");
    c.log(`Restoring Basaltdb's own data, as backed up at ${manifest.meta.at}`);
    progress = await restoreMeta(c, store, manifest);
  } else {
    progress = install;
    await checkResume(c, progress);
    c.partway = true;
    c.log('Continuing the recovery that stopped partway; finished projects are kept');
  }
  const meta = poolOn(c.config, c.config.metaDatabase);
  try {
    const result = await restoreProjects(c, store, meta, progress);
    summarize(c, result);
    // Only now can the dashboard start (checkNoRecoveryInProgress).
    await meta.query('delete from setting where key = $1', [DR_IN_PROGRESS_KEY]);
    return result;
  } finally {
    await meta.end();
  }
}

/** Runs `fn` holding the job advisory lock in a session of its own; refuses at once if another process holds it. */
async function withJobLock<T>(config: Config, fn: () => Promise<T>): Promise<T> {
  const client = await primaryClient(config)();
  try {
    const { rows } = await client.query<{ ok: boolean }>('select pg_catalog.pg_try_advisory_lock($1) as ok', [JOB_LOCK]);
    if (rows[0]?.ok !== true) throw new DrError(LOCK_HELD);
    return await fn();
  } finally {
    // Ending the session releases the lock.
    await client.end().catch(() => {});
  }
}

function poolOn(config: Config, database: string): pg.Pool {
  return createPool(config.pgEndpoints[config.pgPrimaryVersion]!, config.pgAdminUser, config.pgAdminPassword, database, 2);
}

async function readProgress(meta: pg.Pool): Promise<Progress | null> {
  const { rows } = await meta.query<{ value: unknown }>('select value from setting where key = $1', [DR_IN_PROGRESS_KEY]);
  if (rows.length === 0) return null;
  const parsed = progressSchema.safeParse(rows[0]!.value);
  if (!parsed.success) throw new DrError("The recovery that stopped partway isn't in a form this version of Basaltdb can read.");
  return parsed.data;
}

async function writeProgress(meta: pg.Pool, progress: Progress): Promise<void> {
  await meta.query(
    'insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value',
    [DR_IN_PROGRESS_KEY, JSON.stringify(progress)],
  );
}

/**
 * 'fresh' (no admin user, not even a setup in progress, and no project), or the progress of a recovery that stopped
 * partway (R25); anything else is refused. Changes nothing.
 */
async function inspectInstall(config: Config): Promise<'fresh' | Progress> {
  const meta = poolOn(config, config.metaDatabase);
  try {
    const exists = async (table: string): Promise<boolean> => {
      const { rows } = await meta.query<{ present: boolean }>('select pg_catalog.to_regclass($1) is not null as present', [`public.${table}`]);
      return rows[0]!.present;
    };
    if (await exists('setting')) {
      const progress = await readProgress(meta);
      if (progress) return progress;
    }
    const used = async (table: 'admin_user' | 'project'): Promise<boolean> =>
      (await exists(table)) && ((await meta.query(`select 1 from public.${table} limit 1`)).rowCount ?? 0) > 0;
    if ((await used('admin_user')) || (await used('project'))) throw new DrError(NOT_FRESH);
    return 'fresh';
  } catch (e) {
    // No Basalt database at all yet: there is nothing to lose either.
    if ((e as { code?: unknown }).code === '3D000') return 'fresh';
    throw e;
  } finally {
    await meta.end();
  }
}

function locationOf(c: Ctx): Location {
  return {
    accountId: c.accountId, endpoint: c.storage.endpoint.replace(/\/+$/, ''), bucket: c.storage.bucket, prefix: c.storage.prefix,
  };
}

const sameLocation = (a: Location, b: Location): boolean => a.accountId === b.accountId
  && a.endpoint.replace(/\/+$/, '') === b.endpoint.replace(/\/+$/, '') && a.bucket === b.bucket
  && normalizePrefix(a.prefix) === normalizePrefix(b.prefix);

/** The projects this recovery rebuilds. An adopted one lives on a server that isn't Basalt's. */
const ownOnly = (projects: ProjectRow[]): ProjectRow[] => projects.filter((p) => p.source === 'created');

const describeLocation = (l: Location): string => `bucket ${l.bucket} at ${l.endpoint}${l.prefix === '' ? '' : `, folder ${l.prefix}`}`;

/** A re-run continues only the recovery that stopped: from the same storage, with the same --without-key. */
function refuseOtherRecovery(c: Ctx, progress: Progress): void {
  if (sameLocation(locationOf(c), progress.storage) && progress.withoutKey === c.withoutKey) return;
  throw new DrError(`A recovery from ${describeLocation(progress.storage)}${progress.withoutKey ? ', with --without-key,' : ''} stopped partway: `
    + 'run restore-from-storage again with that storage and the same options to finish it.');
}

/** manifest.json, its signature checked against BASALT_SECRET_KEY unless `withoutKey`. */
async function readManifest(c: Ctx, store: BackupStore): Promise<Manifest> {
  let raw: unknown;
  try {
    raw = await store.getJson<unknown>(MANIFEST_KEY);
  } catch (e) {
    if (e instanceof StorageError && e.kind === 'not_found') throw new DrError(NO_MANIFEST);
    throw new DrError(`Couldn't read the recovery list: ${reason(e)}`);
  }
  if (c.withoutKey) {
    c.log("--without-key: the recovery list's signature was not checked, so nothing vouches for the dumps it names or "
      + "their checksums, and Basaltdb's own data from this bucket will be loaded as the Postgres superuser: use this only "
      + 'with a bucket you control. Project passwords will be new, and the dashboard account is removed (first-run setup '
      + 'runs again).');
  } else if (!verifyManifest(c.config.secretKey, raw as SignedManifest)) {
    throw new DrError(BAD_SIGNATURE);
  } else {
    c.log("The recovery list's signature matches this BASALT_SECRET_KEY");
  }
  const parsed = manifestSchema.safeParse((raw as { body?: unknown } | null)?.body);
  if (!parsed.success) throw new DrError("The recovery list isn't in a form this version of Basaltdb can read.");
  return parsed.data;
}

/**
 * Downloads `dump` into the backup folder, checks its sha256 (stageVerified), then hands the verified copy to `fn`;
 * the copy is removed afterwards, whatever happens. With `retryAs` (a project's name) a failed download or check is
 * tried once more.
 */
async function withVerifiedCopy<T>(
  c: Ctx, store: BackupStore, dump: Dump, fn: (copy: { store: BackupStore; key: string }, verified: PutResult) => Promise<T>,
  retryAs?: string,
): Promise<T> {
  const staging = `.restore-dr-${randomToken(9)}`;
  const stage = (): Promise<PutResult> => stageVerified(c.local, { store, key: dump.key }, staging, { sha256: dump.sha256, sizeBytes: null });
  try {
    let verified: PutResult;
    try {
      verified = await stage();
    } catch (e) {
      if (retryAs === undefined) throw e;
      c.log(`Downloading the backup of ${retryAs} failed (${reason(e)}); trying once more`);
      verified = await stage();
    }
    return await fn({ store: c.local, key: staging }, verified);
  } finally {
    await c.local.delete(staging).catch((e: unknown) => {
      c.log(`warning: couldn't remove the downloaded copy ${staging} from ${c.config.localBackupDir}; remove it by hand: ${reason(e)}`);
    });
  }
}

const dropIncoming = (primary: pg.Pool): Promise<unknown> => primary.query(`DROP DATABASE IF EXISTS ${quoteIdent(INCOMING)} WITH (FORCE)`);

/**
 * Loads the verified meta dump into basalt_incoming, migrates and prepares it there (prepareIncoming), checks again
 * that this install is fresh, and only then drops this install's database and renames basalt_incoming in its place.
 * Until that drop, a failure drops basalt_incoming and leaves the install as it was.
 */
async function restoreMeta(c: Ctx, store: BackupStore, manifest: Manifest): Promise<Progress> {
  const { config } = c;
  const dump = manifest.meta!;
  const primary = c.adminPool(config.pgPrimaryVersion);
  let progress: Progress;
  try {
    await withVerifiedCopy(c, store, dump, async (copy, verified) => {
      // A leftover of an interrupted run was never live.
      await dropIncoming(primary);
      await primary.query(`CREATE DATABASE ${quoteIdent(INCOMING)}`);
      const loaded = await loadArchive(c.tools, copy, { major: config.pgPrimaryVersion, database: INCOMING }, restoreArgs(null));
      checkLoaded(dump.sha256, verified, loaded);
    });
    progress = await prepareIncoming(c, manifest);
    // The dashboard runs alongside: its first-run setup may have been completed since the first check (R25).
    if ((await inspectInstall(config)) !== 'fresh') throw new DrError(NOT_FRESH);
  } catch (e) {
    await dropIncoming(primary).catch((de: unknown) => {
      c.log(`warning: couldn't drop ${INCOMING} on Postgres ${config.pgPrimaryVersion}; drop it by hand: ${reason(de)}`);
    });
    if (e instanceof DrError) throw e;
    throw new DrError(`Basaltdb's own data couldn't be restored, so this install is unchanged: ${reason(e)}`);
  }
  try {
    await primary.query(`DROP DATABASE IF EXISTS ${quoteIdent(config.metaDatabase)} WITH (FORCE)`);
    await primary.query(`ALTER DATABASE ${quoteIdent(INCOMING)} RENAME TO ${quoteIdent(config.metaDatabase)}`);
  } catch (e) {
    // A rename that landed all the same (its reply lost) has done the swap: carry on.
    const landed = await databaseExists(primary, config.metaDatabase)
      .then(async (there) => there && !(await databaseExists(primary, INCOMING)), () => false);
    if (!landed) {
      await dropIncoming(primary).catch(() => {});
      // With no Basalt database left (or the fresh one), the install counts as fresh again.
      throw new DrError(`Couldn't put Basaltdb's restored data in place of the database ${config.metaDatabase}: ${reason(e)}. `
        + 'Run restore-from-storage again.');
    }
  }
  c.partway = true;
  c.log("Basaltdb's own data is restored");
  return progress;
}

/**
 * Ruling R23: a ready project on a Postgres version this install doesn't run would be left as a row with no role or
 * database, so the whole run is refused before anything is created.
 */
function refuseVersionsOff(config: Config, projects: ProjectRow[]): void {
  const off = projects.filter((p) => !config.pgVersions.includes(p.majorVersion));
  if (off.length === 0) return;
  const majors = [...new Set(off.map((p) => p.majorVersion))].sort((a, b) => a - b);
  const names = off.map((p) => p.name).sort();
  throw new DrError(`Turn on Postgres ${majors.join(', ')} in BASALT_PG_VERSIONS (used by ${names.join(', ')}), restart, `
    + 'and run restore-from-storage again. Nothing was changed.');
}

/**
 * Ruling R25: a role or database a project would get that is already on its server comes from an earlier install
 * (a surviving volume, a snapshot), and may hold newer data than the backup: the whole run is refused, never
 * overwriting it.
 */
async function refuseExisting(c: Ctx, projects: ProjectRow[]): Promise<void> {
  const taken = new Map<number, string[]>();
  for (const p of projects) {
    if (!(await dbOrRoleExists(c.adminPool(p.majorVersion), p.dbName, p.roleName))) continue;
    taken.set(p.majorVersion, [...(taken.get(p.majorVersion) ?? []), ...new Set([p.roleName, p.dbName])]);
  }
  if (taken.size === 0) return;
  const each = [...taken].sort(([a], [b]) => a - b)
    .map(([major, names]) => `Postgres ${major} already has a role or database named ${names.sort().join(', ')}`);
  throw new DrError(`${each.join('; ')} from an earlier install. restore-from-storage won't overwrite them. Nothing was changed.`);
}

/**
 * In basalt_incoming: migrations; a refusal if a ready project's Postgres version isn't turned on, or its role or
 * database is already there; running backups and restores marked failed, and the backups that were on the old VPS
 * forgotten (their files went with it); project rows that weren't ready removed; then the key check, or without the
 * key, everything sealed with the lost key replaced; the storage given saved as the storage setting; and last, the
 * progress a re-run would continue from.
 */
async function prepareIncoming(c: Ctx, manifest: Manifest): Promise<Progress> {
  const { config } = c;
  const db = poolOn(config, INCOMING);
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    const projects = new ProjectRepo(db, config.secretKey);
    const ready = await projects.listReady();
    const own = ownOnly(ready);
    refuseVersionsOff(config, own);
    await refuseExisting(c, own);
    const backups = new BackupRepo(db);
    await backups.markRunningFailed(INTERRUPTED);
    const jobs = new RestoreJobRepo(db);
    for (const job of await jobs.listRunning()) await jobs.fail(job.id, INTERRUPTED);
    const forgotten = await backups.deleteInLocation('local');
    if (forgotten > 0) c.log(`Forgot ${forgotten} backup(s) that were stored on the old VPS: their files were lost with it`);

    // Half-made or half-deleted on the old VPS. Their backups stay, as a deleted project's do.
    for (const p of await projects.listInterrupted()) {
      await backups.orphanProject(p.id, new Date(Date.now() + p.retentionDays * DAY_MS));
      await projects.delete(p.id);
    }

    if (!c.withoutKey) {
      try {
        await checkSecretKey(db, config.secretKey);
      } catch (e) {
        if (e instanceof StartupError) throw new DrError(OTHER_KEY);
        throw e;
      }
    } else {
      await new AdminRepo(db, config.secretKey).deleteAll();
      // With no admin left to open, the check value is sealed afresh for this key.
      await db.query("delete from setting where key = 'key_check'");
      await checkSecretKey(db, config.secretKey);
      for (const p of own) await projects.setPassword(p.id, generateProjectPassword());
      // Sealed with the lost key: the owner enters them again.
      for (const p of ready) if (p.source === 'adopted') await projects.clearPassword(p.id);
      await db.query("update server set admin_credentials_enc = null where kind = 'connected'");
    }

    // Ruling R26: the storage given has just read the bucket; the stored one may be stale (keys rotated, or moved).
    const here = locationOf(c);
    const before = await new BackupSettings(db, config.secretKey).replaceRemote(c.accountId, c.storage);
    if (before === null || !sameLocation(before, here)) c.log(`Backup storage was updated to the location given to this command: ${describeLocation(here)}`);

    const listed = new Map(manifest.projects.map((p) => [p.name, p.backup]));
    const dumps: Record<string, Dump> = {};
    for (const p of own) {
      const dump = listed.get(p.name);
      if (dump) dumps[String(p.id)] = dump;
    }
    const progress: Progress = { version: 1, storage: here, withoutKey: c.withoutKey, dumps, started: [], done: [] };
    await writeProgress(db, progress);
    return progress;
  } finally {
    await db.end();
  }
}

/**
 * Before a re-run continues (R25): the key it was started with, a Postgres version for each project left, and
 * nothing already in the way of the projects it hasn't started. Changes nothing.
 */
async function checkResume(c: Ctx, progress: Progress): Promise<void> {
  const meta = poolOn(c.config, c.config.metaDatabase);
  try {
    try {
      await checkSecretKey(meta, c.config.secretKey);
    } catch (e) {
      if (e instanceof StartupError) throw new DrError(RESUME_OTHER_KEY);
      throw e;
    }
    const done = new Set(progress.done.map((d) => d.id));
    const left = ownOnly(await new ProjectRepo(meta, c.config.secretKey).listReady()).filter((p) => !done.has(p.id));
    refuseVersionsOff(c.config, left);
    await refuseExisting(c, left.filter((p) => !progress.started.includes(p.id)));
  } finally {
    await meta.end();
  }
}

/**
 * Each ready project not yet done, by name: its role and database, then its dump when the recovery list named one.
 * A project this recovery started but didn't finish is dropped (only what carries its marker) and done again.
 */
async function restoreProjects(c: Ctx, store: BackupStore, meta: pg.Pool, progress: Progress): Promise<DrResult> {
  const { config } = c;
  const repo = new ProjectRepo(meta, config.secretKey);
  const backups = new BackupRepo(meta);
  const done = new Set(progress.done.map((d) => d.id));
  const ready = (await repo.listReady()).sort(byName);
  const adopted = ready.filter((p) => p.source === 'adopted').map((p) => p.name);
  if (adopted.length > 0) {
    c.log(`Not restored, as they are on servers you connected and not on Basaltdb's own: ${adopted.join(', ')}. They stay in the list; `
      + 'their backups can be restored as new projects from the dashboard.');
  }
  for (const p of ownOnly(ready)) {
    if (done.has(p.id)) continue;
    if (progress.started.includes(p.id)) {
      await dropOwnedProject(c.adminPool(p.majorVersion), { db: p.dbName, role: p.roleName, marker: `basalt:project:${p.id}` });
    } else {
      progress.started.push(p.id);
      await writeProgress(meta, progress);
    }
    const outcome = await restoreProject(c, store, repo, p, progress.dumps[String(p.id)] ?? null);
    let entry: Done;
    if (outcome.kind === 'skipped') {
      const note = await removeProject(c, repo, backups, p, outcome.created);
      entry = { id: p.id, name: p.name, kind: 'skipped', reason: c.redact(`${outcome.reason}${note}`) };
      c.log(`Couldn't restore ${p.name}: ${entry.reason}`);
    } else {
      entry = { id: p.id, name: p.name, kind: outcome.kind };
      c.log(outcome.kind === 'restored' ? `Restored ${p.name}` : `Created ${p.name} empty: the recovery list has no backup of it`);
    }
    progress.done.push(entry);
    await writeProgress(meta, progress);
  }
  const result: DrResult = {
    restored: [], empty: [], skipped: [], passwords: progress.withoutKey ? 'new' : 'original', adminNeedsSetup: false,
  };
  for (const d of [...progress.done].sort(byName)) {
    if (d.kind === 'skipped') result.skipped.push({ name: d.name, reason: d.reason ?? '' });
    else result[d.kind].push(d.name);
  }
  result.adminNeedsSetup = (await new AdminRepo(meta, config.secretKey).setupState()) !== 'done';
  return result;
}

/**
 * A project that couldn't be restored leaves no ready row without its database (ruling R23). What this run created
 * for it is dropped (`created`: only a role carrying its marker, and the database that role owns; never one that was
 * already there, R25), its backups expire after its retention as a deleted project's do (they are listed with the
 * deleted projects', to restore as new), and its row goes. Returns a note for the reason when the drop failed.
 */
async function removeProject(c: Ctx, repo: ProjectRepo, backups: BackupRepo, p: ProjectRow, created: boolean): Promise<string> {
  let note = '';
  if (created) {
    try {
      await dropOwnedProject(c.adminPool(p.majorVersion), { db: p.dbName, role: p.roleName, marker: `basalt:project:${p.id}` });
    } catch (e) {
      note = ` Its role and database ${p.dbName} on Postgres ${p.majorVersion} couldn't be removed; drop them by hand: ${reason(e)}`;
    }
  }
  await backups.orphanProject(p.id, new Date(Date.now() + p.retentionDays * DAY_MS));
  await repo.delete(p.id);
  return note;
}

/** Every major is turned on here (refuseVersionsOff ran first). */
async function restoreProject(c: Ctx, store: BackupStore, repo: ProjectRepo, p: ProjectRow, backup: Dump | null): Promise<Outcome> {
  const skipped = (why: string, created: boolean): Outcome => ({ kind: 'skipped', reason: why, created });
  c.log(`Restoring ${p.name} on Postgres ${p.majorVersion}`);
  let password: string | null;
  try {
    password = await repo.getPassword(p.id);
  } catch {
    return skipped("Its stored password doesn't open with this BASALT_SECRET_KEY", false);
  }
  if (password === null) return skipped('It has no stored password', false);
  const pool = c.adminPool(p.majorVersion);
  try {
    await createProjectRole(pool, {
      role: p.roleName, verifier: scramVerifier(password), connectionLimit: p.connectionLimit, marker: `basalt:project:${p.id}`,
    });
  } catch (e) {
    // Nothing of this run's to drop: the role may well be someone else's.
    return skipped(`Couldn't create its role on Postgres ${p.majorVersion}: ${reason(e)}`, false);
  }
  try {
    await createProjectDatabase(pool, { db: p.dbName, role: p.roleName });
  } catch (e) {
    return skipped(`Couldn't create its database on Postgres ${p.majorVersion}: ${reason(e)}`, true);
  }
  if (backup === null) return { kind: 'empty' };
  const login = { user: p.roleName, password };
  try {
    await withVerifiedCopy(c, store, backup, async (copy, verified) => {
      // As the project's own login, never the admin with --role (ruling R20): the dump's data is the app's.
      const loaded = await loadArchive(c.tools, copy, { major: p.majorVersion, database: p.dbName, login }, restoreArgs(null));
      // If pg_restore read other bytes than were checked, removeProject drops what they loaded.
      checkLoaded(backup.sha256, verified, loaded);
    }, p.name);
  } catch (e) {
    // A download that failed twice for a passing reason (the connection, the storage, a full disk) stops the run
    // partway: removing the project would lose its name and password for good, and a re-run tries it again
    // (final review I2). A missing or mismatching dump, or a pg_restore that fails, won't do better on a re-run.
    if (e instanceof StageFailed && !e.lasting) throw e;
    return skipped(reason(e), true);
  }
  return { kind: 'restored' };
}

/** What happened, without any password. */
function summarize(c: Ctx, r: DrResult): void {
  const n = r.restored.length;
  c.log(n === 0 ? 'No project was restored from a backup' : `Restored ${n} ${n === 1 ? 'project' : 'projects'}: ${r.restored.join(', ')}`);
  if (r.empty.length > 0) c.log(`Created empty, as the recovery list has no backup of them: ${r.empty.join(', ')}`);
  for (const s of r.skipped) c.log(`Skipped ${s.name}: ${s.reason}`);
  if (r.skipped.length > 0) {
    c.log(`${r.skipped.length === 1 ? 'The skipped project was' : 'The skipped projects were'} removed: `
      + "the backups are listed with the deleted projects' in Settings → Backups, to restore as a new project");
  }
  c.log(r.passwords === 'original'
    ? 'Project passwords are the original ones: apps connect as before once they reach this VPS'
    : "Every project has a new password: copy each one from its project's page in the dashboard into its app");
  c.log(r.adminNeedsSetup
    ? "The dashboard account wasn't restored: open the dashboard and complete first-run setup (you'll need BASALT_SETUP_TOKEN)"
    : 'Sign in to the dashboard with your old account');
}
