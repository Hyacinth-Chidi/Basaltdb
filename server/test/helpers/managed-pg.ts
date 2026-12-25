import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GenericContainer, getContainerRuntimeClient, Wait, type StartedTestContainer } from 'testcontainers';
import type { PgEndpoint } from '../../src/config.js';
import type { HbaStore } from '../../src/hba/store.js';
import { PG_IMAGES } from './images.js';

const ENTRYPOINT = fileURLToPath(new URL('../../../deploy/pg/entrypoint.sh', import.meta.url));
const INTERNET_RULES = '/etc/basalt/hba/basalt/internet.conf';

/** Must equal x-pg-command in deploy/docker-compose.yml (server/test/compose.test.ts checks it). */
export const MANAGED_PG_COMMAND = [
  'postgres',
  '-c', 'shared_preload_libraries=pg_stat_statements',
  '-c', 'password_encryption=scram-sha-256',
  '-c', 'ssl=on',
  '-c', 'ssl_cert_file=/var/lib/postgresql/basalt-tls/server.crt',
  '-c', 'ssl_key_file=/var/lib/postgresql/basalt-tls/server.key',
  '-c', 'hba_file=/etc/basalt/hba/pg_hba.conf',
];

/** A Postgres server started like basalt-pg<major> in Compose: deploy/pg/entrypoint.sh, TLS and the fixed pg_hba.conf. */
export interface ManagedPg {
  endpoint: PgEndpoint;
  adminPassword: string;
  /** The address the test process's connections arrive from (Docker's bridge gateway). */
  gateway: string;
  subnet: string;
  /** The server's address inside the bridge network, for runPsql URLs. */
  containerIp: string;
  /** Replaces /etc/basalt/hba/basalt/internet.conf (call pg_reload_conf() afterwards). */
  writeInternetRules(content: string): Promise<void>;
  readInternetRules(): Promise<string | null>;
  /** Runs psql from a second container on the same network: its address is inside `subnet` and is not `gateway`. */
  runPsql(url: string, sql: string): Promise<{ exitCode: number; output: string }>;
  stop(): Promise<void>;
}

const run = promisify(execFile);

/** First IPv4 subnet and gateway of Docker's default bridge network, read the way init.sh reads dokploy-network's. */
async function bridgeNetwork(): Promise<{ subnet: string; gateway: string }> {
  const { stdout } = await run('docker', [
    'network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{"\\n"}}{{end}}',
  ]);
  for (const line of stdout.split('\n')) {
    const [subnet = '', gateway = ''] = line.trim().split(' ');
    if (subnet.includes('.') && gateway.includes('.')) return { subnet, gateway };
  }
  throw new Error(`docker network inspect bridge: no IPv4 subnet and gateway in ${JSON.stringify(stdout)}`);
}

/** Remembers its container's ID and output, so a failed start can be explained with the container's own words. */
class ExplainedContainer extends GenericContainer {
  private id: string | undefined;
  private followed = '';
  private followEnded: Promise<unknown> = Promise.resolve();

  protected override async containerCreated(containerId: string): Promise<void> {
    this.id = containerId;
  }

  /**
   * start(), except that it fails as soon as the container exits during startup (Testcontainers would wait 30 s
   * for the port of a container that is already gone), and the error carries the container's output.
   */
  async startOrExplain(): Promise<StartedTestContainer> {
    const client = await getContainerRuntimeClient();
    // Testcontainers follows the logs only once the port is bound, and removes a container that then fails its
    // wait strategy; a container that exits before that is still there in the catch below.
    this.withLogConsumer((stream) => {
      stream.on('data', (chunk) => (this.followed += String(chunk)));
      this.followEnded = once(stream, 'end').catch(() => undefined);
    });
    let settled = false;
    const starting = this.start().finally(() => {
      settled = true;
    });
    const exited = (async (): Promise<never> => {
      for (;;) {
        await sleep(250);
        if (settled) return new Promise<never>(() => undefined);
        if (this.id === undefined) continue;
        const info = await client.container.inspect(client.container.getById(this.id)).catch(() => undefined);
        if (info?.State.Status === 'exited') throw new Error(`Container exited with code ${info.State.ExitCode} during startup`);
      }
    })();
    try {
      return await Promise.race([starting, exited]);
    } catch (err) {
      let output = '';
      if (this.id !== undefined) {
        const container = client.container.getById(this.id);
        await client.container.stop(container, { timeout: 0 }).catch(() => undefined);
        // Empty if Testcontainers has removed it meanwhile; the followed logs have it all then.
        for await (const chunk of await client.container.logs(container)) output += String(chunk);
        await client.container.remove(container, { removeVolumes: true }).catch(() => undefined);
        await Promise.race([this.followEnded, sleep(5_000, undefined, { ref: false })]);
      }
      if (this.followed.length > output.length) output = this.followed;
      throw new Error(`${(err as Error).message}\nContainer output:\n${output}`, { cause: err });
    }
  }
}

export async function startManagedPg(
  major: 17 | 18 | 19,
  opts: { env?: Record<string, string> } = {},
): Promise<ManagedPg> {
  const { subnet, gateway } = await bridgeNetwork();
  const adminPassword = randomBytes(18).toString('hex');
  const container = await new ExplainedContainer(PG_IMAGES[major])
    .withCopyFilesToContainer([{ source: ENTRYPOINT, target: '/basalt/pg-entrypoint.sh', mode: 0o644 }])
    .withEnvironment({
      POSTGRES_USER: 'basalt_admin',
      POSTGRES_PASSWORD: adminPassword,
      PGDATA: `/var/lib/postgresql/${major}/docker`,
      // The test process reaches the published port through the gateway, so it plays the dashboard for rule 1
      // and a client outside dokploy-network for every other rule.
      BASALT_APP_INTERNAL_IP: gateway,
      BASALT_NET_GATEWAY: gateway,
      BASALT_NET_SUBNET: subnet,
      ...opts.env,
    })
    .withEntrypoint(['sh', '/basalt/pg-entrypoint.sh'])
    .withCommand(MANAGED_PG_COMMAND)
    .withExposedPorts(5432)
    // Once for the first-run init server, once for the real one.
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .startOrExplain();

  // Started on first use and shared by every runPsql call. The postgres image runs other commands as given.
  let psqlContainer: Promise<StartedTestContainer> | undefined;
  const psqlClient = () => (psqlContainer ??= new GenericContainer(PG_IMAGES[major]).withCommand(['sleep', 'infinity']).start());

  return {
    endpoint: { host: container.getHost(), port: container.getMappedPort(5432) },
    adminPassword,
    gateway,
    subnet,
    containerIp: container.getIpAddress('bridge'),
    async writeInternetRules(content) {
      await container.copyContentToContainer([{ content, target: INTERNET_RULES, mode: 0o644 }]);
    },
    async readInternetRules() {
      const r = await container.exec(['sh', '-c', '[ -e "$1" ] || exit 3; cat "$1"', 'sh', INTERNET_RULES]);
      if (r.exitCode === 3) return null;
      if (r.exitCode !== 0) throw new Error(`reading ${INTERNET_RULES} failed: ${r.output}`);
      return r.stdout;
    },
    async runPsql(url, sql) {
      const r = await (await psqlClient()).exec(['psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql, url], {
        env: { PGCONNECT_TIMEOUT: '10' },
      });
      return { exitCode: r.exitCode, output: r.output };
    },
    async stop() {
      await Promise.all([container.stop(), psqlContainer?.then((c) => c.stop())]);
    },
  };
}

/** An HbaStore over a ManagedPg's container; ignores `major` (one container is one server). */
export class ContainerHbaStore implements HbaStore {
  constructor(private readonly managed: ManagedPg) {}
  read(_major: number): Promise<string | null> {
    return this.managed.readInternetRules();
  }
  write(_major: number, content: string): Promise<void> {
    return this.managed.writeInternetRules(content);
  }
}
