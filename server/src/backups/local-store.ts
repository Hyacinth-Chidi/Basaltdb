import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, statfs, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StorageError, hashingCounter, jsonBody, readJson, roundTripTest, type BackupStore, type PutResult } from './store.js';

export interface DiskSpace { freeBytes: number; totalBytes: number }

const FLOOR = 0.15;
const CHECK_EVERY = 64 * 1024 * 1024;

/** `150.0 MiB`, `2.3 GiB`: sizes in the messages the owner reads. */
export function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${mib.toFixed(1)} MiB`;
}

async function defaultStatfs(p: string): Promise<DiskSpace> {
  const s = await statfs(p);
  return { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) };
}

export class LocalStore implements BackupStore {
  private readonly root: string;
  private readonly statfsFn: (p: string) => Promise<DiskSpace>;

  constructor(root: string, o: { statfs?: (path: string) => Promise<DiskSpace> } = {}) {
    this.root = path.resolve(root);
    this.statfsFn = o.statfs ?? defaultStatfs;
  }

  location(): string {
    return 'local';
  }

  async disk(): Promise<DiskSpace> {
    // The folder may not exist yet on a fresh install; measure the disk it will live on.
    await mkdir(this.root, { recursive: true, mode: 0o700 }).catch(() => undefined);
    return this.statfsFn(this.root);
  }

  async ensureRoom(estimateBytes: number): Promise<void> {
    const { freeBytes, totalBytes } = await this.disk();
    const needed = estimateBytes + FLOOR * totalBytes;
    if (freeBytes < needed) {
      throw new StorageError(
        'disk_full',
        `Not enough disk space for this backup: ${formatBytes(freeBytes)} free, ${formatBytes(needed)} needed (the backup plus 15% of the disk kept free)`,
      );
    }
  }

  async put(rel: string, body: Readable, opts: { signal?: AbortSignal } = {}): Promise<PutResult> {
    const file = this.resolve(rel);
    const partial = `${file}.partial`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const counter = hashingCounter();
      let sinceCheck = 0;
      const floor = new Transform({
        transform: (chunk: Buffer, _enc, cb) => {
          sinceCheck += chunk.length;
          if (sinceCheck < CHECK_EVERY) return cb(null, chunk);
          sinceCheck = 0;
          this.disk().then(({ freeBytes, totalBytes }) => {
            if (freeBytes < FLOOR * totalBytes) {
              cb(new StorageError('disk_full', `Stopped: the disk is down to 15% free (${formatBytes(freeBytes)} free, ${formatBytes(FLOOR * totalBytes)} needed)`));
            } else cb(null, chunk);
          }, (e: unknown) => cb(e as Error));
        },
      });
      await pipeline(body, counter, floor, createWriteStream(partial, { mode: 0o600, flush: true }), opts.signal ? { signal: opts.signal } : {});
      await rename(partial, file);
      return counter.result();
    } catch (e) {
      await unlink(partial).catch(() => undefined);
      throw this.wrap(e);
    }
  }

  async putJson(rel: string, value: unknown): Promise<void> {
    await this.put(rel, jsonBody(value));
  }

  async get(rel: string, opts: { signal?: AbortSignal } = {}): Promise<Readable> {
    const file = this.resolve(rel);
    try {
      const stream = createReadStream(file, opts.signal ? { signal: opts.signal } : {});
      await once(stream, 'open');
      return stream;
    } catch (e) {
      throw this.wrap(e, rel);
    }
  }

  async getJson<T>(rel: string): Promise<T> {
    return readJson<T>(await this.get(rel));
  }

  /** Removes the file and any `.partial` of it that a crash mid-write left behind. */
  async delete(rel: string): Promise<void> {
    const file = this.resolve(rel);
    for (const p of [file, `${file}.partial`]) {
      try {
        await unlink(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw this.wrap(e);
      }
    }
  }

  test(): Promise<void> {
    return roundTripTest(this).catch((e: unknown) => {
      throw this.wrap(e);
    });
  }

  /** Keys are built from validated names, but a key that leaves the folder is refused before any disk access. */
  private resolve(rel: string): string {
    const segments = rel.split(/[\\/]/);
    if (rel === '' || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || segments.includes('..')) {
      throw new StorageError('other', `refused a storage key outside the backup folder: ${JSON.stringify(rel)}`);
    }
    const full = path.resolve(this.root, rel);
    if (!full.startsWith(this.root + path.sep)) {
      throw new StorageError('other', `refused a storage key outside the backup folder: ${JSON.stringify(rel)}`);
    }
    return full;
  }

  private wrap(e: unknown, rel?: string): Error {
    if (e instanceof StorageError || (e as Error).name === 'AbortError') return e as Error;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && rel !== undefined) return new StorageError('not_found', `${rel} was not found in the backup folder`, { cause: e });
    if (code === 'ENOSPC') return new StorageError('disk_full', `the disk is full (ENOSPC) while writing to ${this.root}`, { cause: e });
    return new StorageError('other', `couldn't write to ${this.root} (${code ?? (e as Error).message})`, { cause: e });
  }
}
