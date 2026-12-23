import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BackupKind, BackupStatus, VpsStats } from '@basalt/shared';
import { LocalStore } from '../src/backups/local-store.js';
import type { PgTools, ToolRun } from '../src/backups/pg-tools.js';
import { JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo, NightlyRunRepo, RestoreJobRepo, type BackupRow } from '../src/backups/repo.js';
import { applyRetention } from '../src/backups/retention.js';
import { nextRun } from '../src/backups/schedule.js';
import { BackupScheduler } from '../src/backups/scheduler.js';
import { BackupFailed, BackupService } from '../src/backups/service.js';
import { BackupSettings } from '../src/backups/settings.js';
import { StorageError, type BackupStore } from '../src/backups/store.js';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager, type HbaLogger } from '../src/hba/manager.js';
import { ProjectRepo, type ProjectRow } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { ProjectStats } from '../src/projects/stats.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const GiB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ctx = { ip: '203.0.113.9' };
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const OLD_CLOUD = 's3|https://old.example.com|backups|';

/** A local wall-clock time on the fake calendar, which is far from the real date so nothing real lines up by chance. */
const at = (day: number, h: number, m = 0): Date => new Date(2030, 0, 15 + day, h, m);
const SLOT = at(0, 3);

let pg18: TestPg;
let meta: pg.Pool;
let config: Config;
let pools: AdminPools;
let registry: ServerRegistry;
let repo: BackupRepo;
let runs: NightlyRunRepo;
let restores: RestoreJobRepo;
let projectRepo: ProjectRepo;
let settings: BackupSettings;
let queue: JobQueue;
let root: string;
let local: LocalStore;
let shop: ProjectRow;
let blog: ProjectRow;
let quiet: ProjectRow; // nightly backups off

// The fake clock and timers.
let now: Date;
const clock = (): Date => now;
interface Armed { fn: () => unknown; ms: number; at: Date; cancelled: boolean }
let timers: Armed[];
function setTimer(fn: () => void, ms: number): { cancel(): void } {
  const t: Armed = { fn, ms, at: new Date(now.getTime() + ms), cancelled: false };
  timers.push(t);
  return { cancel: () => { t.cancelled = true; } };
}
const armed = (): Armed[] => timers.filter((t) => !t.cancelled);
/** Moves the clock to the timer's time and runs it, waiting for whatever it started. */
async function fire(t: Armed): Promise<void> {
  t.cancelled = true;
  now = t.at;
  await t.fn();
}

/** A logger that keeps what it is given. */
function capturingLogger(): { logger: HbaLogger; lines: string[] } {
  const lines: string[] = [];
  return { lines, logger: { info: (m) => lines.push(`info: ${m}`), warn: (m) => lines.push(`warn: ${m}`), error: (m) => lines.push(`error: ${m}`) } };
}

/** pg_dump stand-in: every dump is a few bytes of archive. */
const fakeTools: PgTools = {
  run: (): ToolRun => {
    const stdout = new PassThrough();
    stdout.end(Buffer.from('PGDMP stand-in archive'));
    return { stdin: new PassThrough(), stdout, done: Promise.resolve(), kill: () => {} };
  },
};

function realBackups(): BackupService {
  return new BackupService({
    repo, projects: projectRepo, settings, tools: fakeTools, queue, meta, config, registry, pools, logger: silent, local,
  });
}

interface Recorder {
  backups: BackupService;
  /** What was asked of the backup service, in order: `<project>:<kind>:<attempt>`, `meta`, `manifest`. */
  calls: string[];
  /** For each call, whether `watch` (a row retention should delete) still existed at that moment. */
  watchedAt: boolean[];
}

/** A BackupService stand-in that records the order of the nightly steps. */
function recordingBackups(o: {
  fail?: (name: string, attempt: number) => Error | null; metaFails?: boolean; manifestFails?: boolean; watch?: number;
  /** Each project backup waits for it, once recorded. */
  hold?: Promise<void>;
} = {}): Recorder {
  const calls: string[] = [];
  const watchedAt: boolean[] = [];
  const step = async (name: string) => {
    calls.push(name);
    if (o.watch !== undefined) watchedAt.push((await repo.get(o.watch)) !== null);
  };
  const svc = {
    async backupProject(p: ProjectRow, kind: BackupKind, opts: { attempt?: number } = {}): Promise<BackupRow> {
      const attempt = opts.attempt ?? 1;
      await step(`${p.name}:${kind}:${attempt}`);
      await o.hold;
      const e = o.fail?.(p.name, attempt);
      if (e) throw e;
      return {} as BackupRow;
    },
    async backupMeta(): Promise<BackupRow> {
      await step('meta');
      if (o.metaFails) throw new Error('the metadata dump broke');
      return {} as BackupRow;
    },
    async writeManifest(): Promise<void> {
      await step('manifest');
      if (o.manifestFails) throw new StorageError('network', 'the bucket is unreachable');
    },
    async storeAt(location: string): Promise<BackupStore | null> {
      return location === 'local' ? local : null;
    },
  };
  return { backups: svc as unknown as BackupService, calls, watchedAt };
}

function scheduler(backups: BackupService, logger: HbaLogger = silent): BackupScheduler {
  return new BackupScheduler({ backups, repo, runs, projects: projectRepo, settings, restores, clock, setTimer, logger });
}

const failed = (message: string): BackupFailed => new BackupFailed({ error: message } as BackupRow);

/** A backup row `daysAgo` days before the fake clock, optionally with a file at its key in the folder. */
async function seed(o: {
  project: ProjectRow | null; status: BackupStatus; daysAgo: number; kind?: BackupKind; location?: string; file?: boolean;
}): Promise<BackupRow> {
  const id = await repo.nextId();
  const storageKey = o.project ? `projects/${o.project.name}/seed-${id}.dump` : `basalt/seed-${id}.dump`;
  await repo.insertRunning({
    id, projectId: o.project?.id ?? null, projectName: o.project?.name ?? null, dbName: o.project?.dbName ?? 'basalt',
    roleName: o.project?.roleName ?? null, majorVersion: 18, kind: o.kind ?? (o.project ? 'scheduled' : 'meta'),
    location: o.location ?? 'local', storageKey,
  });
  if (o.status === 'succeeded') await repo.finish(id, { sizeBytes: 14, sha256: 'a'.repeat(64) });
  if (o.status === 'failed') await repo.fail(id, 'seeded failure');
  await meta.query('update backup set started_at = $2 where id = $1', [id, new Date(now.getTime() - o.daysAgo * DAY)]);
  if (o.file) {
    await mkdir(path.dirname(path.join(root, storageKey)), { recursive: true });
    await writeFile(path.join(root, storageKey), 'PGDMP left behind');
  }
  return (await repo.get(id))!;
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

async function nightlyRuns(): Promise<Array<{ slot: Date; projects_total: number; projects_ok: number; meta_ok: boolean | null; manifest_ok: boolean | null }>> {
  return (await meta.query('select slot, projects_total, projects_ok, meta_ok, manifest_ok from nightly_run order by slot')).rows;
}

async function settle(id: number): Promise<BackupRow> {
  for (let i = 0; i < 300; i++) {
    const row = (await repo.get(id))!;
    if (row.status !== 'running') return row;
    await sleep(100);
  }
  throw new Error(`backup ${id} still running`);
}

beforeAll(async () => {
  pg18 = await startPg(18);
  await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  root = await mkdtemp(path.join(tmpdir(), 'basalt-scheduler-'));
  config = testConfig(pg18, { localBackupDir: root });
  pools = new AdminPools(config);
  registry = new ServerRegistry(meta, config);
  await registry.syncManaged();
  repo = new BackupRepo(meta);
  runs = new NightlyRunRepo(meta);
  restores = new RestoreJobRepo(meta);
  projectRepo = new ProjectRepo(meta, config.secretKey);
  settings = new BackupSettings(meta, config.secretKey);
  queue = new JobQueue({ connectPrimary: primaryClient(config), logger: silent });
  local = new LocalStore(root, { statfs: async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB }) });

  const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => projectRepo.internetProjects(m), logger: silent });
  const projects = new ProjectService({ repo: projectRepo, settings: new SettingsRepo(meta), pools, hba, meta, config, registry });
  for (const [name, backupsEnabled] of [['shop', true], ['blog', true], ['quiet', false]] as const) {
    await projects.create({ name, majorVersion: 18, internetAccess: false, backupsEnabled }, ctx);
  }
  projects.close();
  [shop, blog, quiet] = await Promise.all(['shop', 'blog', 'quiet'].map(async (n) => (await projectRepo.getReady(n))!));
}, 180_000);

afterAll(async () => {
  await pools?.closeAll();
  await meta?.end();
  await pg18?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  now = SLOT;
  timers = [];
  await meta.query('delete from backup');
  await meta.query('delete from restore_job');
  await meta.query('delete from nightly_run');
  await meta.query("delete from setting where key in ('backup_storage', 'backup_schedule')");
  // All three projects are a month old on the fake calendar.
  await meta.query('update project set created_at = $1', [at(-30, 12)]);
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
});

describe('BackupScheduler.runNightly', () => {
  it('runs projects, then meta, then manifest, then retention, in that order', async () => {
    const expired = await seed({ project: shop, status: 'failed', daysAgo: 30, file: true });
    const r = recordingBackups({ watch: expired.id });
    const summary = await scheduler(r.backups).runNightly(SLOT);

    // Every ready project with nightly backups on, one at a time (quiet's are off).
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    // Retention came last: the expired row was there for every step, and is gone with its file afterwards.
    expect(r.watchedAt).toEqual([true, true, true, true]);
    expect(await repo.get(expired.id)).toBeNull();
    expect(await exists(path.join(root, expired.storageKey))).toBe(false);

    expect(await nightlyRuns()).toEqual([{ slot: SLOT, projects_total: 2, projects_ok: 2, meta_ok: true, manifest_ok: true }]);
    expect(summary).toMatchObject({
      slot: SLOT.toISOString(), projectsTotal: 2, projectsOk: 2, metaOk: true, manifestOk: true,
      nightlyEnabled: true, storage: 'vps', nextRunAt: at(1, 3).toISOString(),
    });
    expect(summary.manifestAt).not.toBeNull();
    expect(armed()).toEqual([]); // nothing failed, so no retry
  });

  it('a project that fails at 03:00 is retried once at 03:30', async () => {
    const r = recordingBackups({
      fail: (name, attempt) => {
        if (name === 'shop' && attempt === 1) return failed("Postgres 18 isn't running");
        if (name === 'blog') return failed('Couldn\'t upload: the bucket is unreachable');
        return null;
      },
    });
    const { logger, lines } = capturingLogger();
    const s = scheduler(r.backups, logger);
    const summary = await s.runNightly(SLOT);
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(summary).toMatchObject({ projectsTotal: 2, projectsOk: 0, metaOk: true, manifestOk: true });
    expect(lines.some((l) => l.startsWith('warn:') && l.includes('shop') && l.includes("Postgres 18 isn't running"))).toBe(true);

    // One retry timer, for 03:30.
    expect(armed()).toHaveLength(1);
    const retry = armed()[0]!;
    expect(retry.at).toEqual(at(0, 3, 30));
    await fire(retry);

    // Each failed project once more (attempt 2), then the manifest again so it lists what the retry saved.
    expect(r.calls.slice(4)).toEqual(['blog:scheduled:2', 'shop:scheduled:2', 'manifest']);
    expect(await nightlyRuns()).toEqual([{ slot: SLOT, projects_total: 2, projects_ok: 1, meta_ok: true, manifest_ok: true }]);
    expect((await s.summary()).projectsOk).toBe(1);
    // Only once: blog failed again, and nothing else is armed.
    expect(armed()).toEqual([]);
  });

  it('a project whose backup rejects with any error is counted failed and retried, and the night carries on', async () => {
    const expired = await seed({ project: blog, status: 'failed', daysAgo: 30 });
    const r = recordingBackups({
      watch: expired.id,
      fail: (name, attempt) => (name === 'blog' && attempt === 1 ? new Error('could not read the storage setting') : null),
    });
    const { logger, lines } = capturingLogger();
    const summary = await scheduler(r.backups, logger).runNightly(SLOT);

    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(await repo.get(expired.id)).toBeNull(); // retention still ran
    expect(summary).toMatchObject({ projectsTotal: 2, projectsOk: 1, metaOk: true, manifestOk: true });
    expect(lines.some((l) => l.startsWith('warn:') && l.includes('blog') && l.includes('could not read the storage setting'))).toBe(true);

    expect(armed()).toHaveLength(1);
    await fire(armed()[0]!);
    expect(r.calls.slice(4)).toEqual(['blog:scheduled:2', 'manifest']);
    expect((await nightlyRuns())[0]).toMatchObject({ projects_total: 2, projects_ok: 2 });
  });

  it('a failing metadata dump or manifest never stops retention or the summary', async () => {
    const expired = await seed({ project: null, status: 'failed', daysAgo: 30 });
    const r = recordingBackups({ metaFails: true, manifestFails: true, watch: expired.id });
    const { logger, lines } = capturingLogger();
    const summary = await scheduler(r.backups, logger).runNightly(SLOT);

    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(await repo.get(expired.id)).toBeNull();
    expect(summary).toMatchObject({ projectsTotal: 2, projectsOk: 2, metaOk: false, manifestOk: false, manifestAt: null });
    expect(await nightlyRuns()).toEqual([{ slot: SLOT, projects_total: 2, projects_ok: 2, meta_ok: false, manifest_ok: false }]);
    expect(lines.filter((l) => l.startsWith('warn:')).join('\n')).toMatch(/the metadata dump broke[\s\S]*the bucket is unreachable/);
  });

  it('a retry is skipped for a project deleted, or switched off, since', async () => {
    const r = recordingBackups({ fail: (_name, attempt) => (attempt === 1 ? failed('boom') : null) });
    const s = scheduler(r.backups);
    await s.runNightly(SLOT);
    await projectRepo.update(blog.id, { backupsEnabled: false });
    try {
      await fire(armed()[0]!);
    } finally {
      await projectRepo.update(blog.id, { backupsEnabled: true });
    }
    expect(r.calls.slice(4)).toEqual(['shop:scheduled:2', 'manifest']);
    expect((await nightlyRuns())[0]).toMatchObject({ projects_total: 2, projects_ok: 1 });
  });

  it('with nightly backups off, the slot runs retention only', async () => {
    await settings.setSchedule({ enabled: false, time: '03:00', defaultRetentionDays: 14 });
    const expired = await seed({ project: shop, status: 'failed', daysAgo: 30, file: true });
    const r = recordingBackups();
    const s = scheduler(r.backups);
    const summary = await s.runNightly(SLOT);

    expect(r.calls).toEqual([]);
    expect(await repo.get(expired.id)).toBeNull();
    expect(await exists(path.join(root, expired.storageKey))).toBe(false);
    expect(await nightlyRuns()).toEqual([{ slot: SLOT, projects_total: 0, projects_ok: 0, meta_ok: null, manifest_ok: null }]);
    expect(summary).toMatchObject({ projectsTotal: 0, nightlyEnabled: false, nextRunAt: null, firstBackupTonight: [] });
    expect(armed()).toEqual([]);

    // The timer stays armed while off, so retention keeps running every night.
    now = at(0, 12);
    await s.start();
    expect(armed().map((t) => t.at)).toEqual([at(1, 3)]);
    s.stop();
  });

  it('is a no-op for a slot that already ran', async () => {
    const r = recordingBackups();
    const s = scheduler(r.backups);
    await s.runNightly(SLOT);
    await s.runNightly(SLOT);
    await scheduler(r.backups).runNightly(SLOT);
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(await nightlyRuns()).toHaveLength(1);
  });
});

describe('BackupScheduler.start', () => {
  it('a slot runs only once even if start() is called twice', async () => {
    const r = recordingBackups();
    const s = scheduler(r.backups);
    await Promise.all([s.start(), s.start()]);
    await s.start();
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(await nightlyRuns()).toHaveLength(1);
    // One timer armed, for tomorrow.
    expect(armed().map((t) => t.at)).toEqual([at(1, 3)]);
    s.stop();
    expect(armed()).toEqual([]);
  });

  it('start() catches up a missed slot once', async () => {
    // Last night ran; Basalt was down at 03:00 today and starts at 10:00.
    const yesterday = await runs.start(at(-1, 3));
    await runs.finish(yesterday!, { projectsTotal: 2, projectsOk: 2, metaOk: true, manifestOk: true });
    now = at(0, 10);
    const r = recordingBackups();
    const s = scheduler(r.backups);
    await s.start();
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect((await nightlyRuns()).map((x) => x.slot)).toEqual([at(-1, 3), SLOT]);
    expect(armed().map((t) => t.at)).toEqual([at(1, 3)]);

    // A restart later that day doesn't run it again.
    now = at(0, 15);
    await s.start();
    expect(r.calls).toHaveLength(4);

    // The armed timer runs tomorrow's slot and arms the one after.
    await fire(armed()[0]!);
    expect(r.calls.slice(4)).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect((await nightlyRuns()).map((x) => x.slot)).toEqual([at(-1, 3), SLOT, at(1, 3)]);
    expect(armed().map((t) => t.at)).toEqual([at(2, 3)]);
    s.stop();
  });

  it('a timer that fires before its slot (the clock was set back) arms again instead of running', async () => {
    now = at(0, 12);
    const r = recordingBackups();
    const s = scheduler(r.backups);
    await runs.start(SLOT); // today's already ran
    await s.start();
    const t = armed()[0]!;
    expect(t.at).toEqual(at(1, 3));
    t.cancelled = true;
    now = at(1, 2); // an hour early
    await t.fn();
    expect(r.calls).toEqual([]);
    expect(armed().map((x) => x.at)).toEqual([at(1, 3)]);
    s.stop();
  });

  it('rearm() after a schedule change arms the new time; stop() cancels every timer', async () => {
    now = at(0, 1);
    const r = recordingBackups({ fail: () => failed('boom') });
    const s = scheduler(r.backups);
    await runs.start(at(-1, 3));
    await s.start();
    expect(armed().map((t) => t.at)).toEqual([SLOT]);
    expect(await s.nextRunAt()).toEqual(SLOT);

    await settings.setSchedule({ enabled: true, time: '04:30', defaultRetentionDays: 14 });
    await s.rearm();
    expect(armed().map((t) => t.at)).toEqual([at(0, 4, 30)]);
    expect(await s.nextRunAt()).toEqual(at(0, 4, 30));

    // A run that leaves a retry behind: stop() cancels both the next run and the retry.
    await fire(armed()[0]!);
    expect(armed().map((t) => t.at).sort((a, b) => a.getTime() - b.getTime())).toEqual([at(0, 5), at(1, 4, 30)]);
    s.stop();
    expect(armed()).toEqual([]);
    await s.rearm(); // stopped: arms nothing
    expect(armed()).toEqual([]);
  });

  it('stop() disarms at once and resolves when the run under way has wound down', async () => {
    let release!: () => void;
    const r = recordingBackups({ hold: new Promise<void>((resolve) => { release = resolve; }) });
    const s = scheduler(r.backups);
    const starting = s.start(); // catches up today's slot, and waits in its first backup
    for (let i = 0; r.calls.length === 0 && i < 100; i++) await sleep(20);
    expect(r.calls).toEqual(['blog:scheduled:1']);

    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    expect(armed()).toEqual([]);
    await sleep(50);
    expect(stopped).toBe(false);
    release();
    await stopping;
    // The night was finished and recorded before stop() resolved, and it armed nothing more.
    expect(r.calls).toEqual(['blog:scheduled:1', 'shop:scheduled:1', 'meta', 'manifest']);
    expect(await nightlyRuns()).toEqual([{ slot: SLOT, projects_total: 2, projects_ok: 2, meta_ok: true, manifest_ok: true }]);
    await starting;
    expect(armed()).toEqual([]);
  });

  it('start() runs with the default local storage', async () => {
    // Nothing saved: backups go to this VPS's folder.
    now = new Date();
    const s = scheduler(realBackups());
    await s.start();
    const rows = (await meta.query<{ project_name: string | null; kind: string; status: string; location: string; storage_key: string }>(
      'select project_name, kind, status, location, storage_key from backup order by id',
    )).rows;
    expect(rows.map((x) => [x.project_name, x.kind, x.status, x.location])).toEqual([
      ['blog', 'scheduled', 'succeeded', 'local'],
      ['shop', 'scheduled', 'succeeded', 'local'],
      [null, 'meta', 'succeeded', 'local'],
    ]);
    for (const x of rows) expect(await exists(path.join(root, x.storage_key))).toBe(true);
    expect(await exists(path.join(root, 'manifest.json'))).toBe(true);
    expect(await s.summary()).toMatchObject({ projectsTotal: 2, projectsOk: 2, metaOk: true, manifestOk: true, storage: 'vps' });
    expect(armed()).toHaveLength(1);
    s.stop();
  });

  it('a project with backups off is skipped at 03:00 but Back up now still works', async () => {
    now = new Date();
    const backups = realBackups();
    await scheduler(backups).runNightly(new Date(now.getTime() - HOUR));
    const nightly = (await meta.query<{ project_name: string | null }>("select project_name from backup where kind = 'scheduled' order by project_name")).rows;
    expect(nightly.map((x) => x.project_name)).toEqual(['blog', 'shop']);

    const manual = await backups.startManual('quiet', ctx);
    expect(await settle(manual.id)).toMatchObject({ status: 'succeeded', kind: 'manual', projectName: 'quiet', location: 'local' });
  });
});

describe('BackupScheduler.summary', () => {
  it('reports the last run, the next run and the projects whose first nightly backup is tonight', async () => {
    const r = recordingBackups();
    const s = scheduler(r.backups);
    await s.runNightly(SLOT);
    // Made after 03:00: blog (backups on) is first backed up tonight; quiet's backups are off.
    now = at(0, 12);
    await meta.query('update project set created_at = $1 where id = any($2::int[])', [at(0, 11), [blog.id, quiet.id]]);
    const summary = await s.summary();
    expect(summary).toMatchObject({
      slot: SLOT.toISOString(), projectsTotal: 2, projectsOk: 2, metaOk: true, manifestOk: true,
      nextRunAt: at(1, 3).toISOString(), firstBackupTonight: ['blog'], storage: 'vps', nightlyEnabled: true,
    });
    expect(new Date(summary.manifestAt!).getTime()).toBeGreaterThan(0);
  });

  it('before any run, it says so', async () => {
    now = at(0, 12);
    const summary = await scheduler(recordingBackups().backups).summary();
    expect(summary).toEqual({
      slot: null, projectsTotal: 0, projectsOk: 0, metaOk: null, manifestOk: null, manifestAt: null,
      nextRunAt: at(1, 3).toISOString(), firstBackupTonight: [], storage: 'vps', nightlyEnabled: true,
    });
  });
});

describe('applyRetention', () => {
  const deps = (o: { storeAt?: (l: string) => Promise<BackupStore | null>; logger?: HbaLogger } = {}) => ({
    repo, projects: projectRepo, settings, restores, clock, logger: o.logger ?? silent,
    storeAt: o.storeAt ?? (async (l: string) => (l === 'local' ? local : null)),
  });

  it("a failed row's leftover object is deleted with the row", async () => {
    // A crash between the upload and finish() leaves a failed row whose file exists.
    const leftover = await seed({ project: shop, status: 'failed', daysAgo: 20, file: true });
    const young = await seed({ project: shop, status: 'failed', daysAgo: 2, file: true });
    expect(await applyRetention(deps())).toEqual({ deleted: 1, kept: 1 });
    expect(await repo.get(leftover.id)).toBeNull();
    expect(await exists(path.join(root, leftover.storageKey))).toBe(false);
    expect(await repo.get(young.id)).not.toBeNull();
    expect(await exists(path.join(root, young.storageKey))).toBe(true);
  });

  it('a storage error keeps the row for the next night; an object already gone counts as deleted', async () => {
    const stuck = await seed({ project: shop, status: 'failed', daysAgo: 40, file: true });
    const gone = await seed({ project: shop, status: 'failed', daysAgo: 40 });
    const fine = await seed({ project: shop, status: 'failed', daysAgo: 40, file: true });
    const flaky = {
      location: () => 'local',
      delete: async (key: string) => {
        if (key === stuck.storageKey) throw new StorageError('network', 'connection reset');
        if (key === gone.storageKey) throw new StorageError('not_found', `${key} was not found`);
        return local.delete(key);
      },
    } as unknown as BackupStore;
    const { logger, lines } = capturingLogger();
    expect(await applyRetention(deps({ storeAt: async (l) => (l === 'local' ? flaky : null), logger }))).toEqual({ deleted: 2, kept: 1 });
    expect(await repo.get(stuck.id)).not.toBeNull();
    expect(await exists(path.join(root, stuck.storageKey))).toBe(true);
    expect(lines.some((l) => l.startsWith('warn:') && l.includes(String(stuck.id)) && l.includes('connection reset'))).toBe(true);
    expect(await repo.get(gone.id)).toBeNull();
    expect(await repo.get(fine.id)).toBeNull();
    expect(await exists(path.join(root, fine.storageKey))).toBe(false);
  });

  it('keeps rows in previous storage, rows a running restore uses, and the newest 3', async () => {
    const previous = await seed({ project: shop, status: 'succeeded', daysAgo: 90, location: OLD_CLOUD });
    const restoring = await seed({ project: shop, status: 'succeeded', daysAgo: 60, file: true });
    const preRestore = await seed({ project: shop, status: 'succeeded', daysAgo: 50, kind: 'pre-restore', file: true });
    const newest = [
      await seed({ project: shop, status: 'succeeded', daysAgo: 30 }),
      await seed({ project: shop, status: 'succeeded', daysAgo: 31 }),
      await seed({ project: shop, status: 'succeeded', daysAgo: 32 }),
    ];
    const expired = await seed({ project: shop, status: 'succeeded', daysAgo: 33, file: true });
    const job = await restores.insert({ backupId: restoring.id, mode: 'replace', sourceProjectId: shop.id, targetProjectId: shop.id, targetName: 'shop' });
    await restores.setStep(job.id, 'pre-backup', { preBackupId: preRestore.id });
    // A finished restore protects nothing.
    const done = await restores.insert({ backupId: expired.id, mode: 'new', sourceProjectId: shop.id, targetProjectId: null, targetName: 'x' });
    await restores.finish(done.id);

    expect(await applyRetention(deps())).toEqual({ deleted: 1, kept: 6 });
    const left = (await meta.query<{ id: number }>('select id from backup order by id')).rows.map((x) => x.id);
    expect(left).toEqual([previous.id, restoring.id, preRestore.id, ...newest.map((n) => n.id)]);
    expect(await exists(path.join(root, expired.storageKey))).toBe(false);
  });

  it('expires orphaned rows at expires_at and meta rows by the default retention', async () => {
    await settings.setSchedule({ enabled: true, time: '03:00', defaultRetentionDays: 7 });
    const orphanDue = await seed({ project: shop, status: 'succeeded', daysAgo: 40, file: true });
    const orphanLater = await seed({ project: shop, status: 'succeeded', daysAgo: 40 });
    await meta.query('update backup set project_id = null, expires_at = $2 where id = $1', [orphanDue.id, new Date(now.getTime() - MINUTE)]);
    await meta.query('update backup set project_id = null, expires_at = $2 where id = $1', [orphanLater.id, new Date(now.getTime() + DAY)]);
    const metas = [];
    for (const d of [8, 9, 10, 11]) metas.push(await seed({ project: null, status: 'succeeded', daysAgo: d }));

    expect(await applyRetention(deps())).toEqual({ deleted: 2, kept: 4 });
    expect(await repo.get(orphanDue.id)).toBeNull();
    expect(await exists(path.join(root, orphanDue.storageKey))).toBe(false);
    expect(await repo.get(orphanLater.id)).not.toBeNull();
    expect(await repo.get(metas[3]!.id)).toBeNull();
    for (const m of metas.slice(0, 3)) expect(await repo.get(m.id)).not.toBeNull();
  });

  it("a location whose store can't be opened is treated as unreachable", async () => {
    const old = await seed({ project: shop, status: 'failed', daysAgo: 40, location: OLD_CLOUD });
    const { logger, lines } = capturingLogger();
    const storeAt = async (l: string) => {
      if (l === 'local') return local;
      throw new Error('the storage setting could not be read');
    };
    expect(await applyRetention(deps({ storeAt, logger }))).toEqual({ deleted: 0, kept: 1 });
    expect(await repo.get(old.id)).not.toBeNull();
    expect(lines.some((l) => l.startsWith('warn:') && l.includes('the storage setting could not be read'))).toBe(true);
  });
});

describe('project summaries with backups', () => {
  const vps = { latest: (): VpsStats => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: 100, diskUsedBytes: 10, sampledAt: '' }) };
  const stats = () => new ProjectStats({ pools, registry, vps, backups: { repo, settings }, clock });

  it('carry the latest attempt and the next run, and a failed backup or a 48-hour gap turns health to warning', async () => {
    now = at(0, 12);
    await seed({ project: shop, status: 'succeeded', daysAgo: 1.2 });
    const shopFailed = await seed({ project: shop, status: 'failed', daysAgo: 0.3 });
    const blogGood = await seed({ project: blog, status: 'succeeded', daysAgo: 0.3 });
    await seed({ project: null, status: 'failed', daysAgo: 0.1 }); // meta: never a project's

    const map = await stats().summaries([shop, blog, quiet]);
    expect(map.get(shop.id)).toMatchObject({
      health: 'warning', lastBackup: { at: shopFailed.startedAt.toISOString(), status: 'failed' }, nextBackupAt: at(1, 3).toISOString(),
    });
    expect(map.get(blog.id)).toMatchObject({
      health: 'healthy', lastBackup: { at: blogGood.startedAt.toISOString(), status: 'succeeded' }, nextBackupAt: at(1, 3).toISOString(),
    });
    // A month old with no backup at all, but its nightly backups are off: no warning, no next run.
    expect(map.get(quiet.id)).toMatchObject({ health: 'healthy', lastBackup: null, nextBackupAt: null });

    // Blog's last good backup is now 3 days old.
    now = at(3, 12);
    expect((await stats().summaries([blog])).get(blog.id)).toMatchObject({ health: 'warning', nextBackupAt: at(4, 3).toISOString() });
    expect((await stats().overview(blog)).health).toBe('warning');

    // The server's nightly backups off: no next run, and no 48-hour warning.
    await settings.setSchedule({ enabled: false, time: '03:00', defaultRetentionDays: 14 });
    expect((await stats().summaries([blog])).get(blog.id)).toMatchObject({ health: 'healthy', nextBackupAt: null });
  });

  it('an unreachable server still shows the latest backup', async () => {
    now = at(0, 12);
    const row = await seed({ project: shop, status: 'succeeded', daysAgo: 0.3 });
    await meta.query("update server set status = 'offline' where major_version = 18 and kind = 'managed'");
    try {
      expect((await stats().summaries([shop])).get(shop.id)).toEqual({
        sizeBytes: null, connections: null, health: 'unreachable',
        lastBackup: { at: row.startedAt.toISOString(), status: 'succeeded' }, nextBackupAt: nextRun(now, '03:00').toISOString(),
      });
    } finally {
      await meta.query("update server set status = 'online' where major_version = 18 and kind = 'managed'");
    }
  });
});
