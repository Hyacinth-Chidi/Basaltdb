import { randomBytes } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedNetwork } from 'testcontainers';
import type { PgEndpoint } from '../../src/config.js';
import { OLD_PG_IMAGES, PG_IMAGES } from './images.js';
import { NATIVE_PG_HOME, startNativePg } from './native-pg.js';

export type TestMajor = 13 | 16 | 17 | 18 | 19;

export interface TestPg {
  endpoint: PgEndpoint;
  user: 'basalt_admin';
  password: string;
  stop(): Promise<void>;
}

const byAddress = new Map<string, string>();
/** Where a container on the server's network finds a server started with an alias, given its address outside. */
export function aliasAt(ep: PgEndpoint): string {
  const alias = byAddress.get(`${ep.host}:${ep.port}`);
  if (alias === undefined) throw new Error(`No server on a test network is at ${ep.host}:${ep.port}`);
  return alias;
}

/** `opts.network` and `opts.alias` let containers on that network (DockerPgTools) reach the server as `<alias>:5432`. */
export async function startPg(
  major: TestMajor,
  password: string = randomBytes(18).toString('hex'),
  opts: { network?: StartedNetwork; alias?: string } = {},
): Promise<TestPg> {
  if (NATIVE_PG_HOME) {
    const name = opts.network && opts.alias !== undefined ? { network: opts.network.getName(), alias: opts.alias } : undefined;
    return { ...(await startNativePg(major, password, name)), user: 'basalt_admin', password };
  }
  const container = new PostgreSqlContainer({ ...PG_IMAGES, ...OLD_PG_IMAGES }[major])
    .withUsername('basalt_admin')
    .withPassword(password)
    .withEnvironment({ PGDATA: `/var/lib/postgresql/${major}/docker` })
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'password_encryption=scram-sha-256']);
  if (opts.network) container.withNetwork(opts.network);
  if (opts.alias !== undefined) container.withNetworkAliases(opts.alias);
  const started = await container.start();
  if (opts.alias !== undefined) byAddress.set(`${started.getHost()}:${started.getPort()}`, opts.alias);
  return {
    endpoint: { host: started.getHost(), port: started.getPort() },
    user: 'basalt_admin',
    password,
    stop: async () => {
      await started.stop();
    },
  };
}
