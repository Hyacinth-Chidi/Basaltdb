import type pg from 'pg';
import { z } from 'zod';
import type { CreateProjectRequest, LimitedReason, UpdateProjectRequest } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { JobQueue } from '../backups/queue.js';
import type { BackupRepo } from '../backups/repo.js';
import { BackupFailed, type BackupService } from '../backups/service.js';
import type { BackupSettings } from '../backups/settings.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { HbaLogger, HbaManager } from '../hba/manager.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { isManaged } from '../servers/ref.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
import type { Adoption } from './adopt.js';
import { validateProjectName } from './names.js';
import { pgAdmin as realPgAdmin, type PgAdmin } from './pg-admin.js';
import type { ProjectRepo, ProjectRow } from './repo.js';
import { generateProjectPassword, scramVerifier } from './secrets.js';

export interface ProjectServiceOptions {
  repo: ProjectRepo;
  settings: SettingsRepo;
  pools: AdminPools;
  hba: HbaManager;
  meta: pg.Pool;
  config: Config;
  registry: ServerRegistry;
  logger?: HbaLogger;
  /** Source of the default retention for new projects (14 days when absent). */
  backupSettings?: BackupSettings;
  /** Pre-delete backups. Without it, delete takes no backup (and audits none). */
  backups?: { service: Pick<BackupService, 'backupProject'>; queue: Pick<JobQueue, 'busy'>; repo: Pick<BackupRepo, 'orphanProject'> };
  /** Projects on connected servers. Without it there are none. */
  adoption?: Pick<Adoption, 'refreshLimited'>;
  /** Whether a restore over the project hasn't been finished or undone yet (an interrupted one included). */
  replacing?: (projectId: number) => Promise<boolean>;
  /** Overridable so tests can replace a single admin function. */
  pgAdmin?: PgAdmin;
  /** Delay of the second cut-off pass, from authentication_timeout in seconds. Default: that plus 2 s. */
  recheckDelayMs?: (authTimeoutSec: number) => number;
}

const updateSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  connectionLimit: z.number().int().min(1).max(500).optional(),
  editorTimeoutSeconds: z.number().int().min(1).max(600).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  internetAccess: z.boolean().optional(),
  backupsEnabled: z.boolean().optional(),
});
const viaSchema = z.enum(['show', 'copy']);

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const DAY_MS = 86_400_000;

const LIMITED: Record<LimitedReason, string> = {
  superuser: 'is a superuser on that server',
  basalt_admin: 'is the login Basaltdb itself uses on that server',
  shared: 'is used for other databases too',
};

/** The comment on a project's role that tells recovery the role (and the database it owns) is Basalt's. */
const projectMarker = (id: number): string => `basalt:project:${id}`;

export class ProjectService {
  private readonly o: ProjectServiceOptions;
  private readonly admin: PgAdmin;
  private readonly logger: HbaLogger;
  private readonly recheckDelayMs: (authTimeoutSec: number) => number;
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(opts: ProjectServiceOptions) {
    this.o = opts;
    this.admin = opts.pgAdmin ?? realPgAdmin;
    this.recheckDelayMs = opts.recheckDelayMs ?? ((s) => (s + 2) * 1000);
    this.logger = opts.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
  }

  async listReady(): Promise<ProjectRow[]> {
    return this.o.repo.listReady();
  }

  /** The ready project, or a 404 AppError. */
  async getReady(name: string): Promise<ProjectRow> {
    return this.ready(name);
  }

  async countByServer(): Promise<Map<number, number>> {
    return this.o.repo.countByServer();
  }

  async create(req: CreateProjectRequest, ctx: { ip: string }): Promise<{ project: ProjectRow; password: string }> {
    const made = await this.make(req);
    await audit(this.o.meta, {
      action: 'project.created', target: req.name, ip: ctx.ip,
      detail: { majorVersion: req.majorVersion, internetAccess: req.internetAccess },
    });
    return made;
  }

  /**
   * The project a restore into new loads into (RestoreService): create's checks, role, marker, row and default limits,
   * with internet access off and backups on, and no audit row (the restore's own rows record it). `rollback` is
   * dropRestored.
   */
  async createForRestore(p: { name: string; majorVersion: number }): Promise<{ project: ProjectRow; password: string; rollback(): Promise<void> }> {
    const made = await this.make({ name: p.name, majorVersion: p.majorVersion, internetAccess: false, backupsEnabled: true });
    return { ...made, rollback: () => this.dropRestored(made.project) };
  }

  /**
   * create's undo, for a project a restore into new made (its rollback, and startup recovery's): the role and database
   * carrying the project's marker are dropped, then the row.
   */
  async dropRestored(project: ProjectRow): Promise<void> {
    await this.admin.dropOwnedProject(this.o.pools.get(project.server), {
      db: project.dbName, role: project.roleName, marker: projectMarker(project.id),
    });
    await this.o.repo.delete(project.id);
  }

  /** Checks, reserves the name, creates the role and database, and marks the row ready; a failure undoes itself. */
  private async make(req: CreateProjectRequest): Promise<{ project: ProjectRow; password: string }> {
    const { repo, settings, pools, hba, registry } = this.o;
    const checked = validateProjectName(req.name);
    if (!checked.ok) throw new AppError(400, 'name_invalid', checked.message);
    const { dbName } = checked;
    const major = req.majorVersion;
    const unavailable = new AppError(409, 'version_unavailable', `Postgres ${major} isn’t running right now.`);

    const server = await registry.managedServer(major);
    if (!server) throw unavailable;
    const pool = pools.get(major);
    try {
      await pool.query('select 1');
    } catch {
      throw unavailable;
    }

    const defaults = await settings.getDefaults();
    const retentionDays = (await this.o.backupSettings?.getSchedule())?.defaultRetentionDays ?? 14;
    // The row reserves the name before anything is created on the server.
    const row = await repo.insertCreating({
      name: req.name, displayName: req.name, serverId: server.id, dbName, roleName: dbName,
      internetAccess: req.internetAccess, backupsEnabled: req.backupsEnabled,
      connectionLimit: defaults.connectionLimit, editorTimeoutSeconds: defaults.editorTimeoutSeconds, retentionDays,
    });

    // Outside the rollback below: a database or role that was already there is not ours to drop.
    let taken: boolean;
    try {
      taken = await this.admin.dbOrRoleExists(pool, dbName, dbName);
    } catch (e) {
      await repo.delete(row.id).catch((de: unknown) => {
        this.logger.error(`Could not delete the reserved row for “${req.name}”: ${reason(de)}`);
      });
      throw new AppError(500, 'create_failed', `Couldn’t create the project: ${reason(e)}`);
    }
    if (taken) {
      await repo.delete(row.id).catch((de: unknown) => {
        this.logger.error(`Could not delete the reserved row for “${req.name}”: ${reason(de)}`);
      });
      throw new AppError(409, 'name_taken', `A database or user named ${dbName} already exists on Postgres ${major}.`);
    }

    const password = generateProjectPassword();
    const marker = projectMarker(row.id);
    try {
      await this.admin.createRoleAndDatabase(pool, {
        db: dbName, role: dbName, verifier: scramVerifier(password), connectionLimit: defaults.connectionLimit, marker,
      });
      await repo.markReady(row.id, password);
      if (req.internetAccess) await hba.sync(major);
    } catch (e) {
      // Undo only what carries our marker. If the undo fails the row stays `creating`, so startup recovery finishes it.
      let undone = false;
      try {
        await this.admin.dropOwnedProject(pool, { db: dbName, role: dbName, marker });
        undone = true;
      } catch (ue) {
        this.logger.error(`Could not undo the failed creation of “${req.name}”; leaving it for startup recovery: ${reason(ue)}`);
      }
      if (undone) {
        await repo.delete(row.id).catch((de: unknown) => {
          this.logger.error(`Could not delete the row of failed project “${req.name}”: ${reason(de)}`);
        });
        if (req.internetAccess) {
          await hba.sync(major).catch((he: unknown) => {
            this.logger.error(`Could not refresh pg_hba after the failed creation of “${req.name}”: ${reason(he)}`);
          });
        }
      }
      throw new AppError(500, 'create_failed', `Couldn’t create the project: ${reason(e)}`);
    }
    const project = await repo.getReady(req.name);
    return { project: project!, password };
  }

  async remove(name: string, confirmName: string, ctx: { ip: string }, opts: { skipBackup?: boolean } = {}): Promise<void> {
    const { repo, pools, hba, meta, backups } = this.o;
    const project = await repo.getReady(name);
    if (!project) throw new AppError(404, 'not_found', 'No such project.');
    if (confirmName !== name) throw new AppError(400, 'confirm_mismatch', 'Type the project name to confirm.');
    if (backups?.queue.busy(project.name)) {
      throw new AppError(409, 'busy', `A backup or restore of ${name} is running. Try again when it has finished.`);
    }
    if (project.source === 'adopted') return this.forget(project, ctx);
    const pool = pools.get(project.server);
    try {
      await pool.query('select 1');
    } catch {
      throw new AppError(409, 'version_unavailable', `Postgres ${project.majorVersion} isn’t running right now.`);
    }
    const detail = backups ? { backup: opts.skipBackup ? 'skipped' : 'taken' } : undefined;
    if (backups && !opts.skipBackup) {
      try {
        await backups.service.backupProject(project, 'pre-delete');
      } catch (e) {
        if (e instanceof AppError && e.code === 'busy') throw e;
        const message = e instanceof BackupFailed ? (e.backup.error ?? e.message) : reason(e);
        throw new AppError(502, 'backup_failed', `Couldn’t back up ${name} before deleting it, so nothing was deleted: ${message}`);
      }
    }
    await repo.setStatus(project.id, 'deleting');
    try {
      await this.admin.dropRoleAndDatabase(pool, { db: project.dbName, role: project.roleName });
    } catch (e) {
      const stillThere = await this.admin.databaseExists(pool, project.dbName).then((x) => x, () => null);
      if (stillThere === true) {
        await repo.setStatus(project.id, 'ready').catch((se: unknown) => {
          this.logger.error(`Could not put “${name}” back to ready after a failed delete: ${reason(se)}`);
        });
      } else {
        this.logger.error(`Delete of “${name}” stopped part-way; it stays in “deleting” for startup recovery: ${reason(e)}`);
        // The database is gone (or we can't tell): record the deletion, leave the row for recovery.
        if (stillThere === false) await audit(meta, { action: 'project.deleted', target: name, ip: ctx.ip, ...(detail && { detail }) }).catch(() => {});
      }
      throw new AppError(500, 'delete_failed', `Couldn’t delete the project: ${reason(e)}`);
    }
    try {
      // Before the row goes (the FK then detaches the backups): they keep a valid expiry.
      await backups?.repo.orphanProject(project.id, new Date(Date.now() + project.retentionDays * DAY_MS));
      await audit(meta, { action: 'project.deleted', target: name, ip: ctx.ip, ...(detail && { detail }) });
      if (project.internetAccess) await hba.sync(project.majorVersion);
      await repo.delete(project.id);
    } catch (e) {
      this.logger.error(`Delete of “${name}” stopped after the database was dropped; it stays in “deleting” for startup recovery: ${reason(e)}`);
      throw new AppError(500, 'delete_failed', `Couldn’t delete the project: ${reason(e)}`);
    }
  }

  /**
   * remove() for an adopted project: Basalt forgets it. Its database, users and data stay as they are, on a server that
   * may be off; its backups expire after its retention, as a deleted project's do.
   */
  private async forget(project: ProjectRow, ctx: { ip: string }): Promise<void> {
    const { repo, meta, backups } = this.o;
    // The database may be away under a restore's temporary name, which only the project's row leads back to.
    if (await this.o.replacing?.(project.id)) {
      throw new AppError(409, 'busy', `A restore of ${project.name} stopped partway and is being put right. Try again in a few minutes.`);
    }
    await backups?.repo.orphanProject(project.id, new Date(Date.now() + project.retentionDays * DAY_MS));
    await repo.delete(project.id);
    await audit(meta, { action: 'project.removed', target: project.name, ip: ctx.ip, detail: { server: project.serverName, database: project.dbName } });
  }

  /** Refuses to change a login that others depend on; looked up now, not only when the database was adopted. */
  private async refuseLimited(project: ProjectRow, what: string): Promise<void> {
    if (project.source !== 'adopted') return;
    let why: LimitedReason | null;
    try {
      why = this.o.adoption ? await this.o.adoption.refreshLimited(project) : project.limitedReason;
    } catch (e) {
      throw new AppError(409, 'unreachable', `Couldn’t check who else uses ${project.roleName}: ${reason(e)}`);
    }
    if (why !== null) {
      throw new AppError(409, 'limited', `${project.roleName} ${LIMITED[why]}, so Basaltdb won’t change its ${what}: that would reach more than ${project.name}.`);
    }
  }

  private async ready(name: string): Promise<ProjectRow> {
    const project = await this.o.repo.getReady(name);
    if (!project) throw new AppError(404, 'not_found', 'No such project.');
    return project;
  }

  async revealPassword(name: string, via: 'show' | 'copy', ctx: { ip: string }): Promise<string> {
    const checkedVia = viaSchema.parse(via);
    const project = await this.ready(name);
    const password = await this.o.repo.getPassword(project.id);
    if (password === null) throw new AppError(404, 'not_found', 'This project has no stored password.');
    await audit(this.o.meta, { action: 'project.password_revealed', target: name, ip: ctx.ip, detail: { via: checkedVia } });
    return password;
  }

  async resetPassword(name: string, ctx: { ip: string }): Promise<string> {
    const project = await this.ready(name);
    await this.refuseLimited(project, 'password');
    const password = generateProjectPassword();
    try {
      await this.admin.setRolePassword(this.o.pools.get(project.server), { role: project.roleName, verifier: scramVerifier(password) });
    } catch (e) {
      throw new AppError(500, 'update_failed', `Couldn’t reset the password: ${reason(e)}`);
    }
    try {
      await this.o.repo.setPassword(project.id, password);
    } catch (e) {
      // The role already has the new password but it is not stored; another reset recovers.
      this.logger.error(`Password of “${name}” was changed on Postgres but could not be stored; reset it again: ${reason(e)}`);
      throw e;
    }
    await audit(this.o.meta, { action: 'project.password_reset', target: name, ip: ctx.ip });
    return password;
  }

  async update(name: string, req: UpdateProjectRequest, ctx: { ip: string }): Promise<ProjectRow> {
    const patch = updateSchema.parse(req);
    const { repo, pools, hba, meta } = this.o;
    const project = await this.ready(name);
    const current: Record<keyof UpdateProjectRequest, unknown> = {
      displayName: project.displayName, connectionLimit: project.connectionLimit, editorTimeoutSeconds: project.editorTimeoutSeconds,
      internetAccess: project.internetAccess, backupsEnabled: project.backupsEnabled, retentionDays: project.retentionDays,
    };
    const changed = (Object.keys(patch) as Array<keyof UpdateProjectRequest>).filter((k) => patch[k] !== undefined && patch[k] !== current[k]);
    const { internetAccess, ...rest } = patch;
    if (internetAccess === true && !isManaged(project.server)) {
      throw new AppError(409, 'not_managed', `${project.serverName} isn’t Basaltdb’s own server, so who can reach it is set up there.`);
    }
    const wantsOff = internetAccess === false && isManaged(project.server);
    if (changed.length === 0) {
      // Turning internet off again is a retry of a missed cut-off: it is idempotent and writes no audit row.
      if (wantsOff) {
        await this.cutOff(project);
        this.scheduleRecheck(project);
      }
      return project;
    }
    const internetChanged = changed.includes('internetAccess');
    const otherFields = changed.filter((k) => k !== 'internetAccess');
    const auditUpdated = () => audit(meta, { action: 'project.updated', target: name, ip: ctx.ip, detail: { fields: otherFields } });

    if (changed.includes('connectionLimit')) {
      // A replace pauses the role through its connection limit and puts the old one back at the end.
      if (this.o.backups?.queue.busy(name)) {
        throw new AppError(409, 'busy', `A backup or restore of ${name} is running. Change its connection limit when that has finished.`);
      }
      await this.refuseLimited(project, 'connection limit');
      try {
        await this.admin.setConnectionLimit(pools.get(project.server), { role: project.roleName, limit: patch.connectionLimit! });
      } catch (e) {
        throw new AppError(500, 'update_failed', `Couldn’t update the project: ${reason(e)}`);
      }
    }
    let row = otherFields.length > 0 ? await repo.update(project.id, rest) : project;
    if (internetChanged) {
      row = await repo.update(project.id, { internetAccess });
      try {
        await hba.sync(project.majorVersion);
      } catch (e) {
        await repo.update(project.id, { internetAccess: project.internetAccess }).catch((re: unknown) => {
          this.logger.error(`Could not revert internet access of “${name}” after a failed pg_hba sync: ${reason(re)}`);
        });
        // The failed sync may have left (or loaded) other rules than the row now says: render the file from the row again.
        await hba.sync(project.majorVersion).catch((se: unknown) => {
          this.logger.error(`Could not refresh pg_hba after reverting internet access of “${name}”: ${reason(se)}`);
        });
        if (otherFields.length > 0) await auditUpdated();
        throw e;
      }
    }
    // Before any audit write: a failing audit must not leave outside sessions open.
    let cutOffError: unknown = null;
    if (wantsOff) {
      try {
        await this.cutOff(project);
      } catch (e) {
        cutOffError = e;
      }
      this.scheduleRecheck(project);
    }
    if (internetChanged) {
      await audit(meta, { action: internetAccess ? 'project.internet_on' : 'project.internet_off', target: name, ip: ctx.ip });
    }
    if (otherFields.length > 0) await auditUpdated();
    if (cutOffError) throw cutOffError;
    return row;
  }

  /** Ends the project's sessions from outside dokploy-network. Runs only where the network is known (not in dev). */
  private async cutOff(project: ProjectRow): Promise<void> {
    const { pools, config } = this.o;
    if (!config.netSubnet || !config.netGateway) return;
    try {
      await this.admin.terminateOutsideSessions(pools.get(project.server), {
        role: project.roleName, subnet: config.netSubnet, gateway: config.netGateway,
      });
    } catch (e) {
      this.logger.error(`Internet access of “${project.name}” is off, but its open outside sessions could not be ended: ${reason(e)}`);
      throw new AppError(500, 'update_failed', `Internet access is off, but open outside connections could not be ended; turn it off again to retry: ${reason(e)}`);
    }
  }

  /**
   * A backend that started authenticating before pg_hba was reloaded has no user in pg_stat_activity yet and escapes the
   * cut-off; once authentication_timeout has passed it is either visible or gone, so run the cut-off once more.
   */
  private scheduleRecheck(project: ProjectRow): void {
    const { pools, config, repo } = this.o;
    if (this.closed || !config.netSubnet || !config.netGateway) return;
    void (async () => {
      let seconds = 60;
      try {
        const { rows } = await pools.get(project.server).query<{ s: number }>(
          "select setting::int as s from pg_settings where name = 'authentication_timeout'",
        );
        if (rows[0]) seconds = rows[0].s;
      } catch { /* keep the default */ }
      if (this.closed) return;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void (async () => {
          try {
            const now = await repo.getReady(project.name);
            if (!now || now.id !== project.id || now.internetAccess) return;
            await this.cutOff(now);
          } catch (e) {
            this.logger.error(`Second cut-off of outside sessions for “${project.name}” failed: ${reason(e)}`);
          }
        })();
      }, this.recheckDelayMs(seconds));
      timer.unref();
      this.timers.add(timer);
    })();
  }

  /** Cancels pending re-checks (shutdown). */
  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** Finishes what a crash left behind: drops the objects and the row of every project stuck in creating or deleting. */
  async recoverInterrupted(): Promise<void> {
    const { repo, pools, hba } = this.o;
    for (const p of await repo.listInterrupted()) {
      try {
        const pool = pools.get(p.server);
        const done = await this.admin.dropOwnedProject(pool, { db: p.dbName, role: p.roleName, marker: projectMarker(p.id) });
        if (!done.droppedRole && !done.droppedDb && await this.admin.dbOrRoleExists(pool, p.dbName, p.roleName)) {
          this.logger.warn(`Left “${p.dbName}” untouched on Postgres ${p.majorVersion}: Basaltdb didn’t create it`);
        }
        if (p.internetAccess) await hba.sync(p.majorVersion);
        // As remove() does before the row goes: a deleted project's backups expire after its retention.
        if (p.status === 'deleting') {
          await this.o.backups?.repo.orphanProject(p.id, new Date(Date.now() + p.retentionDays * DAY_MS));
        }
        await repo.delete(p.id);
        this.logger.warn(`Removed interrupted project “${p.name}” (was ${p.status}) from Postgres ${p.majorVersion}`);
      } catch (e) {
        this.logger.error(`Could not clean up interrupted project “${p.name}”: ${reason(e)}`);
      }
    }
  }
}
