import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BackupStorageView } from '@basalt/shared';
import { BackupRepo, NightlyRunRepo, type NewBackup } from '../src/backups/repo.js';
import { BackupSettings, r2Endpoint } from '../src/backups/settings.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { startPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const KEY = randomBytes(32);
const LOCAL: BackupStorageView['local'] = { path: '/var/lib/basalt/backups', freeBytes: 1000, totalBytes: 2000, backupBytes: 0 };
const ACCOUNT = 'a'.repeat(32);
const SECRET = 'super-secret-access-key-value';

let container: Awaited<ReturnType<typeof startPg>>;
let meta: pg.Pool;
let backups: BackupRepo;
let nightly: NightlyRunRepo;
let settings: BackupSettings;
let serverId: number;
let n = 0;

beforeAll(async () => {
  container = await startPg(18);
  await ensureMetaDatabase(container.endpoint, container.user, container.password, 'basalt');
  meta = createPool(container.endpoint, container.user, container.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  backups = new BackupRepo(meta);
  nightly = new NightlyRunRepo(meta);
  settings = new BackupSettings(meta, KEY);
  serverId = (await meta.query("insert into server (name, kind, major_version, host, port) values ('pg-t', 'managed', 18, 'h', 5432) returning id")).rows[0].id;
}, 120_000);
afterAll(async () => {
  await meta?.end();
  await container?.stop();
});

async function project(name: string): Promise<number> {
  const db = name.replaceAll('-', '_');
  return (await meta.query(
    "insert into project (name, display_name, server_id, db_name, role_name, status) values ($1, $1, $2, $3, $3, 'ready') returning id",
    [name, serverId, db],
  )).rows[0].id;
}
const newBackup = (projectId: number | null, name: string | null, over: Partial<NewBackup> = {}): NewBackup => ({
  projectId, projectName: name, dbName: name?.replaceAll('-', '_') ?? 'basalt', roleName: name ? name.replaceAll('-', '_') : null,
  majorVersion: 18, kind: 'manual', location: 'local', storageKey: `k/${++n}.dump`, ...over,
});

it('backup rows survive their project\'s delete with expires_at set', async () => {
  const pid = await project('survivor');
  const row = await backups.insertRunning(newBackup(pid, 'survivor'));
  expect(row).toMatchObject({ status: 'running', attempt: 1, projectId: pid, sizeBytes: null });
  const done = await backups.finish(row.id, { sizeBytes: 123, sha256: 'ab'.repeat(32) });
  expect(done).toMatchObject({ status: 'succeeded', sizeBytes: 123, sha256: 'ab'.repeat(32) });
  expect(done.finishedAt).toBeInstanceOf(Date);
  expect(await backups.stats(pid)).toEqual({ count: 1, bytes: 123 });
  const expires = new Date('2027-01-05T03:00:00Z');
  await backups.orphanProject(pid, expires);
  await meta.query('delete from project where id = $1', [pid]);
  const after = (await backups.get(row.id))!;
  expect(after.projectId).toBeNull();
  expect(after.projectName).toBe('survivor');
  expect(after.expiresAt).toEqual(expires);
});

it('latestAttempt ignores meta backups', async () => {
  const pid = await project('attempts');
  const first = await backups.insertRunning(newBackup(pid, 'attempts'));
  const failed = await backups.fail(first.id, 'disk full');
  expect(failed).toMatchObject({ status: 'failed', error: 'disk full' });
  await backups.insertRunning(newBackup(pid, 'attempts', { kind: 'meta' }));
  expect((await backups.latestAttempt(pid))!.id).toBe(first.id);
  expect(await backups.latestSucceeded(pid)).toBeNull();
  const ok = await backups.insertRunning(newBackup(pid, 'attempts'));
  await backups.finish(ok.id, { sizeBytes: 1, sha256: 'x' });
  expect((await backups.latestSucceeded(pid))!.id).toBe(ok.id);
  expect((await backups.listForProject(pid, 10)).map((r) => r.kind)).toContain('meta');
  expect((await backups.listForProject(pid, 2)).length).toBe(2);
});

it('latestSucceededIn picks the newest succeeded backup of the given kinds in one location', async () => {
  const pid = await project('manifested');
  const done = async (b: NewBackup) => backups.finish((await backups.insertRunning(b)).id, { sizeBytes: 1, sha256: 'x' });
  const nightly = await done(newBackup(pid, 'manifested', { kind: 'scheduled', location: 'loc-a' }));
  const preRestore = await done(newBackup(pid, 'manifested', { kind: 'pre-restore', location: 'loc-a' }));
  await done(newBackup(pid, 'manifested', { kind: 'manual', location: 'loc-b' }));
  await backups.fail((await backups.insertRunning(newBackup(pid, 'manifested', { kind: 'manual', location: 'loc-a' }))).id, 'boom');
  const metaRow = await done(newBackup(null, null, { kind: 'meta', dbName: 'basalt', location: 'loc-a' }));

  expect((await backups.latestSucceededIn(pid, 'loc-a', ['scheduled', 'manual']))!.id).toBe(nightly.id);
  expect((await backups.latestSucceededIn(pid, 'loc-a', ['scheduled', 'manual', 'pre-restore']))!.id).toBe(preRestore.id);
  expect(await backups.latestSucceededIn(pid, 'loc-c', ['scheduled', 'manual'])).toBeNull();
  expect((await backups.latestSucceededIn(null, 'loc-a', ['meta']))!.id).toBe(metaRow.id);
  expect(await backups.latestSucceededIn(pid, 'loc-a', ['meta'])).toBeNull();
});

it('pageOther lists only deleted-project and meta backups and pages by id', async () => {
  const live = await project('still-live');
  await backups.insertRunning(newBackup(live, 'still-live'));
  const gone = await backups.insertRunning(newBackup(null, 'long-gone'));
  const meta1 = await backups.insertRunning(newBackup(null, null, { kind: 'meta', dbName: 'basalt' }));
  const meta2 = await backups.insertRunning(newBackup(null, null, { kind: 'meta', dbName: 'basalt' }));
  const all = await backups.pageOther({ limit: 100 });
  expect(all.every((r) => r.projectId === null)).toBe(true);
  expect(all.map((r) => r.id)).toEqual([...all.map((r) => r.id)].sort((a, b) => b - a));
  expect(all.map((r) => r.id)).toEqual(expect.arrayContaining([gone.id, meta1.id, meta2.id]));
  const p1 = await backups.pageOther({ limit: 2 });
  expect(p1.map((r) => r.id)).toEqual([meta2.id, meta1.id]);
  const p2 = await backups.pageOther({ before: p1.at(-1)!.id, limit: 100 });
  expect(p2[0]!.id).toBe(gone.id);
  expect(p2.every((r) => r.id < meta1.id)).toBe(true);
});

it('marks running rows failed, counts bytes per location and forgets a location', async () => {
  const pid = await project('bulk');
  const a = await backups.insertRunning(newBackup(pid, 'bulk', { location: 's3|https://e|b|p/' }));
  await backups.finish(a.id, { sizeBytes: 500, sha256: 'x' });
  const stuck = await backups.insertRunning(newBackup(pid, 'bulk', { location: 's3|https://e|b|p/' }));
  expect(await backups.bytesIn('s3|https://e|b|p/')).toBe(500);
  expect(await backups.markRunningFailed('Basalt restarted')).toBeGreaterThanOrEqual(1);
  expect(await backups.get(stuck.id)).toMatchObject({ status: 'failed', error: 'Basalt restarted' });
  expect(await backups.deleteInLocation('s3|https://e|b|p/')).toBe(2);
  expect(await backups.get(a.id)).toBeNull();
  await backups.delete((await backups.insertRunning(newBackup(pid, 'bulk'))).id);
});

it('nightly run start returns null for a slot that already ran', async () => {
  const slot = new Date('2026-12-23T03:00:00Z');
  const id = await nightly.start(slot);
  expect(id).toEqual(expect.any(Number));
  expect(await nightly.start(slot)).toBeNull();
  await nightly.finish(id!, { projectsTotal: 3, projectsOk: 2, metaOk: true, manifestOk: false });
  expect(await nightly.latest()).toMatchObject({ id, projectsTotal: 3, projectsOk: 2, metaOk: true, manifestOk: false });
});

it('getStorage is local when nothing is saved', async () => {
  await meta.query("delete from setting where key = 'backup_storage'");
  expect(await settings.getStorage()).toEqual({ mode: 'local' });
  expect(await settings.getStorageView(LOCAL)).toEqual({ mode: 'local', remote: null, local: LOCAL });
});

it('r2 settings derive https://<id>.r2.cloudflarestorage.com, region auto and path style', async () => {
  expect(r2Endpoint(ACCOUNT)).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com`);
  await settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: 'basalt/', accessKeyId: 'AKIA', secretAccessKey: SECRET });
  expect(await settings.getStorage()).toEqual({
    mode: 'r2', accountId: ACCOUNT,
    remote: {
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', bucket: 'bk', prefix: 'basalt/',
      accessKeyId: 'AKIA', secretAccessKey: SECRET, forcePathStyle: true,
    },
  });
});

it('storage secret is stored sealed and never appears in getStorageView', async () => {
  await settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: '', accessKeyId: 'AKIA', secretAccessKey: SECRET });
  const raw = JSON.stringify((await meta.query("select value from setting where key = 'backup_storage'")).rows[0].value);
  expect(raw).not.toContain(SECRET);
  const view = await settings.getStorageView(LOCAL);
  expect(JSON.stringify(view)).not.toContain(SECRET);
  expect(view.remote).toMatchObject({ secretSet: true, accessKeyId: 'AKIA', accountId: ACCOUNT });
  expect(Object.keys(view.remote!)).not.toContain('secretAccessKey');
});

it('setStorage without a secret keeps the saved one', async () => {
  await settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: '', accessKeyId: 'AKIA', secretAccessKey: SECRET });
  await settings.setStorage({ mode: 's3', endpoint: 'https://s3.example.com/', region: 'eu-1', bucket: 'b2', prefix: 'x/', accessKeyId: 'K2', forcePathStyle: false });
  const s = await settings.getStorage();
  expect(s).toMatchObject({ mode: 's3', accountId: null, remote: { endpoint: 'https://s3.example.com', region: 'eu-1', secretAccessKey: SECRET, forcePathStyle: false } });
});

it('first cloud setStorage without a secret is refused', async () => {
  await meta.query("delete from setting where key = 'backup_storage'");
  await expect(settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: '', accessKeyId: 'AKIA' }))
    .rejects.toMatchObject({ status: 400 });
  expect(await settings.getStorage()).toEqual({ mode: 'local' });
});

it('switching to local keeps the saved cloud settings', async () => {
  await settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: '', accessKeyId: 'AKIA', secretAccessKey: SECRET });
  await settings.setStorage({ mode: 'local' });
  expect(await settings.getStorage()).toEqual({ mode: 'local' });
  const view = await settings.getStorageView(LOCAL);
  expect(view.mode).toBe('local');
  expect(view.remote).toMatchObject({ bucket: 'bk', secretSet: true });
  await settings.setStorage({ mode: 'r2', accountId: ACCOUNT, bucket: 'bk', prefix: '', accessKeyId: 'AKIA' });
  expect(await settings.getStorage()).toMatchObject({ mode: 'r2', remote: { secretAccessKey: SECRET } });
});

it('schedule defaults to on at 03:00 with 14 days, and round-trips with the last nightly slot', async () => {
  expect(await settings.getSchedule()).toEqual({ enabled: true, time: '03:00', defaultRetentionDays: 14 });
  await settings.setSchedule({ enabled: false, time: '01:30', defaultRetentionDays: 30 });
  expect(await settings.getSchedule()).toEqual({ enabled: false, time: '01:30', defaultRetentionDays: 30 });
  expect(await settings.getLastNightlySlot()).toBeNull();
  await settings.setLastNightlySlot('2026-12-23T03:00:00.000Z');
  expect(await settings.getLastNightlySlot()).toBe('2026-12-23T03:00:00.000Z');
});
