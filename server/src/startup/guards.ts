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

export async function checkSecretKey(meta: pg.Pool, key: Buffer): Promise<void> {
  const r = await meta.query("select value from setting where key = 'key_check'");
  if (r.rowCount === 0) {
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
  throw new StartupError(
    'BASALT_SECRET_KEY does not match the key this install was set up with. Put back the key from your recovery kit in deploy/.env, then start again.',
  );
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
        `The basalt database is on Postgres ${major}, but BASALT_PG_PRIMARY_VERSION is ${config.pgPrimaryVersion}. Set BASALT_PG_PRIMARY_VERSION=${major} in deploy/.env, then start again.`,
      );
    }
  }
}
