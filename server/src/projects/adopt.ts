import pg from 'pg';
import type { AdoptableDatabase, AdoptableDatabases, LimitedReason } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { BackupSettings } from '../backups/settings.js';
import { AppError } from '../errors.js';
import type { AdminPools } from '../servers/admin-pools.js';
import type { ConnectedServers } from '../servers/connected.js';
import { limitedReason, listDatabases, listLogins, restoreJobOf } from '../servers/inspect.js';
import { isManaged } from '../servers/ref.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
import { projectLoginMessage } from './login-errors.js';
import { suggestProjectName, validateProjectName } from './names.js';
import type { ProjectRepo, ProjectRow } from './repo.js';

const CONNECT_TIMEOUT_MS = 5000;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** libpq reads such a name as connection settings, so pg_dump could be sent elsewhere (toolArgs refuses it too). */
const unsupportedName = (db: string): boolean => db.includes('=') || /^postgres(ql)?:\/\//i.test(db);

export interface AdoptionOptions {
  meta: pg.Pool; repo: ProjectRepo; pools: AdminPools; connected: ConnectedServers; settings: SettingsRepo; backupSettings: BackupSettings;
}

/** Turns a connected server's databases into projects. Nothing on the server changes. */
export class Adoption {
  constructor(private readonly o: AdoptionOptions) {}

  async list(serverId: number): Promise<AdoptableDatabases> {
    const pool = await this.pool(serverId);
    const { user } = this.o.pools.login({ connectedId: serverId });
    const [found, logins, adopted, projects, restoring] = await Promise.all([
      listDatabases(pool), listLogins(pool), this.o.repo.onServer(serverId), this.o.repo.names(),
      this.o.meta.query<{ id: number }>("select id from restore_job where status = 'running'"),
    ]);
    const running = new Set(restoring.rows.map((r) => r.id));
    const taken = new Set(projects);
    const databases: AdoptableDatabase[] = [];
    for (const d of found) {
      const job = restoreJobOf(d.name);
      if (job !== null && running.has(job)) continue;
      const project = adopted.find((p) => p.dbName === d.name)?.name ?? null;
      const suggestedName = suggestProjectName(d.name, taken);
      if (project === null) taken.add(suggestedName);
      databases.push({
        name: d.name, owner: d.owner, ownerCanLogin: d.ownerCanLogin, sizeBytes: d.sizeBytes, project, suggestedName,
        limitedReason: await limitedReason(pool, { db: d.name, role: d.owner, adminUser: user }),
        problem: job !== null ? 'A copy left over from a restore that couldn’t remove it. Look at it, then drop it by hand.'
          : unsupportedName(d.name) ? 'Basaltdb can’t back up a database whose name contains “=” or looks like a URL. Rename it first.' : null,
      });
    }
    return { databases, logins: logins.map((l) => l.name) };
  }

  async adopt(serverId: number, req: { dbName: string; name: string; roleName: string }, ctx: { ip: string }): Promise<ProjectRow> {
    const checked = validateProjectName(req.name);
    if (!checked.ok) throw new AppError(400, 'name_invalid', checked.message);
    const pool = await this.pool(serverId);
    const { user } = this.o.pools.login({ connectedId: serverId });
    const [found, logins] = await Promise.all([listDatabases(pool), listLogins(pool)]);
    if (restoreJobOf(req.dbName) !== null || !found.some((d) => d.name === req.dbName)) throw new AppError(404, 'not_found', `There’s no database named ${req.dbName} on that server.`);
    if (unsupportedName(req.dbName)) throw new AppError(400, 'db_name_unsupported', 'Basaltdb can’t back up a database whose name contains “=” or looks like a URL.');
    const login = logins.find((l) => l.name === req.roleName);
    if (!login) throw new AppError(400, 'role_invalid', `${req.roleName} can’t log in on that server. Pick the user your app connects as.`);
    const [defaults, schedule, limited] = await Promise.all([
      this.o.settings.getDefaults(), this.o.backupSettings.getSchedule(),
      limitedReason(pool, { db: req.dbName, role: req.roleName, adminUser: user }),
    ]);
    const row = await this.o.repo.insertAdopted({
      name: req.name, serverId, dbName: req.dbName, roleName: req.roleName, connectionLimit: login.connectionLimit,
      editorTimeoutSeconds: defaults.editorTimeoutSeconds, retentionDays: schedule.defaultRetentionDays, limitedReason: limited,
    });
    await audit(this.o.meta, {
      action: 'project.adopted', target: req.name, ip: ctx.ip, detail: { server: row.serverName, database: req.dbName, role: req.roleName },
    });
    return row;
  }

  /** Stores the password the app already uses, once Postgres has accepted it. */
  async enterPassword(project: ProjectRow, password: string, ctx: { ip: string }): Promise<void> {
    if (project.source !== 'adopted') throw new AppError(409, 'not_adopted', 'Basaltdb made this project’s password. Use Reset password to change it.');
    const { endpoint } = this.o.pools.login(project.server);
    const client = new pg.Client({
      host: endpoint.host, port: endpoint.port, user: project.roleName, password, database: project.dbName, connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    client.on('error', () => {});
    try {
      await client.connect();
    } catch (e) {
      if ((e as { code?: unknown }).code === '28P01') {
        throw new AppError(400, 'password_wrong', `Postgres didn’t accept that password for ${project.roleName}.`);
      }
      const known = projectLoginMessage(e, project);
      if (known !== null) throw new AppError(409, 'login_refused', known);
      throw new AppError(503, 'unreachable', `Couldn’t check the password: ${project.serverName} isn’t reachable right now.`);
    } finally {
      await client.end().catch(() => {});
    }
    await this.o.repo.setPassword(project.id, password);
    await audit(this.o.meta, { action: 'project.password_entered', target: project.name, ip: ctx.ip });
  }

  /** Looks again at whether others depend on the project's login, and keeps the answer. A created project never is. */
  async refreshLimited(project: ProjectRow): Promise<LimitedReason | null> {
    if (project.source !== 'adopted' || isManaged(project.server)) return null;
    const { user } = this.o.pools.login(project.server);
    const now = await limitedReason(this.o.pools.get(project.server), { db: project.dbName, role: project.roleName, adminUser: user })
      ?? (await this.o.repo.sharesRole(project) ? 'shared' : null);
    if (now !== project.limitedReason) await this.o.repo.setLimited(project.id, now);
    return now;
  }

  private async pool(serverId: number): Promise<pg.Pool> {
    const { name } = this.o.connected.get(serverId);
    try {
      const pool = this.o.pools.get({ connectedId: serverId });
      await pool.query('select 1');
      return pool;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError(409, 'unreachable', `Couldn’t open “${name}”: ${reason(e)}`);
    }
  }
}
