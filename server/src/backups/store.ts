import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { randomToken } from '../crypto/tokens.js';

export interface PutResult { sizeBytes: number; sha256: string }

export type StorageErrorKind = 'auth' | 'not_found' | 'network' | 'disk_full' | 'other';

export class StorageError extends Error {
  constructor(readonly kind: StorageErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageError';
  }
}

export interface BackupStore {
  /** `local` or `s3|<endpoint>|<bucket>|<prefix>`. */
  location(): string;
  put(rel: string, body: Readable, opts?: { signal?: AbortSignal }): Promise<PutResult>;
  putJson(rel: string, value: unknown): Promise<void>;
  get(rel: string, opts?: { signal?: AbortSignal }): Promise<Readable>;
  getJson<T>(rel: string): Promise<T>;
  /** A key that doesn't exist counts as success. */
  delete(rel: string): Promise<void>;
  /** Puts, reads back (comparing the bytes) and deletes a small throwaway object. */
  test(): Promise<void>;
}

/** Passes bytes through unchanged while counting them and computing their SHA-256. */
export function hashingCounter(): Transform & { result(): PutResult } {
  const hash = createHash('sha256');
  let size = 0;
  let digest: string | null = null;
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  return Object.assign(t, {
    result(): PutResult {
      digest ??= hash.digest('hex');
      return { sizeBytes: size, sha256: digest };
    },
  });
}

/** '' or 'a/b/': no leading slash, one trailing slash. */
export function normalizePrefix(p: string): string {
  const trimmed = p.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '' ? '' : `${trimmed}/`;
}

export async function readAll(r: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks);
}

export function jsonBody(value: unknown): Readable {
  return Readable.from([Buffer.from(JSON.stringify(value))]);
}

export async function readJson<T>(r: Readable): Promise<T> {
  return JSON.parse((await readAll(r)).toString('utf8')) as T;
}

/** The shared `test()`: put, get (compare bytes), delete a `.basalt-test-<token>` object. */
export async function roundTripTest(store: BackupStore): Promise<void> {
  const rel = `.basalt-test-${randomToken(8)}`;
  const bytes = Buffer.from(`basalt storage test ${randomToken(8)}`);
  await store.put(rel, Readable.from([bytes]));
  try {
    const back = await readAll(await store.get(rel));
    if (!back.equals(bytes)) throw new StorageError('other', 'the storage returned different bytes than were written');
  } finally {
    await store.delete(rel);
  }
}
