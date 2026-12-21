import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { COMPOSE_PG_VERSIONS } from '../../web/src/lib/servers.js';
import { PG_IMAGES } from './helpers/images.js';

interface Service {
  image?: string; profiles?: string[]; command?: string[] | string; ports?: unknown;
  environment?: Record<string, string>; volumes?: string[]; networks?: string[]; healthcheck?: { test: string[] };
  depends_on?: unknown; restart?: string;
}
const compose = parse(
  readFileSync(fileURLToPath(new URL('../../deploy/docker-compose.yml', import.meta.url)), 'utf8'),
) as { services: Record<string, Service>; networks: Record<string, { external?: boolean; name?: string }> };

const pgServices = Object.entries(compose.services)
  .filter(([name]) => /^basalt-pg\d+$/.test(name))
  .map(([name, svc]) => ({ major: Number(name.slice('basalt-pg'.length)), name, svc }));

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
      expect(svc.volumes, name).toEqual([`pg${major}_data:/var/lib/postgresql`]);
      expect(svc.command, name).toEqual([
        'postgres', '-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'password_encryption=scram-sha-256',
      ]);
      expect(svc.healthcheck?.test.join(' '), name).toContain('pg_isready -U basalt_admin -d postgres');
      expect(svc.ports, `${name} must not publish a port in M1`).toBeUndefined();
      expect(svc.depends_on, name).toBeUndefined();
      expect([...(svc.networks ?? [])].sort(), name).toEqual(['basalt_net', 'internal']);
    }
  });

  it('keeps the dashboard off basalt_net and behind Caddy, and never mounts the Docker socket', () => {
    expect([...(compose.services['basalt-app'].networks ?? [])].sort()).toEqual(['edge', 'internal']);
    expect(compose.services.caddy.networks).toEqual(['edge']);
    expect(compose.networks.basalt_net).toMatchObject({ external: true, name: 'basalt_net' });
    expect(JSON.stringify(compose)).not.toContain('docker.sock');
  });

  it('publishes Caddy on IPv4 only, so the client address Caddy sees is the real one', () => {
    expect(compose.services.caddy.ports).toEqual(['0.0.0.0:80:80', '0.0.0.0:443:443', '0.0.0.0:443:443/udp']);
  });

  it('pins the Caddy image to a full version tag', () => {
    expect(compose.services.caddy.image).toMatch(/^caddy:2\.\d+\.\d+$/);
  });

  it('trusts the proxy hop and mounts the primary data volume read-only for the disk card', () => {
    const app = compose.services['basalt-app'];
    expect(app.environment?.BASALT_TRUST_PROXY).toBe('true');
    expect(app.volumes).toEqual(['pg${BASALT_PG_PRIMARY_VERSION}_data:/pgdata-probe:ro']);
  });
});
