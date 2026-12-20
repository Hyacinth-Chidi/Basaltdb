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
});
