import { randomBytes } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { MinioContainer } from '@testcontainers/minio';
import type { RemoteConfig } from '../../src/backups/settings.js';
import { MINIO_IMAGE } from './images.js';

export interface TestMinio {
  /** A config for a freshly created bucket. */
  remote: RemoteConfig;
  stop(): Promise<void>;
}

export async function startMinio(): Promise<TestMinio> {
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
  return { remote, stop: async () => { await container.stop(); } };
}
