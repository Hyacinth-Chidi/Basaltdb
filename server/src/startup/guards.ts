import pg from 'pg';
import type { Config } from '../config.js';
import { open, seal } from '../crypto/secretbox.js';

/** A known, operator-fixable startup problem: main prints the message only, no stack. */
export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

const KEY_CHECK_PLAINTEXT = 'basalt-key-check';

const wrongKey = (): StartupError => new StartupError(
  'BASALT_SECRET_KEY does not match the key this install was set up with. Put back the key from your recovery kit in Dokploy (Environment), then deploy again.',
);

/** Whether `key` opens what is already sealed with the install's key (an M1 install's 2FA secret); true if nothing is. */
async function opensExisting(meta: pg.Pool, key: Buffer): Promise<boolean> {
  const admin = await meta.query<{ totp_secret_enc: Buffer }>('select totp_secret_enc from admin_user where id = 1');
  if (admin.rowCount === 0) return true;
  try {
    open(key, admin.rows[0]!.totp_secret_enc);
    return true;
  } catch {
    return false;
  }
}

export async function checkSecretKey(meta: pg.Pool, key: Buffer): Promise<void> {
  const r = await meta.query("select value from setting where key = 'key_check'");
  if (r.rowCount === 0) {
    // An install from before the check value: never seal a key that can't open the secrets already stored.
    if (!(await opensExisting(meta, key))) throw wrongKey();
    const sealed = seal(key, KEY_CHECK_PLAINTEXT).toString('base64');
    await meta.query(
      "insert into setting (key, value) values ('key_check', $1::jsonb) on conflict (key) do nothing",
      [JSON.stringify({ sealed })],
    );
    // A concurrent start may have won the insert; verify against whatever is stored.
    return checkSecretKey(meta, key);
  }
  try {
    if (open(key, Buffer.from(String(r.rows[0].value.sealed), 'base64')) === KEY_CHECK_PLAINTEXT) return;
  } catch {
    // fall through to the error below
  }
  throw wrongKey();
}

export async function checkPrimaryVersion(config: Config): Promise<void> {
  const has = async (major: number): Promise<boolean> => {
    const endpoint = config.pgEndpoints[major];
    if (!endpoint) return false;
    const client = new pg.Client({
      host: endpoint.host, port: endpoint.port, user: config.pgAdminUser, password: config.pgAdminPassword,
      database: 'postgres', connectionTimeoutMillis: 5_000,
    });
    client.on('error', () => {});
    try {
      await client.connect();
      const r = await client.query('select 1 from pg_database where datname = $1', [config.metaDatabase]);
      return (r.rowCount ?? 0) > 0;
    } catch {
      return false; // unreachable servers are skipped
    } finally {
      await client.end().catch(() => {});
    }
  };
  if (await has(config.pgPrimaryVersion)) return;
  for (const major of config.pgVersions) {
    if (major === config.pgPrimaryVersion) continue;
    if (await has(major)) {
      throw new StartupError(
        `The basalt database is on Postgres ${major}, but BASALT_PG_PRIMARY_VERSION is ${config.pgPrimaryVersion}. Set BASALT_PG_PRIMARY_VERSION=${major} in Dokploy (Environment), then deploy again.`,
      );
    }
  }
}

const andList = (xs: string[]): string => (xs.length === 1 ? xs[0]! : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)!}`);

/**
 * Spec §8.11: a Postgres version can be turned off only when it has no projects. Refuses to start while a managed
 * version left out of BASALT_PG_VERSIONS still has projects (of any status): their apps would lose their database.
 */
export async function checkRemovedVersions(meta: pg.Pool, config: Config): Promise<void> {
  const { rows } = await meta.query<{ major: number; n: string }>(
    `select s.major_version as major, count(*) as n
     from project p join server s on s.id = p.server_id
     where s.kind = 'managed' and not (s.major_version = any($1::int[]))
     group by s.major_version order by s.major_version`,
    [config.pgVersions],
  );
  if (rows.length === 0) return;
  const majors = rows.map((r) => String(r.major));
  const counts = rows.map((r) => `Postgres ${r.major} still has ${Number(r.n)} ${Number(r.n) === 1 ? 'project' : 'projects'}`);
  throw new StartupError(
    `${andList(counts)}, but BASALT_PG_VERSIONS doesn’t list ${rows.length === 1 ? 'it' : 'them'}. ` +
    `Add ${andList(majors)} back to BASALT_PG_VERSIONS (and ${andList(majors.map((m) => `pg${m}`))} to COMPOSE_PROFILES) in Dokploy (Environment), then deploy again. ` +
    'A version can be turned off only when it has no projects (including unfinished creates or deletes).',
  );
}

/** The setting restore-from-storage keeps while a recovery is partway (ruling R25). */
export const DR_IN_PROGRESS_KEY = 'dr_in_progress';

/**
 * Ruling R25: while a disaster recovery is partway, projects may have no role or database yet; the dashboard waits
 * until restore-from-storage has finished.
 */
export async function checkNoRecoveryInProgress(meta: pg.Pool): Promise<void> {
  const r = await meta.query('select 1 from setting where key = $1', [DR_IN_PROGRESS_KEY]);
  if ((r.rowCount ?? 0) > 0) throw new RecoveryInProgress('A disaster recovery is still in progress: run restore-from-storage again to finish.');
}

/** checkNoRecoveryInProgress's refusal: the one a start waits out (startWhenRecovered) rather than exits on. */
export class RecoveryInProgress extends StartupError {}
