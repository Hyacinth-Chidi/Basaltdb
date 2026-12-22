import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalStore, type DiskSpace } from '../src/backups/local-store.js';
import { StorageError, normalizePrefix } from '../src/backups/store.js';
import { sha256Hex } from '../src/crypto/tokens.js';

const MiB = 1024 * 1024;
let root: string;
let space: DiskSpace;
let store: LocalStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'basalt-local-'));
  space = { freeBytes: 900 * MiB, totalBytes: 1000 * MiB };
  store = new LocalStore(root, { statfs: async () => ({ ...space }) });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function listAll(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(e.name);
  }
  return out;
}

describe('LocalStore', () => {
  it('location is "local"', () => {
    expect(store.location()).toBe('local');
  });

  it('put writes the file, returns its size and sha256, and leaves no .partial', async () => {
    const body = Buffer.from('hello backup');
    const r = await store.put('projects/app/a.dump', Readable.from([body]));
    expect(r).toEqual({ sizeBytes: body.length, sha256: sha256Hex(body.toString()) });
    expect(await readFile(path.join(root, 'projects/app/a.dump'))).toEqual(body);
    expect(await listAll(root)).toEqual(['a.dump']);
    if (process.platform !== 'win32') expect((await stat(path.join(root, 'projects/app/a.dump'))).mode & 0o777).toBe(0o600);
  });

  it('get returns the same bytes', async () => {
    const body = Buffer.from('round trip');
    await store.put('x/y.dump', Readable.from([body]));
    const chunks: Buffer[] = [];
    for await (const c of await store.get('x/y.dump')) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks)).toEqual(body);
  });

  it('putJson and getJson round-trip', async () => {
    await store.putJson('manifest.json', { a: 1 });
    expect(await store.getJson<{ a: number }>('manifest.json')).toEqual({ a: 1 });
  });

  it('put aborts and removes the partial file when free space falls below 15%', async () => {
    // 64 MiB written leaves free at 150 MiB of 1000 MiB: exactly 15% is allowed, one MiB less is not.
    space = { freeBytes: 150 * MiB, totalBytes: 1000 * MiB };
    const chunk = Buffer.alloc(MiB, 1);
    async function* body(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 70; i++) {
        if (i === 10) space = { freeBytes: 149 * MiB, totalBytes: 1000 * MiB };
        yield chunk;
      }
    }
    const err = await store.put('p/big.dump', Readable.from(body())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).kind).toBe('disk_full');
    expect((err as StorageError).message).toContain('Stopped: the disk is down to 15% free');
    expect(await listAll(root)).toEqual([]);
  });

  it('ensureRoom refuses when the estimate would leave less than 15% free, naming both sizes', async () => {
    space = { freeBytes: 200 * MiB, totalBytes: 1000 * MiB };
    await expect(store.ensureRoom(40 * MiB)).resolves.toBeUndefined();
    const err = await store.ensureRoom(100 * MiB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).kind).toBe('disk_full');
    expect((err as StorageError).message).toContain('200.0 MiB free');
    expect((err as StorageError).message).toContain('250.0 MiB');
  });

  it('a key that escapes the folder is refused', async () => {
    for (const rel of ['../evil.dump', 'a/../../evil.dump', '..\\evil.dump', '/abs/evil.dump']) {
      await expect(store.put(rel, Readable.from([Buffer.from('x')]))).rejects.toBeInstanceOf(StorageError);
      await expect(store.get(rel)).rejects.toBeInstanceOf(StorageError);
      await expect(store.delete(rel)).rejects.toBeInstanceOf(StorageError);
    }
    expect(await readdir(path.dirname(root)).then((l) => l.includes('evil.dump'))).toBe(false);
  });

  it('delete of a missing key succeeds, and delete removes an existing one', async () => {
    await expect(store.delete('nope/missing.dump')).resolves.toBeUndefined();
    await store.put('a.dump', Readable.from([Buffer.from('x')]));
    await store.delete('a.dump');
    expect(await listAll(root)).toEqual([]);
  });

  it('delete also removes the .partial a crash left of the key', async () => {
    await mkdir(path.join(root, 'projects/app'), { recursive: true });
    await writeFile(path.join(root, 'projects/app/b.dump.partial'), 'half an archive');
    await store.delete('projects/app/b.dump');
    expect(await listAll(root)).toEqual([]);
  });

  it('get of a missing key is not_found', async () => {
    const err = await store.get('missing.dump').catch((e: unknown) => e);
    expect((err as StorageError).kind).toBe('not_found');
  });

  it('test() succeeds and leaves nothing behind', async () => {
    await expect(store.test()).resolves.toBeUndefined();
    expect(await listAll(root)).toEqual([]);
  });

  it('disk() reports numbers from the real statfs by default', async () => {
    const d = await new LocalStore(root).disk();
    expect(d.totalBytes).toBeGreaterThan(0);
    expect(d.freeBytes).toBeGreaterThanOrEqual(0);
  });
});

describe('normalizePrefix', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['a', 'a/'],
    ['a/', 'a/'],
    ['/a/b', 'a/b/'],
    ['a/b/', 'a/b/'],
    ['//a/b//', 'a/b/'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizePrefix(input)).toBe(expected);
  });
});
