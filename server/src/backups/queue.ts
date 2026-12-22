import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { Config } from '../config.js';
import type { HbaLogger } from '../hba/manager.js';

/** The session advisory lock every backup or restore job holds on the primary's `postgres` database. */
export const JOB_LOCK = 7351001;
const RETRY_MS = 5000;

/** A new, connected basalt_admin session on the primary's `postgres` database. */
export function primaryClient(config: Config): () => Promise<pg.Client> {
  return async () => {
    const ep = config.pgEndpoints[config.pgPrimaryVersion]!;
    const client = new pg.Client({
      host: ep.host, port: ep.port, user: config.pgAdminUser, password: config.pgAdminPassword, database: 'postgres',
      connectionTimeoutMillis: 5000, application_name: 'basalt-jobs',
    });
    // Without a listener, an idle-connection error would crash the process; the queue logs it.
    client.on('error', () => {});
    await client.connect();
    return client;
  };
}

/**
 * Runs backup and restore jobs one at a time, in the order they were given. Each job holds the job advisory lock on
 * a session of its own (never one from AdminPools), so another process (disaster recovery) and this one never run
 * jobs at once; while another process holds it, the job waits, trying again every 5 s.
 */
export class JobQueue {
  private tail: Promise<unknown> = Promise.resolve();
  /** Jobs queued or running, by project. */
  private readonly pending = new Map<string, number>();
  private readonly retryMs: number;

  constructor(private readonly o: { connectPrimary: () => Promise<pg.Client>; logger: HbaLogger; retryMs?: number }) {
    this.retryMs = o.retryMs ?? RETRY_MS;
  }

  /** A job for this project is queued or running. */
  busy(projectKey: string): boolean {
    return (this.pending.get(projectKey) ?? 0) > 0;
  }

  /** The project counts as busy from this call on (synchronously), until the job has settled. */
  run<T>(projectKey: string | null, fn: () => Promise<T>): Promise<T> {
    if (projectKey !== null) this.pending.set(projectKey, (this.pending.get(projectKey) ?? 0) + 1);
    const job = this.tail.then(() => this.locked(fn));
    this.tail = job.catch(() => {});
    return job.finally(() => {
      if (projectKey === null) return;
      const n = (this.pending.get(projectKey) ?? 1) - 1;
      if (n > 0) this.pending.set(projectKey, n);
      else this.pending.delete(projectKey);
    });
  }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    const client = await this.o.connectPrimary();
    client.on('error', (e: Error) => this.o.logger.warn(`The job lock's session ended: ${e.message}`));
    try {
      await this.lock(client);
      return await fn();
    } finally {
      // Ending the session releases the lock.
      await client.end().catch(() => {});
    }
  }

  private async lock(client: pg.Client): Promise<void> {
    for (let told = false; ; told = true) {
      const { rows } = await client.query<{ ok: boolean }>('select pg_catalog.pg_try_advisory_lock($1) as ok', [JOB_LOCK]);
      if (rows[0]?.ok === true) return;
      if (!told) this.o.logger.info('Another Basalt process is running a backup or restore job; waiting for it to finish');
      await sleep(this.retryMs);
    }
  }
}
