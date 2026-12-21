import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AdminRepo, SetupAlreadyDoneError } from '../src/auth/admin-repo.js';
import { SESSION_IDLE_MS, SessionStore } from '../src/auth/sessions.js';
import { audit } from '../src/audit/audit.js';
import { sha256Hex } from '../src/crypto/tokens.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { startPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let container: Awaited<ReturnType<typeof startPg>>;
let pool: pg.Pool;
let admins: AdminRepo;
let sessions: SessionStore;
let now = new Date('2026-12-19T10:00:00Z');

beforeAll(async () => {
  container = await startPg(18);
  await ensureMetaDatabase(container.endpoint, container.user, container.password, 'basalt');
  pool = createPool(container.endpoint, container.user, container.password, 'basalt');
  await runMigrations(pool, MIGRATIONS_DIR);
  admins = new AdminRepo(pool, randomBytes(32));
  sessions = new SessionStore(pool, () => now);
}, 120_000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

it('moves through setup states and refuses a second setup', async () => {
  expect(await admins.setupState()).toBe('needed');
  await admins.startSetup('owner', 'h', 'JBSWY3DPEHPK3PXP');
  expect(await admins.setupState()).toBe('in-progress');
  await admins.startSetup('owner2', 'h2', 'JBSWY3DPEHPK3PXQ');          // restart allowed while incomplete
  expect((await admins.get())!.username).toBe('owner2');
  await admins.completeSetup();
  expect(await admins.setupState()).toBe('done');
  await expect(admins.startSetup('x', 'h', 's')).rejects.toThrow(SetupAlreadyDoneError);
});
it('stores the TOTP secret encrypted and round-trips it', async () => {
  const raw = await pool.query('select totp_secret_enc from admin_user');
  expect(raw.rows[0].totp_secret_enc.toString('latin1')).not.toContain('JBSWY3DPEHPK3PXQ');
  expect((await admins.get())!.totpSecret).toBe('JBSWY3DPEHPK3PXQ');
});
it('tracks the last TOTP step as a number', async () => {
  expect((await admins.get())!.totpLastStep).toBeNull();
  await admins.setTotpLastStep(59_000_001);
  expect((await admins.get())!.totpLastStep).toBe(59_000_001);
});
it('consumes a recovery code exactly once', async () => {
  await admins.setRecoveryCodes(['h1', 'h2']);
  expect(await admins.consumeRecoveryCode('h1')).toBe(true);
  expect(await admins.consumeRecoveryCode('h1')).toBe(false);
});
it('stores recovery codes as HMAC, not plain SHA-256', async () => {
  await admins.setRecoveryCodes(['abcde-fghjk']);
  const { rows } = await pool.query('select code_hash, hmac from recovery_code');
  expect(rows).toHaveLength(1);
  expect(rows[0].hmac).toBe(true);
  expect(rows[0].code_hash).not.toBe(sha256Hex('abcde-fghjk'));
  expect(await admins.consumeRecoveryCode('ABCDE FGHJK')).toBe(true);
});
it('still accepts a legacy SHA-256 code once', async () => {
  await pool.query('delete from recovery_code');
  await pool.query('insert into recovery_code (code_hash) values ($1)', [sha256Hex('abcde-fghjk')]);
  expect(await admins.consumeRecoveryCode('ABCDE FGHJK')).toBe(true);
  expect(await admins.consumeRecoveryCode('abcde-fghjk')).toBe(false);
});
it('audit writes inside a caller transaction and rolls back with it', async () => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await audit(client, { action: 'test.tx_rollback' });
    await client.query('rollback');
  } finally { client.release(); }
  expect((await pool.query("select 1 from audit_log where action = 'test.tx_rollback'")).rowCount).toBe(0);
  const c2 = await pool.connect();
  try {
    await c2.query('begin');
    await audit(c2, { action: 'test.tx_commit' });
    await c2.query('commit');
  } finally { c2.release(); }
  expect((await pool.query("select 1 from audit_log where action = 'test.tx_commit'")).rowCount).toBe(1);
});
it('expires sessions after 12h idle', async () => {
  const { token } = await sessions.create('admin', { ip: '1.1.1.1', userAgent: 'ua' });
  now = new Date(now.getTime() + SESSION_IDLE_MS + 1);
  expect(await sessions.get(token)).toBeNull();
});
it('expires sessions after 7 days even when active', async () => {
  const { token } = await sessions.create('admin', { ip: '1.1.1.1', userAgent: 'ua' });
  for (let h = 11; h < 7 * 24; h += 11) { now = new Date(now.getTime() + 11 * 3600_000); expect(await sessions.get(token)).not.toBeNull(); }
  now = new Date(now.getTime() + 11 * 3600_000);
  expect(await sessions.get(token)).toBeNull();
});
it('stores only token hashes and can revoke others', async () => {
  const a = await sessions.create('admin', { ip: 'a', userAgent: 'ua' }); const b = await sessions.create('admin', { ip: 'b', userAgent: 'ua' });
  const ids = (await pool.query('select id_hash from session')).rows.map(r => r.id_hash);
  expect(ids).not.toContain(a.token);
  expect(await sessions.revokeAllExcept(a.token)).toBeGreaterThanOrEqual(1);
  expect(await sessions.get(b.token)).toBeNull(); expect(await sessions.get(a.token)).not.toBeNull();
});
it('promotes a setup session', async () => { const s = await sessions.create('setup', { ip: 'a', userAgent: 'ua' }); await sessions.promote(s.token); expect((await sessions.get(s.token))!.kind).toBe('admin'); });
it('revokes a session', async () => {
  const s = await sessions.create('admin', { ip: 'a', userAgent: 'ua' });
  await sessions.revoke(s.token);
  expect(await sessions.get(s.token)).toBeNull();
});
it('writes audit rows', async () => { await audit(pool, { action: 'test.action', ip: '1.1.1.1' }); expect((await pool.query("select count(*)::int n from audit_log where action='test.action'")).rows[0].n).toBe(1); });
it('deleteAll clears admin, codes and sessions', async () => { await admins.deleteAll(); expect(await admins.setupState()).toBe('needed'); expect((await pool.query('select count(*)::int n from session')).rows[0].n).toBe(0); });
