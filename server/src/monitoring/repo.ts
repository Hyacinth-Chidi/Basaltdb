import type pg from 'pg';
import type { ConnectionPoint, SizePoint } from '@basalt/shared';

/** A chart point covers this long; the sampler asks once a minute. */
export const SLOT_MS = 5 * 60_000;
export const KEEP_DAYS = 30;

export interface Sample { projectId: number; connections: number; sizeBytes: number }

/** The samples behind the Monitoring page, in Basalt's own database. */
export class SampleRepo {
  constructor(private readonly meta: pg.Pool) {}

  /** Adds one round of samples. A project deleted meanwhile is skipped, not an error. */
  async add(at: Date, samples: Sample[]): Promise<void> {
    if (samples.length === 0) return;
    const ids = samples.map((s) => s.projectId);
    const slot = new Date(Math.floor(at.getTime() / SLOT_MS) * SLOT_MS);
    await this.meta.query(
      `insert into connection_sample (project_id, at, samples, total, highest)
       select p.id, $1, 1, s.n, s.n from unnest($2::int[], $3::int[]) as s (id, n) join project p on p.id = s.id
       on conflict (project_id, at) do update set samples = connection_sample.samples + 1,
         total = connection_sample.total + excluded.total, highest = greatest(connection_sample.highest, excluded.highest)`,
      [slot, ids, samples.map((s) => s.connections)],
    );
    await this.meta.query(
      `insert into size_sample (project_id, day, bytes)
       select p.id, ($1::timestamptz at time zone 'UTC')::date, s.bytes from unnest($2::int[], $3::bigint[]) as s (id, bytes) join project p on p.id = s.id
       on conflict (project_id, day) do update set bytes = excluded.bytes`,
      [at, ids, samples.map((s) => String(s.sizeBytes))],
    );
  }

  async purge(now: Date): Promise<void> {
    const before = new Date(now.getTime() - KEEP_DAYS * 86_400_000);
    await this.meta.query('delete from connection_sample where at < $1', [before]);
    await this.meta.query("delete from size_sample where day < ($1::timestamptz at time zone 'UTC')::date", [before]);
  }

  async connections(projectId: number, since: Date): Promise<ConnectionPoint[]> {
    const { rows } = await this.meta.query<{ at: Date; average: number; highest: number }>(
      'select at, total::float8 / samples as average, highest from connection_sample where project_id = $1 and at >= $2 order by at',
      [projectId, since],
    );
    return rows.map((r) => ({ at: r.at.toISOString(), average: Math.round(r.average * 10) / 10, highest: r.highest }));
  }

  async sizes(projectId: number): Promise<SizePoint[]> {
    const { rows } = await this.meta.query<{ day: string; bytes: string }>(
      "select to_char(day, 'YYYY-MM-DD') as day, bytes from size_sample where project_id = $1 order by size_sample.day", [projectId],
    );
    return rows.map((r) => ({ day: r.day, bytes: Number(r.bytes) }));
  }
}
