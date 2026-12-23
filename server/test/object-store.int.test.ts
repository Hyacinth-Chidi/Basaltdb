import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ObjectStore } from '../src/backups/object-store.js';
import { StorageError } from '../src/backups/store.js';
import { startMinio, type TestMinio } from './helpers/minio.js';

const MiB = 1024 * 1024;
let minio: TestMinio;
let store: ObjectStore;

beforeAll(async () => {
  minio = await startMinio();
  store = new ObjectStore(minio.remote);
}, 120_000);
afterAll(async () => {
  await minio?.stop();
});

async function readAll(r: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

describe('ObjectStore', () => {
  it('location is s3|endpoint|bucket|prefix without a trailing slash on the endpoint', () => {
    const s = new ObjectStore({ ...minio.remote, endpoint: `${minio.remote.endpoint}/` });
    expect(s.location()).toBe(`s3|${minio.remote.endpoint}|${minio.remote.bucket}|test/`);
  });

  it('put streams a 20 MiB body as multipart and returns its size and sha256; get returns the same bytes', async () => {
    const body = randomBytes(20 * MiB);
    const r = await store.put('projects/app/big.dump', Readable.from([body.subarray(0, 7 * MiB), body.subarray(7 * MiB)]));
    expect(r.sizeBytes).toBe(body.length);
    expect(r.sha256).toBe(createHash('sha256').update(body).digest('hex'));
    expect((await readAll(await store.get('projects/app/big.dump'))).equals(body)).toBe(true);
  }, 60_000);

  it('an aborted put leaves no multipart upload behind', async () => {
    const ac = new AbortController();
    async function* body(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 40; i++) {
        if (i === 20) ac.abort();
        yield Buffer.alloc(MiB, 2);
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    await expect(store.put('aborted.dump', Readable.from(body()), { signal: ac.signal })).rejects.toBeDefined();
    const client = new S3Client({
      endpoint: minio.remote.endpoint, region: minio.remote.region, forcePathStyle: true,
      credentials: { accessKeyId: minio.remote.accessKeyId, secretAccessKey: minio.remote.secretAccessKey },
    });
    const list = await client.send(new ListMultipartUploadsCommand({ Bucket: minio.remote.bucket }));
    client.destroy();
    expect(list.Uploads ?? []).toEqual([]);
  }, 60_000);

  it('putJson and getJson round-trip', async () => {
    await store.putJson('manifest.json', { v: 1 });
    expect(await store.getJson<{ v: number }>('manifest.json')).toEqual({ v: 1 });
  });

  it('delete of a missing key succeeds, and removes an existing one', async () => {
    await expect(store.delete('nope/missing.dump')).resolves.toBeUndefined();
    await store.putJson('gone.json', {});
    await store.delete('gone.json');
    const err = await store.getJson('gone.json').catch((e: unknown) => e);
    expect((err as StorageError).kind).toBe('not_found');
  });

  it('test() succeeds on a good bucket', async () => {
    await expect(store.test()).resolves.toBeUndefined();
  });

  it('test() fails with kind auth for a wrong secret and the message does not contain the secret', async () => {
    const secret = 'wrong-secret-value-123456';
    const bad = new ObjectStore({ ...minio.remote, secretAccessKey: secret });
    const err = await bad.test().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).kind).toBe('auth');
    expect((err as StorageError).message).not.toContain(secret);
  });

  it('test() names a missing bucket, and never as not_found (that means a missing object)', async () => {
    const err = await new ObjectStore({ ...minio.remote, bucket: 'no-such-bucket' }).test().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).kind).toBe('other');
    expect((err as StorageError).message).toContain("bucket no-such-bucket doesn't exist");
  });

  it('delete and get against a missing bucket fail, and not as not_found', async () => {
    const gone = new ObjectStore({ ...minio.remote, bucket: 'no-such-bucket' });
    // Start each call only when it is awaited, so a rejection is never left unhandled.
    for (const attempt of [() => gone.delete('projects/shop/x.dump'), () => gone.get('projects/shop/x.dump')]) {
      const err = await attempt().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(StorageError);
      expect((err as StorageError).kind).toBe('other');
      expect((err as StorageError).message).toContain("bucket no-such-bucket doesn't exist");
    }
    // A missing object in a bucket that exists is still not_found for get, and success for delete.
    expect(((await store.get('nope/missing.dump').catch((e: unknown) => e)) as StorageError).kind).toBe('not_found');
    await expect(store.delete('nope/missing.dump')).resolves.toBeUndefined();
  });

  it('an unreachable endpoint is kind network', async () => {
    const err = await new ObjectStore({ ...minio.remote, endpoint: 'http://127.0.0.1:1' }).test().catch((e: unknown) => e);
    expect((err as StorageError).kind).toBe('network');
  }, 30_000);
});
