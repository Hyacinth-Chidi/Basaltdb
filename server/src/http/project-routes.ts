import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  AuditEntry, AuditPage, ConnectionInfo, CreateProjectResponse, NewProjectOptions, PasswordResponse, ProjectDetail,
  ProjectOverview, ProjectSummary, ServerStatus, VersionOption,
} from '@basalt/shared';
import type { ProjectRow } from '../projects/repo.js';
import { isManaged } from '../servers/ref.js';
import type { ProjectSummaryStats } from '../projects/stats.js';
import type { RouteDeps } from './app.js';
import { backupViewer } from './backup-routes.js';
import { requireAdmin } from './security.js';
import { resolvePublicHost } from './settings-routes.js';

const name = z.object({ name: z.string() });
const createBody = z.object({
  name: z.string().max(100), majorVersion: z.number().int(), backupsEnabled: z.boolean(), internetAccess: z.boolean(),
});
const revealBody = z.object({ via: z.enum(['show', 'copy']) });
const deleteBody = z.object({ confirmName: z.string().max(100), skipBackup: z.boolean().optional() });
const auditQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const OVERVIEW_BACKUPS = 3;
const UNREACHABLE: ProjectSummaryStats = { sizeBytes: null, connections: null, health: 'unreachable', lastBackup: null, nextBackupAt: null };

/**
 * The versions a new project can be placed on: the enabled managed servers, ascending.
 * `recommended` goes to the effective default (the setting if enabled, else the primary);
 * `newest` goes to the highest enabled version when it is above that default.
 */
export function versionOptions(
  servers: Array<{ majorVersion: number; name: string; status: ServerStatus }>,
  defaultMajor: number,
  primaryMajor: number,
  counts: Map<number, number>,
): VersionOption[] {
  const enabled = servers.filter((s) => s.status !== 'disabled').sort((a, b) => a.majorVersion - b.majorVersion);
  const effective = enabled.some((s) => s.majorVersion === defaultMajor) ? defaultMajor : primaryMajor;
  const newest = enabled.length > 0 ? enabled[enabled.length - 1]!.majorVersion : null;
  return enabled.map((s) => ({
    majorVersion: s.majorVersion, serverName: s.name, status: s.status, projectCount: counts.get(s.majorVersion) ?? 0,
    tag: s.majorVersion === effective ? 'recommended' : s.majorVersion === newest && newest > effective ? 'newest' : null,
  }));
}

export function registerProjectRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { projects, stats, settings, config } = deps;
  const guard = { preHandler: requireAdmin };

  const summary = (row: ProjectRow, stat: ProjectSummaryStats | undefined): ProjectSummary => {
    const s = stat ?? UNREACHABLE;
    return {
      name: row.name, displayName: row.displayName, majorVersion: row.majorVersion, serverName: row.serverName,
      sizeBytes: s.sizeBytes, connections: s.connections, connectionLimit: row.connectionLimit,
      internetAccess: row.internetAccess, backupsEnabled: row.backupsEnabled, source: row.source,
      createdAt: row.createdAt.toISOString(), health: s.health, lastBackup: s.lastBackup, nextBackupAt: s.nextBackupAt,
    };
  };

  /** The one row → DTO mapping behind list, detail, create and PATCH. */
  const detail = async (row: ProjectRow): Promise<ProjectDetail> => {
    const [summaries, limitedReason] = await Promise.all([
      stats.summaries([row]),
      // Others may have started, or stopped, using an adopted project's login; a server that can't say keeps the last answer.
      deps.adoption.refreshLimited(row).catch(() => row.limitedReason),
    ]);
    const s = summaries.get(row.id);
    const port = isManaged(row.server) ? config.pgPublishedPorts[row.server] : undefined;
    const connection: ConnectionInfo = {
      database: row.dbName, user: row.roleName,
      vps: isManaged(row.server) ? { host: `basalt-pg${row.server}`, port: 5432 } : deps.connected.get(row.server.connectedId).endpoint,
      elsewhere: row.internetAccess && port !== undefined ? { host: (await resolvePublicHost(deps)).publicHost, port } : null,
    };
    return {
      ...summary(row, s), dbName: row.dbName, roleName: row.roleName, retentionDays: row.retentionDays,
      editorTimeoutSeconds: row.editorTimeoutSeconds, connection, limitedReason, passwordKnown: row.hasPassword,
    };
  };

  app.get('/api/projects', guard, async (): Promise<ProjectSummary[]> => {
    const rows = await projects.listReady();
    const s = await stats.summaries(rows);
    return rows.map((r) => summary(r, s.get(r.id)));
  });

  app.get('/api/projects/new-options', guard, async (): Promise<NewProjectOptions> => {
    const [servers, defaults, perServer] = await Promise.all([deps.servers.listManaged(), settings.getDefaults(), projects.countByServer()]);
    const counts = new Map(servers.map((s) => [s.majorVersion, perServer.get(s.id) ?? 0]));
    return { versions: versionOptions(servers, defaults.majorVersion, config.pgPrimaryVersion, counts), defaults };
  });

  app.post('/api/projects', guard, async (req, reply): Promise<CreateProjectResponse> => {
    const body = createBody.parse(req.body);
    const { project, password } = await projects.create(body, { ip: req.ip });
    reply.code(201);
    return { project: await detail(project), password };
  });

  app.get('/api/projects/:name', guard, async (req): Promise<ProjectDetail> => {
    return detail(await projects.getReady(name.parse(req.params).name));
  });

  app.get('/api/projects/:name/overview', guard, async (req): Promise<ProjectOverview> => {
    const row = await projects.getReady(name.parse(req.params).name);
    const [overview, viewer, latest] = await Promise.all([
      stats.overview(row), backupViewer(deps.backups.service), deps.backups.repo.listForProject(row.id, OVERVIEW_BACKUPS),
    ]);
    return { ...overview, backups: latest.map(viewer.view) };
  });

  app.post('/api/projects/:name/reveal-password', guard, async (req): Promise<PasswordResponse> => {
    const { via } = revealBody.parse(req.body);
    return { password: await projects.revealPassword(name.parse(req.params).name, via, { ip: req.ip }) };
  });

  app.post('/api/projects/:name/reset-password', guard, async (req): Promise<PasswordResponse> => {
    return { password: await projects.resetPassword(name.parse(req.params).name, { ip: req.ip }) };
  });

  app.patch('/api/projects/:name', guard, async (req): Promise<ProjectDetail> => {
    const row = await projects.update(name.parse(req.params).name, z.object({}).passthrough().parse(req.body), { ip: req.ip });
    return detail(row);
  });

  app.delete('/api/projects/:name', guard, async (req, reply) => {
    const { confirmName, skipBackup } = deleteBody.parse(req.body);
    await projects.remove(name.parse(req.params).name, confirmName, { ip: req.ip }, { skipBackup: skipBackup === true });
    return reply.code(204).send();
  });

  app.get('/api/audit', guard, async (req): Promise<AuditPage> => {
    const { before, limit } = auditQuery.parse(req.query);
    const { rows } = await deps.meta.query<{ id: string; at: Date; action: string; target: string | null; ip: string | null; detail: Record<string, unknown> | null }>(
      'select id, at, action, target, ip, detail from audit_log where ($1::bigint is null or id < $1) order by id desc limit $2',
      [before ?? null, limit],
    );
    const entries: AuditEntry[] = rows.map((r) => ({
      id: Number(r.id), at: r.at.toISOString(), action: r.action, target: r.target, ip: r.ip, detail: r.detail,
    }));
    return { entries, nextBefore: entries.length === limit ? entries[entries.length - 1]!.id : null };
  });
}
