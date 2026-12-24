import { randomBytes } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { MinioContainer } from '@testcontainers/minio';
import type { RemoteConfig } from '../../src/backups/settings.js';
import { MINIO_IMAGE } from './images.js';
import { NATIVE_PG_HOME } from './native-pg.js';
import { startNativeS3 } from './native-s3.js';

export interface TestMinio {
  /** A config for a freshly created bucket. */
  remote: RemoteConfig;
  /** Another access key with read-write rights on every bucket, as rotating the storage's keys would give. */
  addUser(): Promise<{ accessKeyId: string; secretAccessKey: string }>;
  stop(): Promise<void>;
}

async function startNativeMinio(): Promise<TestMinio> {
  const secretAccessKey = randomBytes(18).toString('hex');
  const s3 = await startNativeS3('basalt', secretAccessKey);
  const remote: RemoteConfig = {
    endpoint: s3.url, region: 'us-east-1', bucket: `bucket-${randomBytes(4).toString('hex')}`, prefix: 'test/',
    accessKeyId: 'basalt', secretAccessKey, forcePathStyle: true,
  };
  const client = new S3Client({
    // Its own object: the SDK writes a note onto the credentials it is given.
    endpoint: remote.endpoint, region: remote.region, forcePathStyle: true, credentials: { accessKeyId: remote.accessKeyId, secretAccessKey },
  });
  await client.send(new CreateBucketCommand({ Bucket: remote.bucket }));
  client.destroy();
  return {
    remote,
    addUser: async () => {
      const user = { accessKeyId: `rotated${randomBytes(4).toString('hex')}`, secretAccessKey: randomBytes(18).toString('hex') };
      s3.addUser(user.accessKeyId, user.secretAccessKey);
      return user;
    },
    stop: () => s3.stop(),
  };
}

export async function startMinio(): Promise<TestMinio> {
  if (NATIVE_PG_HOME) return startNativeMinio();
  const password = randomBytes(18).toString('hex');
  // The Bitnami image's entrypoint runs whatever command it is given, so name the binary; it runs as a non-root user, so the data folder is under /tmp.
  const container = await new MinioContainer(MINIO_IMAGE)
    .withCommand(['minio', 'server', '--console-address', ':9001', '/tmp/data'])
    .withUsername('basalt')
    .withPassword(password)
    .start();
  const remote: RemoteConfig = {
    endpoint: container.getConnectionUrl(),
    region: 'us-east-1',
    bucket: `bucket-${randomBytes(4).toString('hex')}`,
    prefix: 'test/',
    accessKeyId: 'basalt',
    secretAccessKey: password,
    forcePathStyle: true,
  };
  const client = new S3Client({
    endpoint: remote.endpoint,
    region: remote.region,
    forcePathStyle: true,
    credentials: { accessKeyId: remote.accessKeyId, secretAccessKey: remote.secretAccessKey },
  });
  await client.send(new CreateBucketCommand({ Bucket: remote.bucket }));
  client.destroy();
  const mc = async (...args: string[]): Promise<void> => {
    // The image ships the MinIO client; its config goes under /tmp, the one folder the non-root user can write.
    const r = await container.exec(['mc', ...args], { env: { MC_CONFIG_DIR: '/tmp/mc' } });
    if (r.exitCode !== 0) throw new Error(`mc ${args.slice(0, 3).join(' ')} failed (exit ${r.exitCode})`);
  };
  const addUser = async (): Promise<{ accessKeyId: string; secretAccessKey: string }> => {
    const user = { accessKeyId: `rotated${randomBytes(4).toString('hex')}`, secretAccessKey: randomBytes(18).toString('hex') };
    await mc('alias', 'set', 'local', 'http://127.0.0.1:9000', 'basalt', password);
    await mc('admin', 'user', 'add', 'local', user.accessKeyId, user.secretAccessKey);
    await mc('admin', 'policy', 'attach', 'local', 'readwrite', '--user', user.accessKeyId);
    return user;
  };
  return { remote, addUser, stop: async () => { await container.stop(); } };
}
