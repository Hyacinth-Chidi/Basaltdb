import type pg from 'pg';
import { z } from 'zod';
import type { CreateProjectRequest, UpdateProjectRequest } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { HbaLogger, HbaManager } from '../hba/manager.js';
import type { AdminPools } from '../servers/admin-pools.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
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
  /** Overridable so tests can replace a single admin function. */
  pgAdmin?: PgAdmin;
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

export class ProjectService {
  private readonly o: ProjectServiceOptions;
  private readonly admin: PgAdmin;
  private readonly logger: HbaLogger;

  constructor(opts: ProjectServiceOptions) {
    this.o = opts;
    this.admin = opts.pgAdmin ?? realPgAdmin;
    this.logger = opts.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
  }

  async create(req: CreateProjectRequest, ctx: { ip: string }): Promise<{ project: ProjectRow; password: string }> {
    const { repo, settings, pools, hba, meta, registry } = this.o;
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
    // The row reserves the name before anything is created on the server.
    const row = await repo.insertCreating({
      name: req.name, displayName: req.name, serverId: server.id, dbName, roleName: dbName,
      internetAccess: req.internetAccess, backupsEnabled: req.backupsEnabled,
      connectionLimit: defaults.connectionLimit, editorTimeoutSeconds: defaults.editorTimeoutSeconds,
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
    const marker = `basalt:project:${row.id}`;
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
    await audit(meta, {
      action: 'project.created', target: req.name, ip: ctx.ip,
      detail: { majorVersion: major, internetAccess: req.internetAccess },
    });
    const project = await repo.getReady(req.name);
    return { project: project!, password };
  }

  async remove(name: string, confirmName: string, ctx: { ip: string }): Promise<void> {
    const { repo, pools, hba, meta } = this.o;
    const project = await repo.getReady(name);
    if (!project) throw new AppError(404, 'not_found', 'No such project.');
    if (confirmName !== name) throw new AppError(400, 'confirm_mismatch', 'Type the project name to confirm.');
    const pool = pools.get(project.majorVersion);
    try {
      await pool.query('select 1');
    } catch {
      throw new AppError(409, 'version_unavailable', `Postgres ${project.majorVersion} isn’t running right now.`);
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
        if (stillThere === false) await audit(meta, { action: 'project.deleted', target: name, ip: ctx.ip }).catch(() => {});
      }
      throw new AppError(500, 'delete_failed', `Couldn’t delete the project: ${reason(e)}`);
    }
    try {
      await audit(meta, { action: 'project.deleted', target: name, ip: ctx.ip });
      if (project.internetAccess) await hba.sync(project.majorVersion);
      await repo.delete(project.id);
    } catch (e) {
      this.logger.error(`Delete of “${name}” stopped after the database was dropped; it stays in “deleting” for startup recovery: ${reason(e)}`);
      throw new AppError(500, 'delete_failed', `Couldn’t delete the project: ${reason(e)}`);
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
    const password = generateProjectPassword();
    try {
      await this.admin.setRolePassword(this.o.pools.get(project.majorVersion), { role: project.roleName, verifier: scramVerifier(password) });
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
    const { repo, pools, hba, meta, config } = this.o;
    const project = await this.ready(name);
    const current: Record<keyof UpdateProjectRequest, unknown> = {
      displayName: project.displayName, connectionLimit: project.connectionLimit, editorTimeoutSeconds: project.editorTimeoutSeconds,
      internetAccess: project.internetAccess, backupsEnabled: project.backupsEnabled, retentionDays: project.retentionDays,
    };
    const changed = (Object.keys(patch) as Array<keyof UpdateProjectRequest>).filter((k) => patch[k] !== undefined && patch[k] !== current[k]);
    if (changed.length === 0) return project;
    const internetChanged = changed.includes('internetAccess');
    const otherFields = changed.filter((k) => k !== 'internetAccess');
    const { internetAccess, ...rest } = patch;
    const auditUpdated = () => audit(meta, { action: 'project.updated', target: name, ip: ctx.ip, detail: { fields: otherFields } });

    if (changed.includes('connectionLimit')) {
      try {
        await this.admin.setConnectionLimit(pools.get(project.majorVersion), { role: project.roleName, limit: patch.connectionLimit! });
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
        if (otherFields.length > 0) await auditUpdated();
        throw e;
      }
      await audit(meta, { action: internetAccess ? 'project.internet_on' : 'project.internet_off', target: name, ip: ctx.ip });
    }
    if (otherFields.length > 0) await auditUpdated();

    if (internetChanged && !internetAccess && config.netSubnet && config.netGateway) {
      try {
        await this.admin.terminateOutsideSessions(pools.get(project.majorVersion), {
          role: project.roleName, subnet: config.netSubnet, gateway: config.netGateway,
        });
      } catch (e) {
        this.logger.error(`Internet access of “${name}” is off, but its open outside sessions could not be ended: ${reason(e)}`);
        throw new AppError(500, 'update_failed', `Internet access is off, but open outside connections could not be ended: ${reason(e)}`);
      }
    }
    return row;
  }

  /** Finishes what a crash left behind: drops the objects and the row of every project stuck in creating or deleting. */
  async recoverInterrupted(): Promise<void> {
    const { repo, pools, hba } = this.o;
    for (const p of await repo.listInterrupted()) {
      try {
        const pool = pools.get(p.majorVersion);
        const done = await this.admin.dropOwnedProject(pool, { db: p.dbName, role: p.roleName, marker: `basalt:project:${p.id}` });
        if (!done.droppedRole && !done.droppedDb && await this.admin.dbOrRoleExists(pool, p.dbName, p.roleName)) {
          this.logger.warn(`Left “${p.dbName}” untouched on Postgres ${p.majorVersion}: Basalt didn’t create it`);
        }
        if (p.internetAccess) await hba.sync(p.majorVersion);
        await repo.delete(p.id);
        this.logger.warn(`Removed interrupted project “${p.name}” (was ${p.status}) from Postgres ${p.majorVersion}`);
      } catch (e) {
        this.logger.error(`Could not clean up interrupted project “${p.name}”: ${reason(e)}`);
      }
    }
  }
}
