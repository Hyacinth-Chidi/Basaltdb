// Must equal the tags in deploy/docker-compose.yml.
export const PG_IMAGES = {
  17: 'postgres:17.12',
  18: 'postgres:18.7',
  19: 'postgres:19.0',
} as const;
