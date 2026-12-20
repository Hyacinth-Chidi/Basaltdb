import type pg from 'pg';

/** Appends an audit row. Callers must never pass secrets in `detail`. */
export async function audit(
  pool: pg.Pool,
  e: { action: string; target?: string; ip?: string; detail?: Record<string, unknown> },
): Promise<void> {
  await pool.query('insert into audit_log (action, target, ip, detail) values ($1, $2, $3, $4)', [
    e.action,
    e.target ?? null,
    e.ip ?? null,
    e.detail === undefined ? null : JSON.stringify(e.detail),
  ]);
}
