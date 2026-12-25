// Must equal the tags in deploy/docker-compose.yml.
export const PG_IMAGES = {
  17: 'postgres:17.12',
  18: 'postgres:18.7',
  19: 'postgres:19.0',
} as const;

/** Servers the owner may already run, older than any Basalt manages. */
export const OLD_PG_IMAGES = { 13: 'postgres:13.23', 16: 'postgres:16.13' } as const;

// Docker Hub's minio/minio and quay.io/minio/minio were withdrawn; the Bitnami legacy build is the pinned MinIO server.
export const MINIO_IMAGE = 'bitnamilegacy/minio:2025.7.23-debian-12-r5';
