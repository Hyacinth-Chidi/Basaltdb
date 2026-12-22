import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RemoteConfig } from './settings.js';
import { StorageError, hashingCounter, jsonBody, normalizePrefix, readJson, roundTripTest, type BackupStore, type PutResult } from './store.js';

const MiB = 1024 * 1024;
const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);

export class ObjectStore implements BackupStore {
  private readonly client: S3Client;
  private readonly endpoint: string;
  private readonly prefix: string;

  constructor(private readonly cfg: RemoteConfig) {
    this.endpoint = cfg.endpoint.replace(/\/+$/, '');
    this.prefix = normalizePrefix(cfg.prefix);
    this.client = new S3Client({
      endpoint: this.endpoint,
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  location(): string {
    return `s3|${this.endpoint}|${this.cfg.bucket}|${this.prefix}`;
  }

  async put(rel: string, body: Readable, opts: { signal?: AbortSignal } = {}): Promise<PutResult> {
    const counter = hashingCounter();
    const feed = pipeline(body, counter, opts.signal ? { signal: opts.signal } : {});
    const upload = new Upload({
      client: this.client,
      params: { Bucket: this.cfg.bucket, Key: this.key(rel), Body: counter },
      partSize: 16 * MiB,
      queueSize: 2,
      leavePartsOnError: false,
    });
    try {
      // A failing or aborted source errors `counter`, which fails the upload; the library then aborts the multipart
      // upload itself. Waiting for both means that cleanup has finished before the error is reported.
      const [fed, uploaded] = await Promise.allSettled([feed, upload.done()]);
      if (opts.signal?.aborted && fed.status === 'rejected') throw fed.reason;
      if (uploaded.status === 'rejected') throw uploaded.reason;
      if (fed.status === 'rejected') throw fed.reason;
      return counter.result();
    } catch (e) {
      counter.destroy();
      throw this.wrap(e);
    }
  }

  async putJson(rel: string, value: unknown): Promise<void> {
    await this.put(rel, jsonBody(value));
  }

  async get(rel: string, opts: { signal?: AbortSignal } = {}): Promise<Readable> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.key(rel) }),
        opts.signal ? { abortSignal: opts.signal } : {},
      );
      if (!(out.Body instanceof Readable)) throw new StorageError('other', 'the storage returned no data');
      return out.Body;
    } catch (e) {
      throw this.wrap(e, rel);
    }
  }

  async getJson<T>(rel: string): Promise<T> {
    return readJson<T>(await this.get(rel));
  }

  /** A missing object counts as deleted; a missing bucket doesn't (it is kind `other`, see wrap). */
  async delete(rel: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: this.key(rel) }));
    } catch (e) {
      const w = this.wrap(e, rel);
      if (w instanceof StorageError && w.kind === 'not_found') return;
      throw w;
    }
  }

  test(): Promise<void> {
    return roundTripTest(this);
  }

  private key(rel: string): string {
    return this.prefix + rel;
  }

  /**
   * `not_found` means only that the object is missing. A missing bucket is `other`, naming the bucket: the storage is
   * misconfigured or gone, so nothing in it may be taken as deleted (retention keeps such rows).
   */
  private wrap(e: unknown, rel?: string): Error {
    if (e instanceof StorageError || (e as Error).name === 'AbortError') return e as Error;
    const err = e as { name?: string; message?: string; code?: string; $metadata?: { httpStatusCode?: number }; cause?: unknown; errors?: unknown[] };
    const status = err.$metadata?.httpStatusCode;
    const clean = (s: string): string => (this.cfg.secretAccessKey === '' ? s : s.split(this.cfg.secretAccessKey).join('***'));
    if (err.name === 'NoSuchBucket') return new StorageError('other', `bucket ${this.cfg.bucket} doesn't exist`, { cause: e });
    if (status === 401 || status === 403) {
      return new StorageError('auth', `the storage refused the credentials (${status})`, { cause: e });
    }
    if (err.name === 'NoSuchKey' || status === 404) {
      return new StorageError('not_found', `${rel ?? 'the object'} was not found in bucket ${this.cfg.bucket}`, { cause: e });
    }
    const codes = [err.code, (err.cause as { code?: string } | undefined)?.code, ...(err.errors ?? []).map((x) => (x as { code?: string }).code)];
    if (codes.some((c) => c !== undefined && NETWORK_CODES.has(c)) || err.name === 'TimeoutError' || (status === undefined && err.name !== 'Error')) {
      return new StorageError('network', `couldn't reach the storage at ${this.endpoint}`, { cause: e });
    }
    return new StorageError('other', clean(`the storage returned an error: ${err.message ?? err.name ?? 'unknown'}`), { cause: e });
  }
}
