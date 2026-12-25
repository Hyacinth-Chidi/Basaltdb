import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  BASALT_PUBLIC_ORIGIN: 'https://db.example.com',
  BASALT_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
  BASALT_SETUP_TOKEN: 'a'.repeat(32),
  BASALT_PG_ADMIN_PASSWORD: 'pw',
  BASALT_PG_VERSIONS: '18,17',
  BASALT_PG_PRIMARY_VERSION: '18',
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.httpPort).toBe(8080);
    expect(c.pgVersions).toEqual([17, 18]);
    expect(c.pgEndpoints[17]).toEqual({ host: 'basalt-pg17', port: 5432 });
    expect(c.pgAdminUser).toBe('basalt_admin');
    expect(c.metaDatabase).toBe('basalt');
    expect(c.cookieSecure).toBe(true);
    expect(c.trustProxy).toBe(false);
    expect(c.secretKey.length).toBe(32);
    expect(c.staticDir).toBeNull();
  });
  it('BASALT_TRUST_PROXY is a switch, or names the proxies', () => {
    expect(loadConfig({ ...base, BASALT_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ ...base, BASALT_TRUST_PROXY: 'dokploy-traefik' }).trustProxy).toEqual(['dokploy-traefik']);
    expect(loadConfig({ ...base, BASALT_TRUST_PROXY: 'a, tasks.b' }).trustProxy).toEqual(['a', 'tasks.b']);
    for (const bad of ['a b', 'http://a', ',', 'a,']) expect(() => loadConfig({ ...base, BASALT_TRUST_PROXY: bad }), bad).toThrow(/BASALT_TRUST_PROXY/);
  });

  it('oldPgToolsDir is only what BASALT_OLD_PG_TOOLS_DIR says', () => {
    expect(loadConfig(base).oldPgToolsDir).toBeNull();
    expect(loadConfig({ ...base, BASALT_OLD_PG_TOOLS_DIR: '/usr/lib/postgresql/16/bin' }).oldPgToolsDir).toBe('/usr/lib/postgresql/16/bin');
  });

  it('localBackupDir defaults to /var/lib/basalt/backups and follows BASALT_LOCAL_BACKUP_DIR', () => {
    expect(loadConfig(base).localBackupDir).toBe('/var/lib/basalt/backups');
    expect(loadConfig({ ...base, BASALT_LOCAL_BACKUP_DIR: '/data/b' }).localBackupDir).toBe('/data/b');
  });
  it('reads endpoint overrides', () => {
    expect(loadConfig({ ...base, BASALT_PG_ENDPOINT_18: 'localhost:55418' }).pgEndpoints[18]).toEqual({ host: 'localhost', port: 55418 });
  });
  it('reads *_FILE secrets, trimmed', () => {
    const c = loadConfig({ ...base, BASALT_PG_ADMIN_PASSWORD: undefined, BASALT_PG_ADMIN_PASSWORD_FILE: '/run/secrets/pg' },
      (p) => (p === '/run/secrets/pg' ? 's3cret\n' : ''));
    expect(c.pgAdminPassword).toBe('s3cret');
  });
  it.each([
    [{ BASALT_SECRET_KEY: Buffer.alloc(16).toString('base64') }, /32 bytes/],
    [{ BASALT_PG_PRIMARY_VERSION: '19' }, /BASALT_PG_PRIMARY_VERSION/],
    [{ BASALT_PG_VERSIONS: '18,abc' }, /BASALT_PG_VERSIONS/],
    [{ BASALT_SETUP_TOKEN: 'short' }, /16 characters/],
    [{ BASALT_PG_ADMIN_PASSWORD: undefined }, /BASALT_PG_ADMIN_PASSWORD/],
  ])('rejects bad config %#', (over, msg) => {
    expect(() => loadConfig({ ...base, ...over })).toThrow(msg);
  });
  it('rejects secure cookies on an http origin', () => {
    expect(() => loadConfig({ ...base, BASALT_PUBLIC_ORIGIN: 'http://localhost:5173' })).toThrow(/BASALT_COOKIE_SECURE/);
  });
  it('allows an http origin when cookies are not secure', () => {
    expect(loadConfig({ ...base, BASALT_PUBLIC_ORIGIN: 'http://localhost:5173', BASALT_COOKIE_SECURE: 'false' }).cookieSecure).toBe(false);
  });
  it('defaults published ports to 5400 + major for each enabled version', () => {
    expect(loadConfig({ ...base, BASALT_PG_VERSIONS: '17,18' }).pgPublishedPorts).toEqual({ 17: 5417, 18: 5418 });
  });
  it('reads BASALT_PG_PORT_<major> overrides and rejects a non-port', () => {
    expect(loadConfig({ ...base, BASALT_PG_VERSIONS: '18', BASALT_PG_PORT_18: '6543' }).pgPublishedPorts).toEqual({ 18: 6543 });
    expect(() => loadConfig({ ...base, BASALT_PG_VERSIONS: '18', BASALT_PG_PORT_18: '70000' })).toThrow(/BASALT_PG_PORT_18/);
  });
  it('leaves hbaDir, netSubnet and netGateway null when unset', () => {
    const c = loadConfig(base);
    expect(c.hbaDir).toBeNull();
    expect(c.netSubnet).toBeNull();
    expect(c.netGateway).toBeNull();
  });
  it('reads hbaDir, netSubnet and netGateway', () => {
    const c = loadConfig({ ...base, BASALT_HBA_DIR: '/hba', BASALT_NET_SUBNET: '172.30.0.0/24', BASALT_NET_GATEWAY: '172.30.0.1' });
    expect([c.hbaDir, c.netSubnet, c.netGateway]).toEqual(['/hba', '172.30.0.0/24', '172.30.0.1']);
  });
  it.each(['10.0.0.0', '10.0.0.0/33', '300.0.0.0/8', 'fe80::/64'])('rejects BASALT_NET_SUBNET %s', (v) => {
    expect(() => loadConfig({ ...base, BASALT_NET_SUBNET: v })).toThrow(/BASALT_NET_SUBNET/);
  });
  it.each(['172.30.0', '172.30.0.256', '::1', 'host'])('rejects BASALT_NET_GATEWAY %s', (v) => {
    expect(() => loadConfig({ ...base, BASALT_NET_GATEWAY: v })).toThrow(/BASALT_NET_GATEWAY/);
  });
  // Same rules as deploy/pg/entrypoint.sh: pg_hba.conf's sameuser rule must never cover addresses outside Docker.
  it.each([
    ['10.0.0.0/8', '10.0.0.1'],
    ['172.16.0.0/12', '172.16.0.1'],
    ['192.168.0.0/16', '192.168.0.1'],
    ['172.31.255.252/30', '172.31.255.253'],
  ])('accepts the private network %s with gateway %s', (subnet, gateway) => {
    const c = loadConfig({ ...base, BASALT_NET_SUBNET: subnet, BASALT_NET_GATEWAY: gateway });
    expect([c.netSubnet, c.netGateway]).toEqual([subnet, gateway]);
  });
  it.each([
    ['a prefix shorter than /8', '10.0.0.0/7'],
    ['a prefix longer than /30', '172.30.0.0/31'],
    ['0.0.0.0/0', '0.0.0.0/0'],
    ['a public range', '8.8.0.0/16'],
    ['a range just outside 172.16.0.0/12', '172.32.0.0/16'],
    ['a range wider than 192.168.0.0/16', '192.168.0.0/15'],
    ['an octet with a leading zero', '172.030.0.0/16'],
    ['a prefix with a leading zero', '172.30.0.0/08'],
  ])('rejects a BASALT_NET_SUBNET with %s', (_what, subnet) => {
    expect(() => loadConfig({ ...base, BASALT_NET_SUBNET: subnet })).toThrow(/BASALT_NET_SUBNET/);
  });
  it('rejects a BASALT_NET_GATEWAY outside BASALT_NET_SUBNET', () => {
    expect(() => loadConfig({ ...base, BASALT_NET_SUBNET: '172.30.0.0/24', BASALT_NET_GATEWAY: '172.30.1.1' }))
      .toThrow(/BASALT_NET_GATEWAY.*BASALT_NET_SUBNET/);
  });
  it('rejects a BASALT_NET_GATEWAY with a leading zero', () => {
    expect(() => loadConfig({ ...base, BASALT_NET_SUBNET: '172.30.0.0/24', BASALT_NET_GATEWAY: '172.30.0.01' }))
      .toThrow(/BASALT_NET_GATEWAY/);
  });
});
