import { randomBytes } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { PgEndpoint } from '../../src/config.js';
import { PG_IMAGES } from './images.js';

export interface TestPg {
  endpoint: PgEndpoint;
  user: 'basalt_admin';
  password: string;
  stop(): Promise<void>;
}

export async function startPg(major: 17 | 18 | 19): Promise<TestPg> {
  const password = randomBytes(18).toString('hex');
  const container = await new PostgreSqlContainer(PG_IMAGES[major])
    .withUsername('basalt_admin')
    .withPassword(password)
    .withEnvironment({ PGDATA: `/var/lib/postgresql/${major}/docker` })
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'password_encryption=scram-sha-256'])
    .start();
  return {
    endpoint: { host: container.getHost(), port: container.getPort() },
    user: 'basalt_admin',
    password,
    stop: async () => {
      await container.stop();
    },
  };
}
