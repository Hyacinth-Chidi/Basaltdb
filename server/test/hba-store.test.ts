import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileHbaStore, HbaNotReadyError } from '../src/hba/store.js';

describe('FileHbaStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'basalt-hba-'));
    fs.mkdirSync(path.join(dir, '18', 'basalt'), { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes atomically and reads back', async () => {
    const store = new FileHbaStore(dir);
    expect(await store.read(18)).toBeNull();
    await store.write(18, 'one\n');
    await store.write(18, 'two\n');
    expect(await store.read(18)).toBe('two\n');
    const file = path.join(dir, '18', 'basalt', 'internet.conf');
    expect(fs.readFileSync(file, 'utf8')).toBe('two\n');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });

  it('leaves no temp files behind', async () => {
    const store = new FileHbaStore(dir);
    await store.write(18, 'x\n');
    await store.write(18, 'y\n');
    expect(fs.readdirSync(path.join(dir, '18', 'basalt'))).toEqual(['internet.conf']);
  });

  it('throws HbaNotReadyError when the basalt subdirectory is missing', async () => {
    const store = new FileHbaStore(dir);
    await expect(store.write(17, 'x\n')).rejects.toBeInstanceOf(HbaNotReadyError);
    expect(await store.read(17)).toBeNull();
    expect(fs.existsSync(path.join(dir, '17'))).toBe(false);
  });
});
