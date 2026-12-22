import type { ServerView, VersionOption } from '@basalt/shared';

/**
 * The Postgres majors deploy/docker-compose.yml has a `basalt-pg<major>` service (and `pg<major>` profile) for.
 * Keep in step with that file when a version is added.
 */
export const COMPOSE_PG_VERSIONS = [17, 18, 19] as const;

/** Servers that are turned on (anything but `disabled`), and how many of those answered the last probe. */
export function countServers(servers: ServerView[]): { enabled: number; online: number } {
  const enabled = servers.filter((s) => s.status !== 'disabled');
  return { enabled: enabled.length, online: enabled.filter((s) => s.status === 'online').length };
}

/** Basalt's own servers that are turned on, lowest version first. */
export function enabledManagedServers(servers: ServerView[]): ServerView[] {
  return servers
    .filter((s) => s.kind === 'managed' && s.status !== 'disabled')
    .sort((a, b) => a.majorVersion - b.majorVersion);
}

/**
 * The two deploy/.env lines that turn on the lowest version that isn't on yet, given the versions that are.
 * Null when every version the Compose file defines is already on.
 */
export function turnOnVersionLines(enabled: number[]): { major: number; env: string } | null {
  const major = COMPOSE_PG_VERSIONS.find((v) => !enabled.includes(v));
  if (major === undefined) return null;
  const versions = [...new Set([...enabled, major])].sort((a, b) => a - b);
  return {
    major,
    env: `BASALT_PG_VERSIONS=${versions.join(',')}\nCOMPOSE_PROFILES=${versions.map((v) => `pg${v}`).join(',')}`,
  };
}

/** The New project dialog's pre-selected version: the online one tagged Recommended, else the first online one. */
export function preselectedVersion(versions: VersionOption[]): number | null {
  const online = versions.filter((v) => v.status === 'online');
  return (online.find((v) => v.tag === 'recommended') ?? online[0])?.majorVersion ?? null;
}
