import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';
import { AdminRepo } from '../auth/admin-repo.js';
import type { Config } from '../config.js';
import { randomToken } from '../crypto/tokens.js';
import { createPool, quoteIdent, runMigrations } from '../db/meta.js';
import { createRoleAndDatabase, databaseExists, dropOwnedProject } from '../projects/pg-admin.js';
import { ProjectRepo, type ProjectRow } from '../projects/repo.js';
import { generateProjectPassword, scramVerifier } from '../projects/secrets.js';
import { AdminPools } from '../servers/admin-pools.js';
import { checkSecretKey, StartupError } from '../startup/guards.js';
import { MANIFEST_KEY } from './keys.js';
import { LocalStore } from './local-store.js';
import { verifyManifest, type Manifest, type SignedManifest } from './manifest.js';
import { ObjectStore } from './object-store.js';
import { restoreArgs, type PgTools } from './pg-tools.js';
import { JOB_LOCK, primaryClient } from './queue.js';
import { BackupRepo, RestoreJobRepo } from './repo.js';
import { checkLoaded, loadArchive, stageVerified } from './restore.js';
import { BackupSettings, type RemoteConfig } from './settings.js';
import { StorageError, type BackupStore, type PutResult } from './store.js';

export interface DrOptions {
  config: Config; storage: RemoteConfig; tools: PgTools; withoutKey: boolean; log: (line: string) => void;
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
const LOCK_HELD = 'Basalt is running a backup; try again in a minute';
const NOT_FRESH = 'This install already has an account or projects; restore-from-storage only runs on a fresh install';
const NO_MANIFEST = 'No recovery list in this bucket. Disaster recovery needs backups in cloud storage.';
const BAD_SIGNATURE = "The recovery list's signature doesn't match this BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key";
const OTHER_KEY = "Basalt's data in the recovery list was sealed with another BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key";
const INTERRUPTED = 'Interrupted: the VPS it ran on was lost (Basalt was restored from cloud storage)';

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byName = (a: ProjectRow, b: ProjectRow): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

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

interface Ctx {
  config: Config; storage: RemoteConfig; tools: PgTools; withoutKey: boolean; log: (line: string) => void;
  adminPool: (major: number) => pg.Pool; local: LocalStore;
  /** The text with the storage secret masked: for everything that leaves restoreFromStorage. */
  redact: (text: string) => string;
}

type Outcome = { kind: 'restored' } | { kind: 'empty' } | { kind: 'skipped'; reason: string };

/**
 * Rebuilds a fresh install from cloud storage alone: Basalt's own database, then each ready project's role (with its
 * password), database and latest dump, as the signed recovery list (manifest.json) names them. With `withoutKey` the
 * list's signature isn't checked, and everything sealed with the lost key is replaced: the admin account goes (setup
 * runs again) and project passwords are new. Either way the storage secret is sealed again with the one given (R24).
 *
 * Each dump is downloaded into the backup folder and its sha256 checked before pg_restore reads any of it. Basalt's
 * own dump loads as the admin (it belongs to basalt_admin) into basalt_incoming, where it is also migrated and
 * cleaned up; only then does it replace this install's database, so a failure before that (a ready project on a
 * Postgres version that isn't turned on, say: R23) leaves the install as it was. Each project dump loads as the
 * project's own login (R20); a project that can't be restored is removed, its backups kept as a deleted project's.
 * Holds the job lock throughout, so the dashboard's backups and restores wait.
 */
export async function restoreFromStorage(o: DrOptions): Promise<DrResult> {
  const secret = o.storage.secretAccessKey;
  const redact = (s: string): string => (secret === '' ? s : s.split(secret).join('***'));
  const pools = o.adminPool ? null : new AdminPools(o.config);
  const c: Ctx = {
    config: o.config, storage: o.storage, tools: o.tools, withoutKey: o.withoutKey,
    log: (line) => o.log(redact(line)),
    adminPool: o.adminPool ?? ((major) => pools!.get(major)),
    local: o.local ?? new LocalStore(o.config.localBackupDir),
    redact,
  };
  try {
    return await withJobLock(c.config, () => recover(c));
  } catch (e) {
    throw new DrError(redact(e instanceof DrError ? e.message : `Disaster recovery stopped: ${reason(e)}`));
  } finally {
    await pools?.closeAll();
  }
}

async function recover(c: Ctx): Promise<DrResult> {
  await ensureFresh(c.config);
  const store = new ObjectStore(c.storage);
  const folder = c.storage.prefix === '' ? '' : `, folder ${c.storage.prefix}`;
  c.log(`Reading the recovery list in bucket ${c.storage.bucket} at ${c.storage.endpoint}${folder}`);
  const manifest = await readManifest(c, store);
  if (manifest.meta === null) throw new DrError("The recovery list has no backup of Basalt's own data, so there is nothing to restore from.");
  c.log(`Restoring Basalt's own data, as backed up at ${manifest.meta.at}`);
  await restoreMeta(c, store, manifest.meta);
  const result = await restoreProjects(c, store, manifest);
  summarize(c, result);
  return result;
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

/** No admin user (not even a setup in progress) and no project, of any status. Changes nothing. */
async function ensureFresh(config: Config): Promise<void> {
  const meta = poolOn(config, config.metaDatabase);
  try {
    const used = async (table: 'admin_user' | 'project'): Promise<boolean> => {
      const { rows } = await meta.query<{ present: boolean }>('select pg_catalog.to_regclass($1) is not null as present', [`public.${table}`]);
      if (!rows[0]!.present) return false;
      return ((await meta.query(`select 1 from public.${table} limit 1`)).rowCount ?? 0) > 0;
    };
    if ((await used('admin_user')) || (await used('project'))) throw new DrError(NOT_FRESH);
  } catch (e) {
    // No Basalt database at all yet: there is nothing to lose either.
    if ((e as { code?: unknown }).code === '3D000') return;
    throw e;
  } finally {
    await meta.end();
  }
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
      + 'their checksums. Project passwords will be new, and the dashboard account is removed (first-run setup runs again).');
  } else if (!verifyManifest(c.config.secretKey, raw as SignedManifest)) {
    throw new DrError(BAD_SIGNATURE);
  } else {
    c.log("The recovery list's signature matches this BASALT_SECRET_KEY");
  }
  const parsed = manifestSchema.safeParse((raw as { body?: unknown } | null)?.body);
  if (!parsed.success) throw new DrError("The recovery list isn't in a form this version of Basalt can read.");
  return parsed.data;
}

/**
 * Downloads `dump` into the backup folder, checks its sha256 (stageVerified), then hands the verified copy to `fn`;
 * the copy is removed afterwards, whatever happens.
 */
async function withVerifiedCopy<T>(
  c: Ctx, store: BackupStore, dump: Dump, fn: (copy: { store: BackupStore; key: string }, verified: PutResult) => Promise<T>,
): Promise<T> {
  const staging = `.restore-dr-${randomToken(9)}`;
  try {
    const verified = await stageVerified(c.local, { store, key: dump.key }, staging, { sha256: dump.sha256, sizeBytes: null });
    return await fn({ store: c.local, key: staging }, verified);
  } finally {
    await c.local.delete(staging).catch((e: unknown) => {
      c.log(`warning: couldn't remove the downloaded copy ${staging} from ${c.config.localBackupDir}; remove it by hand: ${reason(e)}`);
    });
  }
}

const dropIncoming = (primary: pg.Pool): Promise<unknown> => primary.query(`DROP DATABASE IF EXISTS ${quoteIdent(INCOMING)} WITH (FORCE)`);

/**
 * Loads the verified meta dump into basalt_incoming, migrates and prepares it there (prepareIncoming), and only then
 * drops this install's database and renames basalt_incoming in its place. Until that drop, a failure drops
 * basalt_incoming and leaves the install as it was.
 */
async function restoreMeta(c: Ctx, store: BackupStore, dump: Dump): Promise<void> {
  const { config } = c;
  const primary = c.adminPool(config.pgPrimaryVersion);
  try {
    await withVerifiedCopy(c, store, dump, async (copy, verified) => {
      // A leftover of an interrupted run was never live.
      await dropIncoming(primary);
      await primary.query(`CREATE DATABASE ${quoteIdent(INCOMING)}`);
      const loaded = await loadArchive(c.tools, copy, { major: config.pgPrimaryVersion, database: INCOMING }, restoreArgs(null));
      checkLoaded(dump.sha256, verified, loaded);
    });
    await prepareIncoming(c);
  } catch (e) {
    await dropIncoming(primary).catch((de: unknown) => {
      c.log(`warning: couldn't drop ${INCOMING} on Postgres ${config.pgPrimaryVersion}; drop it by hand: ${reason(de)}`);
    });
    if (e instanceof DrError) throw e;
    throw new DrError(`Basalt's own data couldn't be restored, so this install is unchanged: ${reason(e)}`);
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
      throw new DrError(`Couldn't put Basalt's restored data in place of the database ${config.metaDatabase}: ${reason(e)}. `
        + 'Run restore-from-storage again.');
    }
  }
  c.log("Basalt's own data is restored");
}

/**
 * Ruling R23: a ready project on a Postgres version this install doesn't run would be left as a row with no role or
 * database, so the whole run is refused before anything is created.
 */
async function refuseVersionsOff(config: Config, projects: ProjectRepo): Promise<void> {
  const off = (await projects.listReady()).filter((p) => !config.pgVersions.includes(p.majorVersion));
  if (off.length === 0) return;
  const majors = [...new Set(off.map((p) => p.majorVersion))].sort((a, b) => a - b);
  const names = off.map((p) => p.name).sort();
  throw new DrError(`Turn on Postgres ${majors.join(', ')} in BASALT_PG_VERSIONS (used by ${names.join(', ')}), restart, `
    + 'and run restore-from-storage again. Nothing was changed.');
}

/**
 * In basalt_incoming: migrations; a refusal if a ready project's Postgres version isn't turned on; running backups and
 * restores marked failed, and the backups that were on the old VPS forgotten (their files went with it); project rows
 * that weren't ready removed; then the key check, or without the key, everything sealed with the lost key replaced;
 * and the storage secret sealed again with the one this run was given.
 */
async function prepareIncoming(c: Ctx): Promise<void> {
  const { config } = c;
  const db = poolOn(config, INCOMING);
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    const projects = new ProjectRepo(db, config.secretKey);
    await refuseVersionsOff(config, projects);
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
      for (const p of await projects.listReady()) await projects.setPassword(p.id, generateProjectPassword());
    }
    // Ruling R24: the secret given has just read the bucket; the stored one may be stale (a key rotation since).
    await new BackupSettings(db, config.secretKey).resealSecret(c.storage.secretAccessKey);
  } finally {
    await db.end();
  }
}

/** Each ready project, by name: its role and database, then its dump when the recovery list names one. */
async function restoreProjects(c: Ctx, store: BackupStore, manifest: Manifest): Promise<DrResult> {
  const { config } = c;
  const meta = poolOn(config, config.metaDatabase);
  try {
    const repo = new ProjectRepo(meta, config.secretKey);
    const backups = new BackupRepo(meta);
    const listed = new Map(manifest.projects.map((p) => [p.name, p.backup]));
    const result: DrResult = {
      restored: [], empty: [], skipped: [], passwords: c.withoutKey ? 'new' : 'original', adminNeedsSetup: false,
    };
    for (const p of (await repo.listReady()).sort(byName)) {
      const outcome = await restoreProject(c, store, repo, p, listed.get(p.name) ?? null);
      if (outcome.kind === 'restored') result.restored.push(p.name);
      else if (outcome.kind === 'empty') result.empty.push(p.name);
      else {
        const note = await removeProject(c, repo, backups, p);
        result.skipped.push({ name: p.name, reason: c.redact(`${outcome.reason}${note}`) });
      }
    }
    result.adminNeedsSetup = (await new AdminRepo(meta, config.secretKey).setupState()) !== 'done';
    return result;
  } finally {
    await meta.end();
  }
}

/**
 * A project that couldn't be restored leaves no ready row without its database (ruling R23): what this run made for
 * it is dropped (only a role carrying its marker, and the database that role owns), its backups expire after its
 * retention as a deleted project's do (they are listed with the deleted projects', to restore as new), and its row
 * goes. Returns a note for the reason when the drop failed.
 */
async function removeProject(c: Ctx, repo: ProjectRepo, backups: BackupRepo, p: ProjectRow): Promise<string> {
  let note = '';
  try {
    await dropOwnedProject(c.adminPool(p.majorVersion), { db: p.dbName, role: p.roleName, marker: `basalt:project:${p.id}` });
  } catch (e) {
    note = ` Its role and database ${p.dbName} on Postgres ${p.majorVersion} couldn't be removed; drop them by hand: ${reason(e)}`;
  }
  await backups.orphanProject(p.id, new Date(Date.now() + p.retentionDays * DAY_MS));
  await repo.delete(p.id);
  return note;
}

/** Every major is turned on here (refuseVersionsOff ran before the swap). */
async function restoreProject(c: Ctx, store: BackupStore, repo: ProjectRepo, p: ProjectRow, backup: Dump | null): Promise<Outcome> {
  const skipped = (why: string): Outcome => ({ kind: 'skipped', reason: why });
  c.log(`Restoring ${p.name} on Postgres ${p.majorVersion}`);
  let password: string | null;
  try {
    password = await repo.getPassword(p.id);
  } catch {
    return skipped("Its stored password doesn't open with this BASALT_SECRET_KEY");
  }
  if (password === null) return skipped('It has no stored password');
  try {
    await createRoleAndDatabase(c.adminPool(p.majorVersion), {
      db: p.dbName, role: p.roleName, verifier: scramVerifier(password), connectionLimit: p.connectionLimit, marker: `basalt:project:${p.id}`,
    });
  } catch (e) {
    return skipped(`Couldn't create its role and database on Postgres ${p.majorVersion}: ${reason(e)}`);
  }
  if (backup === null) return { kind: 'empty' };
  const login = { user: p.roleName, password };
  try {
    await withVerifiedCopy(c, store, backup, async (copy, verified) => {
      // As the project's own login, never the admin with --role (ruling R20): the dump's data is the app's.
      const loaded = await loadArchive(c.tools, copy, { major: p.majorVersion, database: p.dbName, login }, restoreArgs(null));
      // If pg_restore read other bytes than were checked, removeProject drops what they loaded.
      checkLoaded(backup.sha256, verified, loaded);
    });
  } catch (e) {
    return skipped(reason(e));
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
