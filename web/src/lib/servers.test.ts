import type { ServerStatus, ServerView } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { countServers, enabledManagedServers, turnOnVersionLines } from './servers';

function server(name: string, status: ServerStatus, kind: ServerView['kind'] = 'managed', majorVersion = 18): ServerView {
  return {
    id: 1, name, kind, majorVersion, isPrimary: false, host: name, port: 5432, status, statusDetail: null,
    versionString: null, uptimeSeconds: null, connections: null, maxConnections: null, sharedBuffers: null, lastCheckedAt: null,
    projectCount: 0, publishedPort: null,
  };
}

describe('countServers', () => {
  it('counts every server that is turned on, and those of them online', () => {
    const servers = [
      server('a', 'online'),
      server('b', 'offline'),
      server('c', 'version-mismatch'),
      server('d', 'disabled'),
      server('e', 'online', 'connected'),
    ];
    expect(countServers(servers)).toEqual({ enabled: 4, online: 2 });
  });
  it('is zero for no servers', () => {
    expect(countServers([])).toEqual({ enabled: 0, online: 0 });
  });
});

describe('enabledManagedServers', () => {
  it('keeps managed servers that are turned on, in version order', () => {
    const servers = [
      server('basalt-pg18', 'online', 'managed', 18),
      server('basalt-pg17', 'offline', 'managed', 17),
      server('basalt-pg19', 'disabled', 'managed', 19),
      server('legacy', 'online', 'connected', 16),
    ];
    expect(enabledManagedServers(servers).map((s) => s.name)).toEqual(['basalt-pg17', 'basalt-pg18']);
  });
});

describe('turnOnVersionLines', () => {
  it('adds the lowest version that is not on yet to both lines', () => {
    expect(turnOnVersionLines([17, 18])).toEqual({
      major: 19,
      env: 'BASALT_PG_VERSIONS=17,18,19\nCOMPOSE_PROFILES=pg17,pg18,pg19',
    });
    expect(turnOnVersionLines([18])).toEqual({
      major: 17,
      env: 'BASALT_PG_VERSIONS=17,18\nCOMPOSE_PROFILES=pg17,pg18',
    });
  });
  it('is null when every version the install defines is already on', () => {
    expect(turnOnVersionLines([17, 18, 19])).toBeNull();
  });
});
