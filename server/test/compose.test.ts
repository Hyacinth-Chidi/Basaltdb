import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { COMPOSE_PG_VERSIONS } from '../../web/src/lib/servers.js';
import { OLD_CLIENT } from '../src/backups/pg-tools.js';
import { MINIO_IMAGE, PG_IMAGES } from './helpers/images.js';
import { MANAGED_PG_COMMAND } from './helpers/managed-pg.js';

type Networks = string[] | Record<string, { ipv4_address?: string; aliases?: string[] } | null>;
interface Service {
  image?: string; profiles?: string[]; entrypoint?: string[] | string; command?: string[] | string; ports?: string[];
  environment?: Record<string, string>; volumes?: string[]; networks?: Networks; healthcheck?: { test: string[] };
  configs?: { source: string; target: string }[]; depends_on?: unknown; restart?: string; labels?: Record<string, string>;
}
const compose = parse(
  readFileSync(fileURLToPath(new URL('../../deploy/docker-compose.yml', import.meta.url)), 'utf8'),
) as {
  services: Record<string, Service>;
  networks: Record<string, { external?: boolean; name?: string; ipam?: { config?: { subnet?: string }[] } } | null>;
  volumes: Record<string, unknown>;
  configs: Record<string, { content?: string }>;
};

const dockerfile = readFileSync(fileURLToPath(new URL('../../Dockerfile', import.meta.url)), 'utf8');

const pgServices = Object.entries(compose.services)
  .filter(([name]) => /^basalt-pg\d+$/.test(name))
  .map(([name, svc]) => ({ major: Number(name.slice('basalt-pg'.length)), name, svc }));
const app = compose.services['basalt-app'];
const networkNames = (svc: Service): string[] =>
  (Array.isArray(svc.networks) ? [...svc.networks] : Object.keys(svc.networks ?? {})).sort();
const appInternalIp = (): string | undefined =>
  Array.isArray(app.networks) ? undefined : app.networks?.internal?.ipv4_address;

describe('deploy/docker-compose.yml drift guard', () => {
  it('defines a basalt-pg<N> service and pg<N> profile for exactly the versions the Settings page knows', () => {
    expect(pgServices.map((s) => s.major).sort()).toEqual([...COMPOSE_PG_VERSIONS].sort());
    for (const { major, svc } of pgServices) expect(svc.profiles).toEqual([`pg${major}`]);
  });

  it('pins each Postgres image to the tag the integration tests use', () => {
    for (const { major, svc } of pgServices) {
      expect(svc.image, `basalt-pg${major}`).toBe(PG_IMAGES[major as keyof typeof PG_IMAGES]);
    }
  });

  it('gives every Postgres service the same data layout, settings and isolation', () => {
    expect(pgServices.length).toBeGreaterThan(0);
    for (const { major, name, svc } of pgServices) {
      expect(svc.environment?.PGDATA, name).toBe(`/var/lib/postgresql/${major}/docker`);
      expect(svc.environment?.POSTGRES_USER, name).toBe('basalt_admin');
      expect(svc.healthcheck?.test.join(' '), name).toContain('pg_isready -U basalt_admin -d postgres');
      expect(svc.depends_on, name).toBeUndefined();
      expect(networkNames(svc), name).toEqual(['dokploy-network', 'internal']);
    }
  });

  it('starts every Postgres server through the Basalt entrypoint with TLS and the fixed pg_hba.conf', () => {
    for (const { major, name, svc } of pgServices) {
      expect(svc.entrypoint, name).toEqual(['sh', '/basalt/pg-entrypoint.sh']);
      expect(svc.command, name).toEqual([
        'postgres',
        '-c', 'shared_preload_libraries=pg_stat_statements',
        '-c', 'password_encryption=scram-sha-256',
        '-c', 'ssl=on',
        '-c', 'ssl_cert_file=/var/lib/postgresql/basalt-tls/server.crt',
        '-c', 'ssl_key_file=/var/lib/postgresql/basalt-tls/server.key',
        '-c', 'hba_file=/etc/basalt/hba/pg_hba.conf',
      ]);
      // The access tests (pg-access.int.test.ts) must run the same command as production.
      expect(svc.command, name).toEqual(MANAGED_PG_COMMAND);
      expect(svc.volumes, name).toEqual([
        `pg${major}_data:/var/lib/postgresql`,
        `pg${major}_hba:/etc/basalt/hba`,
      ]);
      expect(svc.configs, name).toEqual([{ source: 'pg-entrypoint', target: '/basalt/pg-entrypoint.sh' }]);
      expect(svc.environment, name).toMatchObject({
        BASALT_APP_INTERNAL_IP: '${BASALT_APP_INTERNAL_IP:-10.213.47.10}',
        BASALT_NET_SUBNET: '${BASALT_NET_SUBNET:?run init.sh first}',
        BASALT_NET_GATEWAY: '${BASALT_NET_GATEWAY:?run init.sh first}',
      });
    }
  });

  it('carries deploy/pg/entrypoint.sh word for word (npm run inline-entrypoint -w server), and mounts nothing from the repo', () => {
    const script = readFileSync(fileURLToPath(new URL('../../deploy/pg/entrypoint.sh', import.meta.url)), 'utf8');
    const inlined = compose.configs['pg-entrypoint']!.content!;
    // Compose turns `$$` into `$`, and would replace a single one.
    expect(inlined.replaceAll('$$', '')).not.toContain('$');
    expect(inlined.replaceAll('$$', '$')).toBe(script);
    for (const [name, svc] of Object.entries(compose.services)) for (const v of svc.volumes ?? []) expect(v, name).not.toMatch(/^[./]/);
  });

  it('writes rule 1 of pg_hba.conf for the address the dashboard actually gets', () => {
    expect(appInternalIp()).toBe('${BASALT_APP_INTERNAL_IP:-10.213.47.10}');
    for (const { name, svc } of pgServices) {
      expect(svc.environment?.BASALT_APP_INTERNAL_IP, name).toBe(appInternalIp());
    }
    expect(compose.networks.internal?.ipam?.config).toEqual([{ subnet: '${BASALT_INTERNAL_SUBNET:-10.213.47.0/28}' }]);
  });

  it('publishes each Postgres server on its own IPv4 port', () => {
    for (const { major, name, svc } of pgServices) {
      expect(svc.ports, name).toEqual([`0.0.0.0:\${BASALT_PG_PORT_${major}:-54${major}}:5432`]);
      for (const port of svc.ports ?? []) expect(port, name).toMatch(/^0\.0\.0\.0:/);
    }
  });

  it('has no proxy of its own: Dokploy’s Traefik reaches the dashboard, which publishes no port', () => {
    expect(Object.keys(compose.services).sort()).toEqual([...pgServices.map((s) => s.name), 'basalt-app'].sort());
    expect(networkNames(app)).toEqual(['dokploy-network', 'internal']);
    expect(app.ports).toBeUndefined();
    // Dokploy's own network, under the name Dokploy gives it when it adds the domain.
    expect(compose.networks['dokploy-network']).toEqual({ external: true });
    expect(JSON.stringify(compose)).not.toContain('docker.sock');
  });

  it('reaches Postgres by a name that exists on the private network only: basalt_admin is refused from the shared one', () => {
    for (const { major, name, svc } of pgServices) {
      const networks = svc.networks as Record<string, { aliases?: string[] }>;
      expect(app.environment?.[`BASALT_PG_ENDPOINT_${major}`], name).toBe(`basalt-pg${major}-internal:5432`);
      expect(networks.internal?.aliases, name).toEqual([`basalt-pg${major}-internal`]);
      expect(networks['dokploy-network'], name).toEqual({});
    }
  });

  it('labels every service, so the boot service of init.sh finds it after a reboot', () => {
    for (const [name, svc] of Object.entries(compose.services)) expect(svc.labels, name).toEqual({ 'basalt.stack': '1' });
    expect(readFileSync(fileURLToPath(new URL('../../deploy/init.sh', import.meta.url)), 'utf8')).toContain('--filter label=basalt.stack ');
  });

  it('believes only Dokploy’s Traefik about visitors, and mounts the primary data volume read-only for the disk card', () => {
    expect(app.environment?.BASALT_TRUST_PROXY).toBe('${BASALT_TRUST_PROXY:-dokploy-traefik}');
    expect(app.volumes?.[0]).toBe('pg${BASALT_PG_PRIMARY_VERSION}_data:/pgdata-probe:ro');
  });

  it("gives the dashboard every server's rules directory, published port and dokploy-network’s values", () => {
    expect(app.environment).toMatchObject({
      BASALT_HBA_DIR: '/basalt/hba',
      BASALT_NET_SUBNET: '${BASALT_NET_SUBNET:?run init.sh first}',
      BASALT_NET_GATEWAY: '${BASALT_NET_GATEWAY:?run init.sh first}',
    });
    for (const { major, name } of pgServices) {
      expect(app.volumes, name).toContain(`pg${major}_hba:/basalt/hba/${major}`);
      expect(compose.volumes, name).toHaveProperty(`pg${major}_hba`);
    }
    for (const major of COMPOSE_PG_VERSIONS) {
      expect(app.environment?.[`BASALT_PG_PORT_${major}`], `BASALT_PG_PORT_${major}`).toBe(
        `\${BASALT_PG_PORT_${major}:-54${major}}`,
      );
    }
    expect(app.volumes).toEqual([
      'pg${BASALT_PG_PRIMARY_VERSION}_data:/pgdata-probe:ro',
      'backups:/var/lib/basalt/backups',
      ...pgServices.map(({ major }) => `pg${major}_hba:/basalt/hba/${major}`),
    ]);
  });

  it('keeps local backups in the backups volume and runs the schedule in the VPS time zone', () => {
    expect(app.volumes).toContain('backups:/var/lib/basalt/backups');
    expect(compose.volumes).toHaveProperty('backups');
    expect(app.environment?.TZ).toBe('${TZ:-UTC}');
  });
});

describe('deploy/docker-compose.e2e.yml', () => {
  const e2e = parse(
    readFileSync(fileURLToPath(new URL('../../deploy/docker-compose.e2e.yml', import.meta.url)), 'utf8'),
  ) as { services: Record<string, Service> };

  it('opens the dashboard on this computer only, with no proxy in front', () => {
    expect(Object.keys(e2e.services)).toEqual(['basalt-app', 'minio']);
    expect(e2e.services['basalt-app']?.ports).toEqual(['127.0.0.1:8080:8080']);
    expect(e2e.services['basalt-app']?.environment).toEqual({
      BASALT_PUBLIC_ORIGIN: 'http://localhost:8080', BASALT_COOKIE_SECURE: 'false', BASALT_TRUST_PROXY: 'false',
    });
  });

  it('adds a MinIO pinned to the tag the integration tests use, reachable from the dashboard and from this host only', () => {
    const minio = e2e.services.minio;
    expect(minio.image).toBe(MINIO_IMAGE);
    expect(networkNames(minio)).toEqual(['internal']);
    expect(minio.ports).toEqual(['127.0.0.1:9000:9000']);
  });
});

describe('Dockerfile drift guard', () => {
  it('installs the postgresql-client of the newest Postgres version Compose runs, in the runtime image', () => {
    const newest = Math.max(...COMPOSE_PG_VERSIONS);
    const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(runtimeStage).toMatch(new RegExp(`apt-get install [^&]*\\bpostgresql-client-${newest}\\b`));
  });

  it('installs the old client too, where the app looks for it, and puts the newest one first on the PATH', () => {
    const newest = Math.max(...COMPOSE_PG_VERSIONS);
    const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(runtimeStage).toMatch(new RegExp(`apt-get install [^&]*\\bpostgresql-client-${OLD_CLIENT}\\b`));
    expect(runtimeStage).toContain(`ENV PATH=/usr/lib/postgresql/${newest}/bin:$PATH BASALT_OLD_PG_TOOLS_DIR=/usr/lib/postgresql/${OLD_CLIENT}/bin`);
  });

  it('creates the backups folder owned by the app user before switching to it, so a new volume starts writable', () => {
    const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    const userAt = runtimeStage.indexOf('\nUSER node');
    expect(userAt).toBeGreaterThan(0);
    const beforeUser = runtimeStage.slice(0, userAt);
    expect(beforeUser).toMatch(/mkdir -p \/var\/lib\/basalt\/backups/);
    expect(beforeUser).toMatch(/chown node:node \/var\/lib\/basalt\/backups/);
  });
});
