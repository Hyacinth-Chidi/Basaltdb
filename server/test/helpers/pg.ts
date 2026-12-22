import { randomBytes } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedNetwork } from 'testcontainers';
import type { PgEndpoint } from '../../src/config.js';
import { PG_IMAGES } from './images.js';

export interface TestPg {
  endpoint: PgEndpoint;
  user: 'basalt_admin';
  password: string;
  stop(): Promise<void>;
}

/** `opts.network` and `opts.alias` let containers on that network (DockerPgTools) reach the server as `<alias>:5432`. */
export async function startPg(
  major: 17 | 18 | 19,
  password: string = randomBytes(18).toString('hex'),
  opts: { network?: StartedNetwork; alias?: string } = {},
): Promise<TestPg> {
  const container = new PostgreSqlContainer(PG_IMAGES[major])
    .withUsername('basalt_admin')
    .withPassword(password)
    .withEnvironment({ PGDATA: `/var/lib/postgresql/${major}/docker` })
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'password_encryption=scram-sha-256']);
  if (opts.network) container.withNetwork(opts.network);
  if (opts.alias !== undefined) container.withNetworkAliases(opts.alias);
  const started = await container.start();
  return {
    endpoint: { host: started.getHost(), port: started.getPort() },
    user: 'basalt_admin',
    password,
    stop: async () => {
      await started.stop();
    },
  };
}
