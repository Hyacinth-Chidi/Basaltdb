import type { Readable } from 'node:stream';
import type pg from 'pg';
import type { BackupKind } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { HbaLogger } from '../hba/manager.js';
import { databaseSize } from '../projects/pg-admin.js';
import type { ProjectRepo, ProjectRow } from '../projects/repo.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { serverLabel } from '../servers/ref.js';
import type { ServerRegistry } from '../servers/registry.js';
import { downloadFilename, MANIFEST_KEY, metaKey, projectKey } from './keys.js';
import type { LocalStore } from './local-store.js';
import { signManifest, type Manifest } from './manifest.js';
import { ObjectStore } from './object-store.js';
import { ADOPTED_DUMP_ARGS, DUMP_ARGS, ToolError, type PgTools, type ToolRun, type ToolTarget } from './pg-tools.js';
import type { JobQueue } from './queue.js';
import type { BackupRepo, BackupRow, NewBackup } from './repo.js';
import type { BackupSettings, RemoteConfig } from './settings.js';
import type { BackupStore } from './store.js';

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What the manifest offers disaster recovery. Never the safety copies taken before a restore or a delete: right after
 * a replace, they hold the state the owner rolled back from.
 */
const RECOVERY_KINDS: readonly BackupKind[] = ['scheduled', 'manual'];

/** The server is turned off in Basalt (no enabled managed server for the version). */
class ServerOff extends Error {}

/**
 * Connection failures that mean nobody is there to answer (refused, unreachable, a name Docker no longer resolves
 * because the container is stopped, a timeout, or a server starting up or shutting down), as opposed to a server
 * that answers and refuses us (a wrong password, too many connections).
 */
const DOWN_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  '57P01', '57P02', '57P03',
]);

function serverDown(e: unknown): boolean {
  if (e instanceof ServerOff) return true;
  const err = e as { code?: unknown; message?: unknown; errors?: unknown[] };
  // A host with several addresses fails with an AggregateError of one error per address.
  const codes = [err.code, ...(Array.isArray(err.errors) ? err.errors.map((x) => (x as { code?: unknown }).code) : [])];
  if (codes.some((c) => typeof c === 'string' && DOWN_CODES.has(c))) return true;
  return typeof err.message === 'string' && /connection timeout|Connection terminated unexpectedly/i.test(err.message);
}

/** A backup or restore of the project is queued or running (HTTP 409 `busy`). No row was written. */
export class BackupBusy extends AppError {
  constructor(readonly projectName: string) {
    super(409, 'busy', `A backup or restore of ${projectName} is already running. Try again when it has finished.`);
    this.name = 'BackupBusy';
  }
}

/** The backup's row is failed and its error is the message (HTTP 502 `backup_failed`). */
export class BackupFailed extends AppError {
  constructor(readonly backup: BackupRow) {
    super(502, 'backup_failed', backup.error ?? 'The backup failed.');
    this.name = 'BackupFailed';
  }
}

export interface BackupServiceOptions {
  repo: BackupRepo; projects: ProjectRepo; settings: BackupSettings; tools: PgTools; queue: JobQueue;
  meta: pg.Pool; config: Config; registry: ServerRegistry; pools: AdminPools; logger: HbaLogger;
  local: LocalStore; storeFor?: (c: RemoteConfig) => ObjectStore; clock?: () => Date;
}

/** A database to dump: a project's, or Basalt's own (meta). */
interface Source {
  row: Omit<NewBackup, 'id' | 'location' | 'storageKey'>;
  key: (id: number, at: Date) => string;
  /** A pool on the database's server; rejects when it can't be reached (ServerOff when it is turned off). */
  pool: () => Promise<pg.Pool>;
  /** The server in messages. */
  label: string;
  /** The name the database has on the server right now, and how pg_dump reads it. */
  database: string;
  target: () => ToolTarget;
  args: readonly string[];
}

interface Started { row: BackupRow; store: BackupStore; source: Source }

type Cause = { from: 'tool' | 'store'; error: unknown };

/**
 * Backs databases up with pg_dump into the current store (this VPS's folder unless cloud storage is saved), one job
 * at a time through the JobQueue; a project's queue key is its name. Every attempt is a backup row: a failure leaves a
 * failed row with a message for the owner, and no file or object behind.
 */
export class BackupService {
  private readonly storeFor: (c: RemoteConfig) => ObjectStore;
  private readonly clock: () => Date;
  private readonly logger: HbaLogger;

  constructor(private readonly o: BackupServiceOptions) {
    this.storeFor = o.storeFor ?? ((c) => new ObjectStore(c));
    this.clock = o.clock ?? (() => new Date());
    this.logger = o.logger;
  }

  /** The local folder, or the saved cloud store. */
  async currentStore(): Promise<BackupStore> {
    const s = await this.o.settings.getStorage();
    return s.mode === 'local' ? this.o.local : this.storeFor(s.remote);
  }

  /** Settings → Backups' check of cloud settings, saved or not: writes, reads back and deletes a test object. */
  async testStorage(remote: RemoteConfig): Promise<void> {
    await this.storeFor(remote).test();
  }

  /** 'local' → the folder; the current cloud location → its store; anything else (previous storage) → null. */
  async storeAt(location: string): Promise<BackupStore | null> {
    if (location === 'local') return this.o.local;
    const s = await this.o.settings.getStorage();
    if (s.mode === 'local') return null;
    const store = this.storeFor(s.remote);
    return store.location() === location ? store : null;
  }

  /**
   * Queued; resolves with the succeeded row, or rejects with BackupFailed (BackupBusy when the project is busy).
   * `inQueue`: the caller already runs inside JobQueue.run for this project (restore's pre-restore backup), so it
   * runs directly, without the busy check. `database`: the name its database has for the moment, when a restore has
   * moved it out of the way.
   */
  async backupProject(
    project: ProjectRow, kind: Exclude<BackupKind, 'meta'>, opts: { attempt?: number; inQueue?: boolean; database?: string } = {},
  ): Promise<BackupRow> {
    const source = this.projectSource(project, kind, opts.attempt ?? 1, opts.database);
    if (opts.inQueue) return this.dump(await this.begin(source));
    return this.enqueue(project.name, source).done;
  }

  /** "Back up now": returns the running row at once; the backup goes on in the queue. */
  async startManual(name: string, ctx: { ip: string }): Promise<BackupRow> {
    const project = await this.o.projects.getReady(name);
    if (!project) throw new AppError(404, 'not_found', 'No such project.');
    const { started, done } = this.enqueue(project.name, this.projectSource(project, 'manual', 1));
    done.catch((e: unknown) => this.logger.warn(`Manual backup of ${name} failed: ${reason(e)}`));
    const { row } = await started;
    await audit(this.o.meta, { action: 'backup.manual', target: name, ip: ctx.ip, detail: { backupId: row.id } });
    return row;
  }

  /** Basalt's own database, through the same queue (with no project key). */
  async backupMeta(): Promise<BackupRow> {
    return this.enqueue(null, this.metaSource()).done;
  }

  /**
   * Signs and writes manifest.json to the current store: each of Basalt's own ready projects' (an adopted one's server
   * isn't Basalt's to rebuild) latest succeeded nightly or manual
   * backup in that location (RECOVERY_KINDS), and the latest succeeded meta backup there. A failure throws; the
   * backups it lists are unaffected.
   */
  async writeManifest(): Promise<void> {
    const store = await this.currentStore();
    const location = store.location();
    const entry = (b: BackupRow) => ({ key: b.storageKey, sha256: b.sha256!, at: b.startedAt.toISOString() });
    const projects: Manifest['projects'] = [];
    for (const p of await this.o.projects.listReady()) {
      if (p.source === 'adopted') continue;
      const b = await this.o.repo.latestSucceededIn(p.id, location, RECOVERY_KINDS);
      if (b) projects.push({ name: p.name, majorVersion: p.majorVersion, dbName: p.dbName, roleName: p.roleName, backup: entry(b) });
    }
    projects.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const metaRow = await this.o.repo.latestSucceededIn(null, location, ['meta']);
    const body: Manifest = {
      version: 1, writtenAt: this.clock().toISOString(), primaryMajor: this.o.config.pgPrimaryVersion,
      meta: metaRow ? entry(metaRow) : null, projects,
    };
    await store.putJson(MANIFEST_KEY, signManifest(this.o.config.secretKey, body));
  }

  /** A succeeded backup in a reachable store, as a stream to send; audited. Anything else is 409 `not_restorable`. */
  async openDownload(id: number, ctx: { ip: string }): Promise<{ stream: Readable; filename: string; sizeBytes: number | null }> {
    const row = await this.o.repo.get(id);
    if (!row) throw new AppError(404, 'not_found', 'No such backup.');
    const refuse = (message: string) => new AppError(409, 'not_restorable', message);
    if (row.status === 'running') throw refuse('This backup is still running.');
    if (row.status === 'failed') throw refuse("This backup failed, so there's no file to download.");
    const store = await this.storeAt(row.location);
    if (!store) throw refuse("This backup is in previous storage, which Basaltdb can't reach any more.");
    let stream: Readable;
    try {
      stream = await store.get(row.storageKey);
    } catch (e) {
      throw new AppError(502, 'storage_error', `Couldn't read the backup: ${reason(e)}`);
    }
    try {
      await audit(this.o.meta, { action: 'backup.downloaded', target: row.projectName ?? 'basalt', ip: ctx.ip, detail: { backupId: row.id } });
    } catch (e) {
      stream.destroy();
      throw e;
    }
    return { stream, filename: downloadFilename(row.projectName, row.kind, row.startedAt), sizeBytes: row.sizeBytes };
  }

  /** At startup, before any job runs: running rows → failed "Interrupted by a restart". */
  async recoverInterrupted(): Promise<void> {
    const running = await this.o.repo.listRunning();
    if (running.length === 0) return;
    await this.o.repo.markRunningFailed('Interrupted by a restart');
    this.logger.warn(`${running.length} backup(s) were interrupted by a restart and are now marked failed`);
    // A dump cut short leaves a .partial in the folder: remove it now, not when retention reaches the row. An
    // interrupted upload completes no object, and the cloud may be slow to answer at startup; retention deletes
    // whatever such a row has once it expires.
    for (const row of running) {
      if (row.location !== 'local') continue;
      await this.o.local.delete(row.storageKey).catch((e: unknown) => {
        this.logger.warn(`Couldn't remove what's left of interrupted backup ${row.id}: ${reason(e)}`);
      });
    }
  }

  private projectSource(project: ProjectRow, kind: Exclude<BackupKind, 'meta'>, attempt: number, database = project.dbName): Source {
    const major = project.majorVersion;
    const label = serverLabel(project);
    return {
      label, database,
      target: () => this.o.pools.toolTarget(project.server, major, database),
      args: project.source === 'adopted' ? ADOPTED_DUMP_ARGS : DUMP_ARGS,
      row: {
        projectId: project.id, projectName: project.name, dbName: project.dbName, roleName: project.roleName,
        majorVersion: major, kind, attempt,
      },
      key: (id, at) => projectKey(project.name, kind, id, at),
      pool: async () => {
        if (!(await this.o.registry.inUse(project.server))) throw new ServerOff(`${label} is turned off`);
        const pool = this.o.pools.get(project.server);
        await pool.query('select 1');
        await this.o.pools.verify(project.server);
        return pool;
      },
    };
  }

  private metaSource(): Source {
    const { config, meta } = this.o;
    return {
      label: `Postgres ${config.pgPrimaryVersion}`, database: config.metaDatabase, args: DUMP_ARGS,
      target: () => ({ major: config.pgPrimaryVersion, database: config.metaDatabase }),
      row: {
        projectId: null, projectName: null, dbName: config.metaDatabase, roleName: null,
        majorVersion: config.pgPrimaryVersion, kind: 'meta', attempt: 1,
      },
      key: (id, at) => metaKey(id, at),
      pool: async () => {
        await meta.query('select 1');
        return meta;
      },
    };
  }

  /**
   * Refuses a busy project, then writes the running row and queues the dump. The busy check and queue.run (which
   * marks the project busy) happen in one synchronous stretch, since begin() yields at its first await before doing
   * anything, so two requests can't both pass the check. The server and disk checks run in the queue, just before
   * pg_dump, so they see the disk as earlier jobs left it.
   */
  private enqueue(key: string | null, source: Source): { started: Promise<Started>; done: Promise<BackupRow> } {
    if (key !== null && this.o.queue.busy(key)) throw new BackupBusy(key);
    const started = this.begin(source);
    started.catch(() => {}); // reported through `done` as well
    let ran = false;
    const done = this.o.queue.run(key, async () => {
      ran = true;
      return this.dump(await started);
    }).catch(async (e: unknown) => {
      if (ran) throw e;
      // The queue failed before the job could start (no session for the job lock): the row mustn't stay running.
      const { row } = await started;
      throw new BackupFailed(await this.o.repo.fail(row.id, `Couldn't start the backup: ${reason(e)}`));
    });
    return { started, done };
  }

  private async begin(source: Source): Promise<Started> {
    const store = await this.currentStore();
    const id = await this.o.repo.nextId();
    const row = await this.o.repo.insertRunning({
      ...source.row, id, location: store.location(), storageKey: source.key(id, this.clock()),
    });
    return { row, store, source };
  }

  private async fail(row: BackupRow, message: string): Promise<never> {
    throw new BackupFailed(await this.o.repo.fail(row.id, message));
  }

  /** Checks the server and (for the folder) the disk, then pipes pg_dump into the store. */
  private async dump({ row, store, source }: Started): Promise<BackupRow> {
    let pool: pg.Pool;
    try {
      pool = await source.pool();
    } catch (e) {
      this.logger.warn(`Backup ${row.id}: couldn't reach ${source.label}: ${reason(e)}`);
      return this.fail(row, e instanceof AppError ? e.message : serverDown(e)
        ? `${source.label} isn't running`
        : `Couldn't connect to ${source.label}: ${reason(e)}`);
    }
    // Measured for every backup: a restore of it needs room for the whole database (final review I1). The folder's
    // disk check needs it, so there a failure fails the backup; for the bucket the row just records no size.
    let size: number | null = null;
    try {
      size = await databaseSize(pool, source.database);
    } catch (e) {
      if (store === this.o.local) return this.fail(row, `Couldn't measure ${row.dbName}: ${reason(e)}`);
      this.logger.warn(`Backup ${row.id}: couldn't measure ${row.dbName}: ${reason(e)}`);
    }
    if (store === this.o.local) {
      try {
        await this.o.local.ensureRoom(size!);
      } catch (e) {
        return this.fail(row, reason(e));
      }
    }

    let run: ToolRun;
    try {
      run = this.o.tools.run('pg_dump', source.target(), [...source.args]);
    } catch (e) {
      return this.fail(row, `pg_dump couldn't start: ${reason(e)}`);
    }
    run.stdin.end();
    // The first failure names the cause and stops the other side: a dump that fails must not complete the upload,
    // and an upload that fails must not leave pg_dump blocked on a full pipe.
    const abort = new AbortController();
    let cause = null as Cause | null; // set in the callbacks below
    const stop = (from: Cause['from'], error: unknown): void => {
      if (cause) return;
      cause = { from, error };
      run.kill();
      run.stdout.destroy();
      abort.abort();
    };
    const [dumped, stored] = await Promise.allSettled([
      run.done.catch((e: unknown) => {
        stop('tool', e);
        throw e;
      }),
      store.put(row.storageKey, run.stdout, { signal: abort.signal }).catch((e: unknown) => {
        stop('store', e);
        throw e;
      }),
    ]);
    if (dumped.status === 'fulfilled' && stored.status === 'fulfilled') return this.o.repo.finish(row.id, { ...stored.value, dbSizeBytes: size });

    const failed = await this.o.repo.fail(row.id, this.describe(cause!, store));
    // What the store may hold under the key is a partial or broken archive.
    await store.delete(row.storageKey).catch((e: unknown) => {
      this.logger.warn(`Couldn't remove ${row.storageKey} after failed backup ${row.id}: ${reason(e)}`);
    });
    throw new BackupFailed(failed);
  }

  private describe(cause: Cause, store: BackupStore): string {
    if (cause.from === 'tool') return cause.error instanceof ToolError ? cause.error.message : `pg_dump failed: ${reason(cause.error)}`;
    const where = store.location() === 'local' ? "Couldn't save on this VPS" : "Couldn't upload";
    return `${where}: ${reason(cause.error)}`;
  }
}
