import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  BackupPage, BackupSchedule, BackupStorageView, BackupView, NightlySummary, ProjectBackups, RestoreJobView, RestoreRequest,
  StorageTestResult,
} from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { BackupRow } from '../backups/repo.js';
import { parseHhmm } from '../backups/schedule.js';
import type { BackupService } from '../backups/service.js';
import { r2Endpoint, type RemoteConfig } from '../backups/settings.js';
import { normalizePrefix } from '../backups/store.js';
import { AppError } from '../errors.js';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const PROJECT_BACKUPS_SHOWN = 100;
const OTHER_PAGE_SIZE = 50;
const MAX_ID = 2_147_483_647;
const SECRET_AGAIN = 'Enter the secret access key again for the new storage';

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** An http(s) URL with a host and no user name or password in it (the endpoint is audited and shown). */
function isEndpointUrl(text: string): boolean {
  try {
    const u = new URL(text);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

const name = z.object({ name: z.string() });
const id = z.object({ id: z.coerce.number().int().positive().max(MAX_ID) });
const otherQuery = z.object({ before: z.coerce.number().int().positive().max(MAX_ID).optional() });

const bucket = z.string().regex(/^[a-z0-9.-]{3,63}$/, 'The bucket name is 3 to 63 lowercase letters, digits, dots and hyphens.');
/** '' or ending in '/', as the stores use it. */
const prefix = z.string().max(200, 'The folder is at most 200 characters.')
  .refine((p) => !p.includes('..'), "The folder can't contain “..”.")
  .transform(normalizePrefix);
const accessKeyId = z.string().min(1, 'Enter the access key ID.').max(256);
const secretAccessKey = z.string().max(1024).optional();
const r2Body = z.object({
  mode: z.literal('r2'),
  accountId: z.string().regex(/^[0-9a-f]{32}$/, 'The account ID is 32 lowercase hexadecimal characters.'),
  bucket, prefix, accessKeyId, secretAccessKey,
});
const s3Body = z.object({
  mode: z.literal('s3'),
  endpoint: z.string().max(2048).refine(isEndpointUrl, 'The endpoint must be an http:// or https:// URL.').transform((e) => e.replace(/\/+$/, '')),
  region: z.string().min(1, 'Enter the region.').max(64),
  bucket, prefix, accessKeyId, secretAccessKey, forcePathStyle: z.boolean(),
});
const cloudBody = z.discriminatedUnion('mode', [r2Body, s3Body]);
const storageBody = z.discriminatedUnion('mode', [z.object({ mode: z.literal('local') }), r2Body, s3Body]);
type CloudRequest = z.infer<typeof cloudBody>;

const scheduleBody = z.object({
  enabled: z.boolean(),
  time: z.string().refine((t) => parseHhmm(t) !== null, 'The time is HH:MM, from 00:00 to 23:59.'),
  defaultRetentionDays: z.number().int().min(1).max(365),
});

/** Where new backups go now, and the rows' views against it (one storage read for many rows). */
export async function backupViewer(service: BackupService): Promise<{ storage: 'vps' | 'cloud'; view: (row: BackupRow) => BackupView }> {
  const current = (await service.currentStore()).location();
  const view = (row: BackupRow): BackupView => {
    const storage = row.location === 'local' ? 'vps' : row.location === current ? 'cloud' : 'previous';
    const done = row.status === 'succeeded' && storage !== 'previous';
    return {
      id: row.id, projectName: row.projectName, projectDeleted: row.projectId === null && row.kind !== 'meta',
      majorVersion: row.majorVersion, kind: row.kind, status: row.status, startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null, sizeBytes: row.sizeBytes, dbSizeBytes: row.dbSizeBytes,
      error: row.error, attempt: row.attempt,
      expiresAt: row.expiresAt?.toISOString() ?? null, storage,
      restorable: done && row.kind !== 'meta' && row.projectName !== null && row.sha256 !== null,
      downloadable: done,
    };
  };
  return { storage: current === 'local' ? 'vps' : 'cloud', view };
}

export function registerBackupRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { backups, restores, scheduler, backupSettings, projects, config, meta } = deps;
  const guard = { preHandler: requireAdmin };

  /** A queued job is bound to the storage chosen when it was queued, so the storage stays put until the queue is empty. */
  const refuseWhileBusy = (): void => {
    if (!backups.queue.idle()) {
      throw new AppError(409, 'busy', 'A backup or restore is running. Change where backups go once it has finished.');
    }
  };

  /**
   * The cloud settings a request describes, with its secret: the one typed, else the saved one, but only for the
   * saved endpoint (or R2 account) and access key ID (ruling R2: a stolen session mustn't send it to a host of its own).
   */
  const remoteOf = async (req: CloudRequest): Promise<RemoteConfig> => {
    const endpoint = req.mode === 'r2' ? r2Endpoint(req.accountId) : req.endpoint;
    let secret = req.secretAccessKey ?? '';
    if (secret === '') {
      const saved = await backupSettings.savedRemote();
      if (!saved) throw new AppError(400, 'invalid_input', 'Enter the secret access key.');
      if (saved.remote.endpoint !== endpoint || saved.remote.accessKeyId !== req.accessKeyId) {
        throw new AppError(400, 'invalid_input', SECRET_AGAIN);
      }
      secret = saved.remote.secretAccessKey;
    }
    return {
      endpoint, region: req.mode === 'r2' ? 'auto' : req.region, bucket: req.bucket, prefix: req.prefix,
      accessKeyId: req.accessKeyId, secretAccessKey: secret, forcePathStyle: req.mode === 'r2' ? true : req.forcePathStyle,
    };
  };

  /** Why the storage check failed, in the storage's words, never with the secret in them. */
  const checkFailure = (e: unknown, secret: string): string => {
    const message = reason(e);
    return secret === '' ? message : message.split(secret).join('***');
  };

  app.get('/api/backups/storage', guard, async (): Promise<BackupStorageView> => {
    const [disk, backupBytes] = await Promise.all([backups.local.disk().catch(() => null), backups.repo.bytesIn('local')]);
    return backupSettings.getStorageView({
      path: config.localBackupDir, freeBytes: disk?.freeBytes ?? null, totalBytes: disk?.totalBytes ?? null, backupBytes,
    });
  });

  /** Cloud storage is checked first (write, read back, delete), and a failed check saves nothing. */
  app.put('/api/backups/storage', guard, async (req, reply) => {
    const body = storageBody.parse(req.body);
    refuseWhileBusy();
    if (body.mode === 'local') {
      await backupSettings.setStorage({ mode: 'local' });
      await audit(meta, { action: 'backup.storage_changed', ip: req.ip, detail: { mode: 'local' } });
      return reply.code(204).send();
    }
    const remote = await remoteOf(body);
    try {
      await backups.service.testStorage(remote);
    } catch (e) {
      throw new AppError(502, 'storage_error', `The storage check failed, so nothing was saved: ${checkFailure(e, remote.secretAccessKey)}`);
    }
    refuseWhileBusy(); // a job may have been queued while the check ran
    await backupSettings.setStorage({ ...body, secretAccessKey: remote.secretAccessKey });
    await audit(meta, {
      action: 'backup.storage_changed', ip: req.ip,
      detail: { mode: body.mode, endpoint: remote.endpoint, bucket: remote.bucket, prefix: remote.prefix },
    });
    return reply.code(204).send();
  });

  app.post('/api/backups/storage/test', guard, async (req): Promise<StorageTestResult> => {
    if ((req.body as { mode?: unknown } | null | undefined)?.mode === 'local') {
      throw new AppError(400, 'invalid_input', "Only cloud storage can be tested; this VPS's folder needs no test.");
    }
    const remote = await remoteOf(cloudBody.parse(req.body));
    try {
      await backups.service.testStorage(remote);
      return { ok: true, message: `Wrote, read and deleted a test file in ${remote.bucket}.` };
    } catch (e) {
      return { ok: false, message: `The test failed: ${checkFailure(e, remote.secretAccessKey)}` };
    }
  });

  app.get('/api/backups/schedule', guard, async (): Promise<BackupSchedule> => ({
    ...(await backupSettings.getSchedule()), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));

  app.put('/api/backups/schedule', guard, async (req, reply) => {
    const next = scheduleBody.parse(req.body);
    await backupSettings.setSchedule(next);
    await scheduler.rearm();
    await audit(meta, { action: 'backup.schedule_changed', ip: req.ip, detail: next });
    return reply.code(204).send();
  });

  app.get('/api/backups/summary', guard, async (): Promise<NightlySummary> => scheduler.summary());

  /** Backups with no project page: deleted projects' (restorable as new until they expire) and Basalt's own. */
  app.get('/api/backups/other', guard, async (req): Promise<BackupPage> => {
    const { before } = otherQuery.parse(req.query);
    const [rows, { view }] = await Promise.all([backups.repo.pageOther({ before, limit: OTHER_PAGE_SIZE }), backupViewer(backups.service)]);
    return { entries: rows.map(view), nextBefore: rows.length === OTHER_PAGE_SIZE ? rows[rows.length - 1]!.id : null };
  });

  app.get('/api/projects/:name/backups', guard, async (req): Promise<ProjectBackups> => {
    const project = await projects.getReady(name.parse(req.params).name);
    const [viewer, rows, last, stored, schedule, running] = await Promise.all([
      backupViewer(backups.service), backups.repo.listForProject(project.id, PROJECT_BACKUPS_SHOWN),
      backups.repo.latestAttempt(project.id), backups.repo.stats(project.id), backupSettings.getSchedule(), restores.jobs.listRunning(),
    ]);
    // This project's restore: the one replacing its database, or one restoring its backup into a new project.
    const active = running.find((j) => (j.mode === 'replace' ? j.targetProjectId : j.sourceProjectId) === project.id);
    return {
      info: {
        storage: viewer.storage, backupsEnabled: project.backupsEnabled, nightlyEnabled: schedule.enabled,
        last: last ? { at: last.startedAt.toISOString(), status: last.status, sizeBytes: last.sizeBytes } : null,
        nextAt: schedule.enabled && project.backupsEnabled ? (await scheduler.nextRunAt()).toISOString() : null,
        storedCount: stored.count, storedBytes: stored.bytes,
        activeRestore: active ? await restores.service.get(active.id) : null,
      },
      entries: rows.map(viewer.view),
    };
  });

  /** Back up now: the running row at once; the backup goes on in the queue. */
  app.post('/api/projects/:name/backups', guard, async (req, reply): Promise<BackupView> => {
    const row = await backups.service.startManual(name.parse(req.params).name, { ip: req.ip });
    const { view } = await backupViewer(backups.service);
    reply.code(202);
    return view(row);
  });

  // No HEAD: it would open the stored object and audit a download that never happens.
  app.get('/api/backups/:id/download', { ...guard, exposeHeadRoute: false }, async (req, reply) => {
    const { stream, filename } = await backups.service.openDownload(id.parse(req.params).id, { ip: req.ip });
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .header('cache-control', 'no-store')
      .send(stream);
  });

  app.post('/api/backups/:id/restore', guard, async (req, reply): Promise<RestoreJobView> => {
    const job = await restores.service.start(id.parse(req.params).id, req.body as RestoreRequest, { ip: req.ip });
    reply.code(202);
    return job;
  });

  app.get('/api/restores/:id', guard, async (req): Promise<RestoreJobView> => restores.service.get(id.parse(req.params).id));
}
