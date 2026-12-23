import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DrError, type DrOptions, type DrResult } from '../src/backups/disaster-recovery.js';
import { READING_STDIN, RESTART_LINE, runRestoreFromStorage, SECRET_ENV } from '../src/cli/restore-from-storage.js';

const SECRET = 'storage-s3cr3t-value';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ARGV = ['--account-id', ACCOUNT, '--bucket', 'backups', '--access-key-id', 'AKIA0001', '--prefix', 'basalt/'];
const ENV = {
  BASALT_PUBLIC_ORIGIN: 'https://db.example.com',
  BASALT_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
  BASALT_SETUP_TOKEN: 'a'.repeat(32),
  BASALT_PG_ADMIN_PASSWORD: 'pw',
  BASALT_PG_VERSIONS: '18,17',
  BASALT_PG_PRIMARY_VERSION: '18',
};
const DONE: DrResult = { restored: ['shop'], empty: [], skipped: [], passwords: 'original', adminNeedsSetup: false };

function stdinOf(text: string): Readable & { isTTY: boolean } {
  return Object.assign(Readable.from([Buffer.from(text)]), { isTTY: false });
}

/** Runs the command with `restore` standing in for restoreFromStorage; what it printed, and what restore was given. */
async function run(
  argv: string[], env: Record<string, string | undefined>, restore: (o: DrOptions) => Promise<DrResult>, stdin = stdinOf(''),
): Promise<{ code: number; out: string; err: string; given: DrOptions[] }> {
  let out = '';
  let err = '';
  const given: DrOptions[] = [];
  const code = await runRestoreFromStorage(argv, { env, stdin, out: (t) => { out += t; }, err: (t) => { err += t; } }, (o) => {
    given.push(o);
    return restore(o);
  });
  return { code, out, err, given };
}

describe('runRestoreFromStorage', () => {
  it('on success prints the run, then the restart line, and exits 0', async () => {
    const r = await run(ARGV, { ...ENV, [SECRET_ENV]: SECRET }, async (o) => {
      o.log('Restored shop');
      return DONE;
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe(`Restored shop\n${RESTART_LINE}\n`);
    expect(r.err).toBe('');
    expect(r.given).toHaveLength(1);
    expect(r.given[0]).toMatchObject({
      accountId: ACCOUNT, withoutKey: false,
      storage: {
        endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, bucket: 'backups', region: 'auto', prefix: 'basalt/',
        accessKeyId: 'AKIA0001', secretAccessKey: SECRET, forcePathStyle: true,
      },
    });
  });

  it('reads the secret from stdin, saying so on stderr first', async () => {
    const r = await run([...ARGV, '--without-key'], ENV, async () => DONE, stdinOf(`${SECRET}\n`));
    expect(r.code).toBe(0);
    expect(r.err).toBe(`${READING_STDIN}\n`);
    expect(r.given[0]).toMatchObject({ withoutKey: true, storage: { secretAccessKey: SECRET } });
  });

  it('a refusal or failure: its message on stderr, no restart line, exit 1, and never the secret', async () => {
    const r = await run(ARGV, { ...ENV, [SECRET_ENV]: SECRET }, async () => {
      throw new DrError('Recovery stopped partway: the network went away. Run the same restore-from-storage command again to continue; finished projects are kept.');
    });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^Recovery stopped partway: .*Run the same restore-from-storage command again/);
    expect(r.out).not.toContain(RESTART_LINE);
    // Anything but a DrError (whose message is masked) is not printed as it is.
    const odd = await run(ARGV, { ...ENV, [SECRET_ENV]: SECRET }, async () => { throw new Error(`boom ${SECRET}`); });
    expect(odd.code).toBe(1);
    expect(odd.err).toBe('Disaster recovery stopped unexpectedly\n');
    for (const text of [r.out, r.err, odd.out, odd.err]) expect(text).not.toContain(SECRET);
  });

  it('bad usage or no secret exits 2 without running; a bad config exits 1', async () => {
    const never = async (): Promise<DrResult> => { throw new Error('should not run'); };
    const usage = await run(['--bucket', 'backups'], { ...ENV, [SECRET_ENV]: SECRET }, never);
    expect(usage).toMatchObject({ code: 2, given: [] });
    expect(usage.err).toContain('Usage: basalt restore-from-storage');
    const noSecret = await run(ARGV, ENV, never);
    expect(noSecret).toMatchObject({ code: 2, given: [] });
    expect(noSecret.err).toContain(SECRET_ENV);
    const badConfig = await run(ARGV, { ...ENV, BASALT_SETUP_TOKEN: 'short', [SECRET_ENV]: SECRET }, never);
    expect(badConfig).toMatchObject({ code: 1, given: [] });
    expect(badConfig.err).toContain('BASALT_SETUP_TOKEN');
    for (const r of [usage, noSecret, badConfig]) expect(`${r.out}${r.err}`).not.toContain(SECRET);
  });
});
