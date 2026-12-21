import { AppError } from '../errors.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { renderInternetRules } from './render.js';
import { HbaNotReadyError, type HbaStore } from './store.js';

export interface HbaLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

type InternetProject = { dbName: string; roleName: string };

export interface HbaManagerOptions {
  store: HbaStore | null;
  pools: AdminPools;
  listInternetProjects: (major: number) => Promise<InternetProject[]>;
  logger: HbaLogger;
  render?: (projects: InternetProject[]) => string;
}

/** Writes the internet pg_hba rules, has the server validate them, and reloads; restores the old file on a rejection. */
export class HbaManager {
  private readonly store: HbaStore | null;
  private readonly pools: AdminPools;
  private readonly list: HbaManagerOptions['listInternetProjects'];
  private readonly logger: HbaLogger;
  private readonly render: (projects: InternetProject[]) => string;
  private readonly chains = new Map<number, Promise<unknown>>();
  private readonly synced = new Set<number>();

  constructor(opts: HbaManagerOptions) {
    this.store = opts.store;
    this.pools = opts.pools;
    this.list = opts.listInternetProjects;
    this.logger = opts.logger;
    this.render = opts.render ?? renderInternetRules;
    if (!this.store) this.logger.info('pg_hba is not managed here (BASALT_HBA_DIR unset)');
  }

  /** Runs `fn` after every earlier job for the same major has settled. */
  private serialised<T>(major: number, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(major) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this.chains.set(major, tail);
    void tail.then(() => {
      if (this.chains.get(major) === tail) this.chains.delete(major);
    });
    return run;
  }

  sync(major: number): Promise<void> {
    const store = this.store;
    if (!store) return Promise.resolve();
    return this.serialised(major, async () => {
      const content = this.render(await this.list(major));
      const prev = await store.read(major);
      const pool = this.pools.get(major);
      try {
        await store.write(major, content);
        const { rows } = await pool.query<{ file_name: string; line_number: number; error: string }>(
          'select file_name, line_number, error from pg_hba_file_rules where error is not null',
        );
        if (rows.length > 0) {
          throw new AppError(500, 'hba_failed', `Postgres ${major} rejected the generated access rules: ${rows[0]!.error}`);
        }
      } catch (e) {
        // An unvalidated file must not stay on the volume: a malformed pg_hba stops Postgres from restarting.
        await store.write(major, prev ?? renderInternetRules([])).catch((restoreErr: unknown) => {
          this.logger.error(
            `Could not restore the previous pg_hba internet rules for Postgres ${major} (basalt/internet.conf); ` +
            `the file may be invalid and must be fixed by hand: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          );
        });
        throw e;
      }
      await pool.query('select pg_reload_conf()');
    });
  }

  /** Syncs once per process per server; a failed sync (or a server that is not up yet) is retried on the next call. */
  async ensureSynced(major: number): Promise<void> {
    if (!this.store || this.synced.has(major)) return;
    try {
      await this.sync(major);
    } catch (e) {
      if (e instanceof HbaNotReadyError) {
        this.logger.warn(`${e.message}; will retry when the server is online`);
        return;
      }
      throw e;
    }
    this.synced.add(major);
  }
}
