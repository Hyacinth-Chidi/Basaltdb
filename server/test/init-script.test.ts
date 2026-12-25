import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const SCRIPT = fileURLToPath(new URL('../../deploy/init.sh', import.meta.url));
/** Git's bash on Windows, where plain `bash` may be WSL's. */
const BASH = process.platform !== 'win32' ? 'bash'
  : ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe'].find((p) => existsSync(p)) ?? null;

/** The docker CLI as init.sh and basaltdb-boot see it. `net`: what `network inspect` says; none: no such network. */
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$*" in
  "network inspect dokploy-network --format "*) printf '%s\\n' "$FAKE_NET" ;;
  "network inspect dokploy-network") [ -n "$FAKE_NET" ] ;;
  "network create dokploy-network") ;;
  "ps -aq --filter label=basalt.stack "*) printf 'failed\\nstopped\\n' ;;
  "inspect -f {{.State.Error}} failed") [ -e "$FAKE_LOG.up" ] || echo 'network dokploy-network not found' ;;
  "inspect -f {{.State.Error}} stopped") echo ;;
  "start failed") touch "$FAKE_LOG.up" ;;
  *) echo "fake docker: unexpected: $*" >&2; exit 2 ;;
esac
`;

describe.skipIf(BASH === null)('deploy/init.sh', () => {
  let dir: string;
  const posix = (p: string): string => p.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'basalt-init-'));
    mkdirSync(path.join(dir, 'bin'));
    // Alone, as it is copied to a VPS.
    copyFileSync(SCRIPT, path.join(dir, 'init.sh'));
    writeFileSync(path.join(dir, 'bin', 'docker'), FAKE_DOCKER);
    chmodSync(path.join(dir, 'bin', 'docker'), 0o755);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const sh = (args: string[], net: string) => {
    const r = spawnSync(BASH!, ['-c', `export PATH="${posix(dir)}/bin:$PATH"; exec bash "$@"`, '-', ...args], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, FAKE_NET: net, FAKE_LOG: `${posix(dir)}/log`, BASALT_INIT_ROOT: `${posix(dir)}/root` },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const init = (args: string[], net = '10.0.1.0/24 10.0.1.1') => sh(['init.sh', ...args], net);
  const env = (): Record<string, string> => Object.fromEntries(
    readFileSync(path.join(dir, '.env'), 'utf8').split('\n').filter((l) => /^[A-Z]/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );

  it('makes settings the dashboard accepts, and prints them to paste into Dokploy', () => {
    const r = init(['db.example.com']);
    expect(r.code, r.err).toBe(0);
    const made = env();
    expect(made).toMatchObject({
      BASALT_PUBLIC_ORIGIN: 'https://db.example.com', BASALT_PG_VERSIONS: '18', BASALT_PG_PRIMARY_VERSION: '18', COMPOSE_PROFILES: 'pg18',
      BASALT_NET_SUBNET: '10.0.1.0/24', BASALT_NET_GATEWAY: '10.0.1.1',
    });
    expect(made.TZ).toMatch(/\S/);
    expect(loadConfig(made)).toMatchObject({ publicOrigin: 'https://db.example.com', pgVersions: [18], netSubnet: '10.0.1.0/24' });
    const pasted = r.out.split(/^-{80}$/m)[1]!.trim().split('\n');
    expect(pasted).toEqual(Object.entries(made).map(([k, v]) => `${k}=${v}`));
  });

  it('run again, keeps every secret and choice, and takes a new domain or network', () => {
    init(['db.example.com']);
    writeFileSync(path.join(dir, '.env'), readFileSync(path.join(dir, '.env'), 'utf8')
      .replace(/^BASALT_PG_VERSIONS=.*$/m, 'BASALT_PG_VERSIONS=17,18').replace(/^COMPOSE_PROFILES=.*$/m, 'COMPOSE_PROFILES=pg17,pg18'));
    const before = env();
    expect(init([], '10.0.5.0/24 10.0.5.1').code).toBe(0);
    expect(env()).toEqual({ ...before, BASALT_NET_SUBNET: '10.0.5.0/24', BASALT_NET_GATEWAY: '10.0.5.1' });
    expect(init(['https://new.example.com/']).code).toBe(0);
    expect(env()).toEqual({ ...before, BASALT_PUBLIC_ORIGIN: 'https://new.example.com' });
  });

  it('refuses without a domain, without Dokploy, and a domain that isn’t one', () => {
    expect(init([])).toMatchObject({ code: 2, err: expect.stringContaining('bash init.sh db.example.com') });
    expect(init(['db.example.com'], '')).toMatchObject({ code: 1, err: expect.stringContaining('Install Dokploy first') });
    for (const bad of ['db', 'db.example.com/x', 'a b.com', 'http://db.example.com']) expect(init([bad]).code, bad).toBe(2);
  });

  it.each(['100.64.0.0/16 100.64.0.1', '8.8.0.0/16 8.8.0.1', '10.1.2.0/31 10.1.2.0'])('refuses a network that isn’t private: %s', (net) => {
    const r = init(['db.example.com'], net);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`has the subnet ${net.split(' ')[0]}, which is not a private range from /8 to /30`);
    expect(env().BASALT_NET_SUBNET).toBeUndefined();
  });

  it('installs a service that starts what Docker failed to start after a reboot, and nothing that was stopped', () => {
    expect(init(['db.example.com']).code).toBe(0);
    const at = (p: string): string => readFileSync(path.join(dir, 'root', p), 'utf8');
    expect(at('etc/systemd/system/basaltdb-boot.service')).toContain('ExecStart=/usr/local/sbin/basaltdb-boot');
    expect(at('etc/systemd/system/basaltdb-boot.timer')).toMatch(/OnBootSec=30s[\s\S]*WantedBy=timers\.target/);
    rmSync(path.join(dir, 'log'));
    const r = sh(['root/usr/local/sbin/basaltdb-boot', '3'], '10.0.1.0/24 10.0.1.1');
    expect(r).toMatchObject({ code: 0, out: 'Started failed\n' });
    expect(readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter((l) => l.startsWith('start'))).toEqual(['start failed']);
  });

  it('--local makes the network itself, and installs nothing', () => {
    copyFileSync(fileURLToPath(new URL('../../deploy/.env.example', import.meta.url)), path.join(dir, '.env.example'));
    // The fake says the new network has no subnet yet, so it stops there: after creating it, before installing anything.
    init(['--local'], '');
    expect(readFileSync(path.join(dir, 'log'), 'utf8')).toContain('network create dokploy-network');
    const r = init(['--local']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Setup token');
    expect(env()).toMatchObject({ BASALT_PG_VERSIONS: '17,18', COMPOSE_PROFILES: 'pg17,pg18' });
    expect(existsSync(path.join(dir, 'root'))).toBe(false);
  });
});
