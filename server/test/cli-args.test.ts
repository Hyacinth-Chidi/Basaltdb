import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseDrArgs, readSecret, SECRET_ENV } from '../src/cli/restore-from-storage.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const REQUIRED = ['--bucket', 'backups', '--access-key-id', 'AKIA0001'];

const errorOf = (argv: string[]): string => {
  const r = parseDrArgs(argv);
  if (!('error' in r)) throw new Error(`expected an error for ${JSON.stringify(argv)}, got ${JSON.stringify(r)}`);
  return r.error;
};

describe('parseDrArgs', () => {
  it('--account-id derives the R2 endpoint, with the defaults for everything else', () => {
    expect(parseDrArgs(['--account-id', ACCOUNT, ...REQUIRED])).toEqual({
      accountId: ACCOUNT, endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, bucket: 'backups', region: 'auto', prefix: '',
      accessKeyId: 'AKIA0001', forcePathStyle: true, withoutKey: false,
    });
  });

  it('--endpoint takes the defaults: region auto, no prefix, path style on, with the key', () => {
    expect(parseDrArgs(['--endpoint', 'https://s3.example.com', ...REQUIRED])).toEqual({
      accountId: null, endpoint: 'https://s3.example.com', bucket: 'backups', region: 'auto', prefix: '', accessKeyId: 'AKIA0001',
      forcePathStyle: true, withoutKey: false,
    });
  });

  it('takes every flag, as `--flag value` or `--flag=value`', () => {
    expect(parseDrArgs([
      '--endpoint=https://s3.eu-central-003.backblazeb2.com', '--region', 'eu-central-003', '--bucket=backups',
      '--access-key-id', 'AKIA0001', '--prefix', 'basalt/', '--path-style', 'false', '--without-key',
    ])).toEqual({
      accountId: null, endpoint: 'https://s3.eu-central-003.backblazeb2.com', bucket: 'backups', region: 'eu-central-003', prefix: 'basalt/',
      accessKeyId: 'AKIA0001', forcePathStyle: false, withoutKey: true,
    });
    expect(parseDrArgs(['--account-id', ACCOUNT, ...REQUIRED, '--path-style=true'])).toMatchObject({ forcePathStyle: true });
  });

  it('requires --bucket and --access-key-id', () => {
    expect(errorOf(['--account-id', ACCOUNT, '--access-key-id', 'AKIA0001'])).toContain('--bucket');
    expect(errorOf(['--account-id', ACCOUNT, '--bucket', 'backups'])).toContain('--access-key-id');
  });

  it('requires exactly one of --account-id and --endpoint', () => {
    const neither = errorOf(REQUIRED);
    expect(neither).toContain('--account-id');
    expect(neither).toContain('--endpoint');
    expect(errorOf(['--account-id', ACCOUNT, '--endpoint', 'https://s3.example.com', ...REQUIRED])).toContain('not both');
  });

  it("refuses an account id that isn't 32 lowercase hex characters", () => {
    for (const id of [ACCOUNT.slice(1), ACCOUNT.toUpperCase(), `${ACCOUNT.slice(0, 31)}g`, `evil.example.com/${ACCOUNT}`]) {
      expect(errorOf(['--account-id', id, ...REQUIRED])).toContain('--account-id');
    }
  });

  it("refuses an endpoint that isn't an http(s) URL", () => {
    for (const url of ['s3.example.com', 'ftp://s3.example.com', 'https://']) {
      expect(errorOf(['--endpoint', url, ...REQUIRED])).toContain('--endpoint');
    }
  });

  it('refuses an unknown flag', () => {
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '--secret-access-key', 'x'])).toContain('--secret-access-key');
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '-b'])).toContain('-b');
  });

  it('refuses --path-style maybe', () => {
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '--path-style', 'maybe'])).toContain('--path-style');
  });

  it('refuses a flag without its value, a repeated flag, a value for --without-key and a stray argument', () => {
    expect(errorOf(['--account-id', ACCOUNT, '--access-key-id', 'AKIA0001', '--bucket'])).toContain('--bucket');
    expect(errorOf(['--account-id', ACCOUNT, '--bucket', '--access-key-id', 'AKIA0001'])).toContain('--bucket');
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '--bucket', 'other'])).toContain('--bucket');
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '--without-key=yes'])).toContain('--without-key');
    expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, 'stray'])).toContain('stray');
  });

  it('refuses a --prefix that is not a folder ending with / (the storage settings take it so)', () => {
    for (const prefix of ['basalt', 'a/b']) {
      expect(errorOf(['--account-id', ACCOUNT, ...REQUIRED, '--prefix', prefix])).toContain('--prefix');
    }
    expect(parseDrArgs(['--account-id', ACCOUNT, ...REQUIRED, '--prefix', 'a/b/'])).toMatchObject({ prefix: 'a/b/' });
    expect(parseDrArgs(['--account-id', ACCOUNT, ...REQUIRED, '--prefix='])).toMatchObject({ prefix: '' });
  });

  it('refuses an empty bucket or access key id', () => {
    expect(errorOf(['--account-id', ACCOUNT, '--bucket', '', '--access-key-id', 'AKIA0001'])).toContain('--bucket');
    expect(errorOf(['--account-id', ACCOUNT, '--bucket', 'backups', '--access-key-id='])).toContain('--access-key-id');
  });
});

/** A stdin that yields `text` and records whether anything read it. */
function stdinOf(text: string, isTTY = false): Readable & { isTTY: boolean; wasRead(): boolean } {
  let read = false;
  const stream = new Readable({
    read() {
      read = true;
      this.push(text === '' ? null : Buffer.from(text));
      if (text !== '') this.push(null);
    },
  });
  return Object.assign(stream, { isTTY, wasRead: () => read });
}

describe('readSecret', () => {
  it(`takes ${SECRET_ENV} first, without reading stdin`, async () => {
    const stdin = stdinOf('from-stdin\n');
    expect(await readSecret({ [SECRET_ENV]: 'from-env' }, stdin)).toBe('from-env');
    expect(stdin.wasRead()).toBe(false);
  });

  it('otherwise takes the first line of stdin, saying so first', async () => {
    const said: string[] = [];
    const stdin = stdinOf('s3cr3t/with+chars\r\nsecond line\n');
    expect(await readSecret({}, stdin, () => said.push(stdin.wasRead() ? 'after' : 'before'))).toBe('s3cr3t/with+chars');
    expect(said).toEqual(['before']);
    expect(await readSecret({ [SECRET_ENV]: '' }, stdinOf('no-newline'))).toBe('no-newline');
  });

  it('with neither, it is an error message, not a prompt', async () => {
    for (const stdin of [stdinOf(''), stdinOf('\n')]) {
      const r = await readSecret({}, stdin);
      expect(r).toEqual({ error: expect.stringContaining(SECRET_ENV) });
    }
  });

  it("doesn't read a terminal (the secret would show as it is typed)", async () => {
    const stdin = stdinOf('typed\n', true);
    let waited = false;
    const r = await readSecret({}, stdin, () => { waited = true; });
    expect(waited).toBe(false);
    expect(r).toEqual({ error: expect.stringContaining(SECRET_ENV) });
    expect(stdin.wasRead()).toBe(false);
  });
});
