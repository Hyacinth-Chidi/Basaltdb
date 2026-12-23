import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BackupPage, BackupSchedule, BackupStorageRequest, BackupStorageView, BackupView, CreateProjectResponse, NightlySummary, ProjectBackups,
  ProjectOverview, ProjectSummary, RestoreJobView, StorageTestResult,
} from '@basalt/shared';
import { ObjectStore } from '../src/backups/object-store.js';
import { nextRun } from '../src/backups/schedule.js';
import { r2Endpoint, type RemoteConfig } from '../src/backups/settings.js';
import { makeTestApp, TEST_DISK, type AdminSession, type TestApp } from './helpers/app.js';
import { startMinio, type TestMinio } from './helpers/minio.js';

const SECRET_AGAIN = 'Enter the secret access key again for the new storage';
const R2_ACCOUNT = '0123456789abcdef0123456789abcdef';

let t: TestApp;
let s: AdminSession;
let minio: TestMinio;
/** Every cloud config BackupService was asked to reach, in order. */
const reached: RemoteConfig[] = [];
let shopPassword: string;

type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, payload?: unknown, headers: Record<string, string> = s.headers) =>
  t.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });

/** The MinIO bucket as an `s3` storage request. */
const s3Request = (over: Record<string, unknown> = {}) => ({
  mode: 's3', endpoint: minio.remote.endpoint, region: minio.remote.region, bucket: minio.remote.bucket, prefix: 'routes/',
  accessKeyId: minio.remote.accessKeyId, secretAccessKey: minio.remote.secretAccessKey, forcePathStyle: true, ...over,
});

async function audits(action: string): Promise<Array<{ target: string | null; detail: Record<string, unknown> | null }>> {
  return (await t.deps.meta.query('select target, detail from audit_log where action = $1 order by id', [action])).rows;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined>, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function backups(name: string): Promise<ProjectBackups> {
  const res = await call('GET', `/api/projects/${name}/backups`);
  expect(res.statusCode).toBe(200);
  return res.json<ProjectBackups>();
}

/** Back up now, then wait for the row to leave `running`. */
async function backUpNow(name: string): Promise<BackupView> {
  const res = await call('POST', `/api/projects/${name}/backups`);
  expect(res.statusCode).toBe(202);
  const started = res.json<BackupView>();
  return until(`backup ${started.id}`, async () => (await backups(name)).entries.find((b) => b.id === started.id && b.status !== 'running'));
}

async function restoreDone(id: number): Promise<RestoreJobView> {
  return until(`restore ${id}`, async () => {
    const job = (await call('GET', `/api/restores/${id}`)).json<RestoreJobView>();
    return job.status === 'running' ? null : job;
  });
}

/** Holds the job queue (as another job would) until the returned function is called. */
function holdQueue(): () => Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const holding = t.deps.backups.queue.run(null, () => gate);
  return async () => { release(); await holding; };
}

async function asShop(sql: string): Promise<pg.QueryResult> {
  const c = new pg.Client({ host: t.pg.endpoint.host, port: t.pg.endpoint.port, user: 'shop', password: shopPassword, database: 'shop' });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}

beforeAll(async () => {
  // R2 is out of reach from a test: its derived endpoint is served by the MinIO container instead.
  const storeFor = (c: RemoteConfig): ObjectStore => {
    reached.push(c);
    return new ObjectStore(c.endpoint === r2Endpoint(R2_ACCOUNT) ? { ...c, endpoint: minio.remote.endpoint, region: minio.remote.region } : c);
  };
  [minio, t] = await Promise.all([startMinio(), makeTestApp({ storeFor })]);
  await t.app.ready();
  s = await t.adminSession();
  const made = await call('POST', '/api/projects', { name: 'shop', majorVersion: 18, backupsEnabled: true, internetAccess: false });
  expect(made.statusCode).toBe(201);
  shopPassword = made.json<CreateProjectResponse>().password;
  await asShop("create table items (id int primary key, name text not null); insert into items select i, 'item ' || i from generate_series(1, 500) i;");
}, 240_000);

afterAll(async () => {
  await t?.close();
  await minio?.stop();
});

beforeEach(async () => {
  // Nothing saved: the default, this VPS's folder; and the default schedule.
  await t.deps.meta.query("delete from setting where key in ('backup_storage', 'backup_schedule')");
});

describe('backup routes', { timeout: 300_000 }, () => {
  it('backup endpoints need a session and state-changing ones need the CSRF token', async () => {
    const routes: Array<[Method, string, boolean]> = [
      ['GET', '/api/backups/storage', false], ['PUT', '/api/backups/storage', true], ['POST', '/api/backups/storage/test', true],
      ['GET', '/api/backups/schedule', false], ['PUT', '/api/backups/schedule', true], ['GET', '/api/backups/summary', false],
      ['GET', '/api/backups/other', false], ['GET', '/api/projects/shop/backups', false], ['POST', '/api/projects/shop/backups', true],
      ['GET', '/api/backups/1/download', false], ['POST', '/api/backups/1/restore', true], ['GET', '/api/restores/1', false],
    ];
    for (const [method, url, write] of routes) {
      const anon = await t.app.inject({ method, url, payload: write ? {} : undefined });
      expect(anon.statusCode, `${method} ${url} without a session`).toBe(401);
      if (write) {
        const noCsrf = await t.app.inject({ method, url, headers: { cookie: s.cookie }, payload: {} });
        expect(noCsrf.statusCode, `${method} ${url} without CSRF`).toBe(403);
        expect(noCsrf.json().error).toBe('csrf');
      }
    }
    expect((await t.deps.meta.query('select count(*)::int n from backup')).rows[0].n).toBe(0);
  });

  it('with nothing saved, storage is this VPS and GET reports the folder', async () => {
    const view = (await call('GET', '/api/backups/storage')).json<BackupStorageView>();
    expect(view).toEqual({
      mode: 'local', remote: null,
      local: { path: t.localDir, freeBytes: TEST_DISK.freeBytes, totalBytes: TEST_DISK.totalBytes, backupBytes: 0 },
    });
  });

  it('back up now returns 202 and the row turns succeeded', async () => {
    const res = await call('POST', '/api/projects/shop/backups');
    expect(res.statusCode).toBe(202);
    const started = res.json<BackupView>();
    expect(started).toMatchObject({
      projectName: 'shop', projectDeleted: false, majorVersion: 18, kind: 'manual', status: 'running', attempt: 1,
      finishedAt: null, sizeBytes: null, error: null, storage: 'vps', restorable: false, downloadable: false,
    });
    // One job per project at a time.
    const again = await call('POST', '/api/projects/shop/backups');
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('busy');

    const done = await until('the backup', async () => (await backups('shop')).entries.find((b) => b.id === started.id && b.status !== 'running'));
    expect(done).toMatchObject({ status: 'succeeded', error: null, storage: 'vps', restorable: true, downloadable: true });
    // The database's size, for how much disk a restore needs: more than the compressed dump.
    expect(done.dbSizeBytes).toBeGreaterThan(done.sizeBytes!);
    expect(done.sizeBytes).toBeGreaterThan(0);
    const { info } = await backups('shop');
    expect(info).toMatchObject({
      storage: 'vps', backupsEnabled: true, nightlyEnabled: true, storedCount: 1, storedBytes: done.sizeBytes, activeRestore: null,
      last: { at: done.startedAt, status: 'succeeded', sizeBytes: done.sizeBytes },
    });
    expect(info.nextAt).toBe(nextRun(new Date(), '03:00').toISOString());
    expect((await audits('backup.manual')).map((a) => [a.target, a.detail])).toEqual([['shop', { backupId: started.id }]]);
    expect((await call('POST', '/api/projects/nosuch/backups')).statusCode).toBe(404);
  });

  it('with nothing saved, back up now writes to the local folder', async () => {
    const b = await backUpNow('shop');
    const row = (await t.deps.backups.repo.get(b.id))!;
    expect(row.location).toBe('local');
    expect((await stat(path.join(t.localDir, row.storageKey))).size).toBe(b.sizeBytes);
    const view = (await call('GET', '/api/backups/storage')).json<BackupStorageView>();
    expect(view.local.backupBytes).toBe(Number((await t.deps.meta.query<{ n: string }>(
      "select sum(size_bytes) as n from backup where location = 'local' and status = 'succeeded'")).rows[0]!.n));
  });

  it('the projects list shows lastBackup and nextBackupAt, and health reflects a failed nightly', async () => {
    const latest = (await backups('shop')).entries[0]!;
    const list = (await call('GET', '/api/projects')).json<ProjectSummary[]>();
    expect(list.find((p) => p.name === 'shop')).toMatchObject({
      health: 'healthy', lastBackup: { at: latest.startedAt, status: 'succeeded' }, nextBackupAt: nextRun(new Date(), '03:00').toISOString(),
    });
    const detail = (await call('GET', '/api/projects/shop')).json<ProjectSummary>();
    expect(detail.lastBackup).toEqual({ at: latest.startedAt, status: 'succeeded' });

    // Last night's backup failed.
    const project = (await t.projects.getReady('shop'));
    const { repo } = t.deps.backups;
    const nightly = await repo.insertRunning({
      projectId: project.id, projectName: 'shop', dbName: 'shop', roleName: 'shop', majorVersion: 18, kind: 'scheduled',
      location: 'local', storageKey: 'projects/shop/2030-01-01T03-00-00Z-scheduled-0.dump',
    });
    await repo.fail(nightly.id, "Postgres 18 isn't running");
    try {
      const failed = (await call('GET', '/api/projects')).json<ProjectSummary[]>().find((p) => p.name === 'shop')!;
      expect(failed).toMatchObject({ health: 'warning', lastBackup: { status: 'failed' } });
      expect((await call('GET', '/api/projects/shop/overview')).json<ProjectOverview>().health).toBe('warning');
    } finally {
      await repo.delete(nightly.id);
    }
  });

  it('the overview carries the latest 3 backups', async () => {
    await backUpNow('shop');
    const all = (await backups('shop')).entries;
    expect(all.length).toBeGreaterThanOrEqual(3);
    const ov = (await call('GET', '/api/projects/shop/overview')).json<ProjectOverview>();
    expect(ov.backups).toEqual(all.slice(0, 3));
  });

  it('download streams the object with attachment headers and is audited', async () => {
    const b = (await backups('shop')).entries.find((e) => e.status === 'succeeded')!;
    const row = (await t.deps.backups.repo.get(b.id))!;
    const res = await call('GET', `/api/backups/${b.id}/download`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="shop-\d{8}-\d{4}-manual\.dump"$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('PGDMP');
    expect(createHash('sha256').update(res.rawPayload).digest('hex')).toBe(row.sha256);
    expect((await audits('backup.downloaded')).map((a) => [a.target, a.detail])).toEqual([['shop', { backupId: b.id }]]);
    // A HEAD would open the object and audit a download that never happened.
    expect((await call('HEAD', `/api/backups/${b.id}/download`)).statusCode).toBe(404);
    expect(await audits('backup.downloaded')).toHaveLength(1);

    expect((await call('GET', '/api/backups/999999/download')).statusCode).toBe(404);
    expect((await call('GET', '/api/backups/abc/download')).statusCode).toBe(400);
  });

  it('restore into new via the API, then GET /api/restores/:id reaches done', async () => {
    const b = (await backups('shop')).entries.find((e) => e.status === 'succeeded')!;
    const res = await call('POST', `/api/backups/${b.id}/restore`, { mode: 'new' });
    expect(res.statusCode).toBe(202);
    const job = res.json<RestoreJobView>();
    expect(job).toMatchObject({ mode: 'new', status: 'running', error: null, finishedAt: null });
    expect(job.targetName).toMatch(/^shop-restore-\d{8}-\d{4}$/);

    const done = await restoreDone(job.id);
    expect(done).toMatchObject({ id: job.id, status: 'succeeded', step: 'done', error: null, targetName: job.targetName });
    const list = (await call('GET', '/api/projects')).json<ProjectSummary[]>();
    expect(list.map((p) => p.name)).toContain(job.targetName);
    expect((await call('GET', '/api/restores/999999')).statusCode).toBe(404);
    expect((await call('POST', `/api/backups/${b.id}/restore`, { mode: 'sideways' })).statusCode).toBe(400);
    const gone = await call('DELETE', `/api/projects/${job.targetName}`, { confirmName: job.targetName, skipBackup: true });
    expect(gone.statusCode).toBe(204);
  });

  it("a project's backups show its running restore, as the source of a restore into new and the target of a replace", async () => {
    const b = (await backups('shop')).entries.find((e) => e.status === 'succeeded')!;

    let release = holdQueue();
    const asNew = (await call('POST', `/api/backups/${b.id}/restore`, { mode: 'new' })).json<RestoreJobView>();
    try {
      expect((await backups('shop')).info.activeRestore).toEqual(asNew);
      // The project is busy while the restore waits its turn.
      expect((await call('POST', '/api/projects/shop/backups')).statusCode).toBe(409);
    } finally {
      await release();
    }
    expect(await restoreDone(asNew.id)).toMatchObject({ status: 'succeeded' });
    expect((await backups('shop')).info.activeRestore).toBeNull();
    // The project the restore made isn't the one restored from: it shows no restore.
    expect((await backups(asNew.targetName)).info.activeRestore).toBeNull();
    await call('DELETE', `/api/projects/${asNew.targetName}`, { confirmName: asNew.targetName, skipBackup: true });

    await asShop("insert into items values (900001, 'after the backup')");
    release = holdQueue();
    const replace = await call('POST', `/api/backups/${b.id}/restore`, { mode: 'replace', confirmName: 'shop' });
    expect(replace.statusCode).toBe(202);
    const job = replace.json<RestoreJobView>();
    try {
      expect((await backups('shop')).info.activeRestore).toMatchObject({ id: job.id, mode: 'replace', status: 'running', targetName: 'shop' });
    } finally {
      await release();
    }
    const done = await restoreDone(job.id);
    expect(done).toMatchObject({ status: 'succeeded', step: 'done' });
    expect(done.preBackupId).not.toBeNull();
    expect((await asShop('select count(*)::int n from items where id = 900001')).rows[0].n).toBe(0);
    const after = await backups('shop');
    expect(after.info.activeRestore).toBeNull();
    expect(after.entries.find((e) => e.id === done.preBackupId)).toMatchObject({ kind: 'pre-restore', status: 'succeeded' });
  });

  it('storage GET never contains the secret, and neither does the audit row', async () => {
    const put = await call('PUT', '/api/backups/storage', s3Request());
    expect(put.statusCode).toBe(204);
    const res = await call('GET', '/api/backups/storage');
    expect(res.body).not.toContain(minio.remote.secretAccessKey);
    expect(res.json<BackupStorageView>()).toMatchObject({
      mode: 's3',
      remote: {
        accountId: null, endpoint: minio.remote.endpoint, region: minio.remote.region, bucket: minio.remote.bucket, prefix: 'routes/',
        accessKeyId: minio.remote.accessKeyId, secretSet: true, forcePathStyle: true,
      },
    });
    const changed = await audits('backup.storage_changed');
    expect(changed.at(-1)!.detail).toEqual({ mode: 's3', endpoint: minio.remote.endpoint, bucket: minio.remote.bucket, prefix: 'routes/' });
    expect(JSON.stringify(changed)).not.toContain(minio.remote.secretAccessKey);
    const stored = (await t.deps.meta.query("select value::text as v from setting where key = 'backup_storage'")).rows[0].v as string;
    expect(stored).not.toContain(minio.remote.secretAccessKey);

    // A backup now goes to the bucket, and shows as cloud.
    const b = await backUpNow('shop');
    expect(b).toMatchObject({ status: 'succeeded', storage: 'cloud', downloadable: true, restorable: true });
    expect((await backups('shop')).info.storage).toBe('cloud');
    expect((await call('GET', '/api/backups/summary')).json<NightlySummary>().storage).toBe('cloud');

    // Back to this VPS: the cloud settings are kept, without the secret; the cloud backup is now in previous storage.
    expect((await call('PUT', '/api/backups/storage', { mode: 'local' })).statusCode).toBe(204);
    const local = (await call('GET', '/api/backups/storage')).json<BackupStorageView>();
    expect(local).toMatchObject({ mode: 'local', remote: { endpoint: minio.remote.endpoint, secretSet: true } });
    expect((await audits('backup.storage_changed')).at(-1)!.detail).toEqual({ mode: 'local' });
    expect((await backups('shop')).entries.find((e) => e.id === b.id)).toMatchObject({ storage: 'previous', downloadable: false, restorable: false });
  });

  it('a left-out secret is reused only for the same endpoint and access key ID', async () => {
    expect((await call('PUT', '/api/backups/storage', s3Request())).statusCode).toBe(204);
    // Same endpoint and key ID: the saved secret is used, for the test and for the save.
    const tested = await call('POST', '/api/backups/storage/test', s3Request({ secretAccessKey: undefined, prefix: 'other/' }));
    expect(tested.json<StorageTestResult>().ok).toBe(true);
    expect((await call('PUT', '/api/backups/storage', s3Request({ secretAccessKey: '', prefix: 'other/' }))).statusCode).toBe(204);
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>().remote).toMatchObject({ prefix: 'other/', secretSet: true });

    // Another endpoint, or another key ID: the secret must be typed again (a stolen session can't send it elsewhere).
    for (const over of [{ endpoint: 'http://127.0.0.1:9/' }, { accessKeyId: 'someone-else' }, { mode: 'r2', accountId: R2_ACCOUNT }]) {
      const body = { ...s3Request({ secretAccessKey: undefined }), ...over };
      for (const [method, url] of [['PUT', '/api/backups/storage'], ['POST', '/api/backups/storage/test']] as const) {
        const res = await call(method, url, body);
        expect(res.statusCode, `${method} ${url} ${JSON.stringify(over)}`).toBe(400);
        expect(res.json()).toEqual({ error: 'invalid_input', message: SECRET_AGAIN });
      }
    }
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>().remote).toMatchObject({ prefix: 'other/' });
  });

  it('PUT storage validates endpoint, bucket and prefix', async () => {
    const bad: Array<Record<string, unknown>> = [
      s3Request({ endpoint: 'ftp://files.example.com' }), s3Request({ endpoint: 'not a url' }),
      s3Request({ endpoint: 'https://user:pw@s3.example.com' }),
      s3Request({ bucket: 'ab' }), s3Request({ bucket: 'Upper-Case' }), s3Request({ bucket: 'under_score' }), s3Request({ bucket: 'b'.repeat(64) }),
      s3Request({ prefix: 'a/../b/' }), s3Request({ prefix: 'p'.repeat(201) }),
      { mode: 'r2', accountId: 'not-hex', bucket: 'basalt', prefix: '', accessKeyId: 'k', secretAccessKey: 's' },
      { mode: 'r2', accountId: R2_ACCOUNT.toUpperCase(), bucket: 'basalt', prefix: '', accessKeyId: 'k', secretAccessKey: 's' },
      { mode: 'gcs' },
    ];
    for (const body of bad) {
      const res = await call('PUT', '/api/backups/storage', body);
      expect(res.statusCode, JSON.stringify({ ...body, secretAccessKey: undefined })).toBe(400);
      expect(res.json().error).toBe('invalid_input');
    }
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>().mode).toBe('local');
    expect(reached.filter((c) => c.endpoint.includes('example.com'))).toEqual([]);
  });

  it('storage test reports ok:false with a readable message for a wrong secret', async () => {
    const wrong = 'Wrong-Secret-1234567890';
    const res = await call('POST', '/api/backups/storage/test', s3Request({ secretAccessKey: wrong }));
    expect(res.statusCode).toBe(200);
    const result = res.json<StorageTestResult>();
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/refused the credentials/);
    expect(res.body).not.toContain(wrong);

    const ok = (await call('POST', '/api/backups/storage/test', s3Request())).json<StorageTestResult>();
    expect(ok.ok).toBe(true);
    expect(ok.message).toBe(`Wrote, read and deleted a test file in ${minio.remote.bucket}.`);
    expect(JSON.stringify(ok)).not.toContain(minio.remote.secretAccessKey);
    // Nothing is saved by a test.
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>().mode).toBe('local');
    const local = await call('POST', '/api/backups/storage/test', { mode: 'local' });
    expect(local.statusCode).toBe(400);
  });

  it('PUT cloud storage with a wrong secret is 502 storage_error and saves nothing', async () => {
    const wrong = 'Wrong-Secret-0987654321';
    const savesBefore = (await audits('backup.storage_changed')).length;
    const res = await call('PUT', '/api/backups/storage', s3Request({ secretAccessKey: wrong }));
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('storage_error');
    expect(res.json().message).toMatch(/refused the credentials/);
    expect(res.body).not.toContain(wrong);
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>()).toMatchObject({ mode: 'local', remote: null });
    expect(await audits('backup.storage_changed')).toHaveLength(savesBefore);
  });

  it('PUT r2 derives the endpoint and saves only after a passing test', async () => {
    const r2 = (secretAccessKey: string) => ({
      mode: 'r2', accountId: R2_ACCOUNT, bucket: minio.remote.bucket, prefix: 'r2', accessKeyId: minio.remote.accessKeyId, secretAccessKey,
    });
    const failing = await call('PUT', '/api/backups/storage', r2('not-the-secret'));
    expect(failing.statusCode).toBe(502);
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>()).toMatchObject({ mode: 'local', remote: null });

    reached.length = 0;
    expect((await call('PUT', '/api/backups/storage', r2(minio.remote.secretAccessKey))).statusCode).toBe(204);
    expect(reached[0]).toMatchObject({ endpoint: `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', forcePathStyle: true, prefix: 'r2/' });
    expect((await call('GET', '/api/backups/storage')).json<BackupStorageView>()).toMatchObject({
      mode: 'r2',
      remote: { accountId: R2_ACCOUNT, endpoint: `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', prefix: 'r2/', secretSet: true },
    });
    expect((await audits('backup.storage_changed')).at(-1)!.detail).toEqual({
      mode: 'r2', endpoint: `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`, bucket: minio.remote.bucket, prefix: 'r2/',
    });
  });

  it('storage changes are refused while a backup or restore is queued or running', async () => {
    const release = holdQueue();
    try {
      for (const body of [{ mode: 'local' }, s3Request()]) {
        const res = await call('PUT', '/api/backups/storage', body);
        expect(res.statusCode, JSON.stringify(body.mode)).toBe(409);
        expect(res.json().error).toBe('busy');
      }
    } finally {
      await release();
    }
    expect((await call('PUT', '/api/backups/storage', { mode: 'local' })).statusCode).toBe(204);
  });

  it('schedule PUT rejects 24:00 and re-arms nextRunAt', async () => {
    expect((await call('GET', '/api/backups/schedule')).json<BackupSchedule>()).toEqual({
      enabled: true, time: '03:00', defaultRetentionDays: 14, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    for (const body of [
      { enabled: true, time: '24:00', defaultRetentionDays: 14 }, { enabled: true, time: '3:00', defaultRetentionDays: 14 },
      { enabled: true, time: '04:30', defaultRetentionDays: 0 }, { enabled: true, time: '04:30', defaultRetentionDays: 366 },
      { enabled: 'yes', time: '04:30', defaultRetentionDays: 14 },
    ]) {
      expect((await call('PUT', '/api/backups/schedule', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const rearm = vi.spyOn(t.deps.scheduler, 'rearm');
    try {
      expect((await call('PUT', '/api/backups/schedule', { enabled: true, time: '04:30', defaultRetentionDays: 21 })).statusCode).toBe(204);
      expect(rearm).toHaveBeenCalledTimes(1);
    } finally {
      rearm.mockRestore();
    }
    expect((await call('GET', '/api/backups/schedule')).json<BackupSchedule>()).toMatchObject({ enabled: true, time: '04:30', defaultRetentionDays: 21 });
    const summary = (await call('GET', '/api/backups/summary')).json<NightlySummary>();
    expect(summary).toMatchObject({ nightlyEnabled: true, storage: 'vps', nextRunAt: nextRun(new Date(), '04:30').toISOString() });
    expect((await audits('backup.schedule_changed')).at(-1)!.detail).toEqual({ enabled: true, time: '04:30', defaultRetentionDays: 21 });
  });

  it('schedule PUT with enabled false makes nextBackupAt null for every project', async () => {
    expect((await call('PUT', '/api/backups/schedule', { enabled: false, time: '03:00', defaultRetentionDays: 14 })).statusCode).toBe(204);
    const list = (await call('GET', '/api/projects')).json<ProjectSummary[]>();
    expect(list.length).toBeGreaterThan(0);
    expect(list.map((p) => p.nextBackupAt)).toEqual(list.map(() => null));
    expect((await backups('shop')).info).toMatchObject({ nightlyEnabled: false, nextAt: null });
    expect((await call('GET', '/api/backups/summary')).json<NightlySummary>()).toMatchObject({ nightlyEnabled: false, nextRunAt: null });
  });

  it('DELETE answers 502 backup_failed when the backup before it fails, and honours skipBackup', async () => {
    expect((await call('POST', '/api/projects', { name: 'doomed', majorVersion: 18, backupsEnabled: true, internetAccess: false })).statusCode).toBe(201);
    // Storage that broke after it was saved: its bucket is gone.
    await t.deps.backupSettings.setStorage(s3Request({ bucket: 'gone-bucket' }) as BackupStorageRequest);
    const res = await call('DELETE', '/api/projects/doomed', { confirmName: 'doomed' });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('backup_failed');
    expect(res.json().message).toMatch(/^Couldn’t back up doomed before deleting it, so nothing was deleted: .*gone-bucket/);
    expect((await call('GET', '/api/projects/doomed')).statusCode).toBe(200);

    const skipped = await call('DELETE', '/api/projects/doomed', { confirmName: 'doomed', skipBackup: true });
    expect(skipped.statusCode).toBe(204);
    expect((await call('GET', '/api/projects/doomed')).statusCode).toBe(404);
    expect((await audits('project.deleted')).filter((a) => a.target === 'doomed').map((a) => a.detail)).toEqual([{ backup: 'skipped' }]);
  });

  it("other backups: deleted projects' (with their expiry) and Basalt's own, 50 to a page", async () => {
    expect((await call('POST', '/api/projects', { name: 'gone', majorVersion: 18, backupsEnabled: true, internetAccess: false })).statusCode).toBe(201);
    expect((await call('DELETE', '/api/projects/gone', { confirmName: 'gone' })).statusCode).toBe(204);
    const { repo } = t.deps.backups;
    const meta = await repo.insertRunning({
      projectId: null, projectName: null, dbName: 'basalt', roleName: null, majorVersion: 18, kind: 'meta',
      location: 'local', storageKey: 'basalt/2030-01-01T03-05-00Z-meta-0.dump',
    });
    await repo.finish(meta.id, { sizeBytes: 10, sha256: '0'.repeat(64) });

    const page = (await call('GET', '/api/backups/other')).json<BackupPage>();
    expect(page.nextBefore).toBeNull();
    expect(page.entries[0]).toMatchObject({ id: meta.id, projectName: null, projectDeleted: false, kind: 'meta', restorable: false, downloadable: true });
    const preDelete = page.entries.find((e) => e.projectName === 'gone')!;
    expect(preDelete).toMatchObject({ kind: 'pre-delete', status: 'succeeded', projectDeleted: true, storage: 'vps', restorable: true, downloadable: true });
    expect(Date.parse(preDelete.expiresAt!)).toBeGreaterThan(Date.now() + 13 * 86_400_000);

    // 60 more rows: two pages.
    await t.deps.meta.query(
      `insert into backup (project_id, project_name, db_name, role_name, major_version, kind, location, storage_key, status)
       select null, null, 'basalt', null, 18, 'meta', 'local', 'basalt/x-' || i || '.dump', 'failed' from generate_series(1, 60) i`,
    );
    try {
      const first = (await call('GET', '/api/backups/other')).json<BackupPage>();
      expect(first.entries).toHaveLength(50);
      expect(first.nextBefore).toBe(first.entries[49]!.id);
      const second = (await call('GET', `/api/backups/other?before=${first.nextBefore}`)).json<BackupPage>();
      expect(second.entries.length).toBeGreaterThan(0);
      expect(second.entries.every((e) => e.id < first.nextBefore!)).toBe(true);
      expect((await call('GET', '/api/backups/other?before=abc')).statusCode).toBe(400);
    } finally {
      await t.deps.meta.query("delete from backup where storage_key like 'basalt/x-%'");
    }
  });
});
