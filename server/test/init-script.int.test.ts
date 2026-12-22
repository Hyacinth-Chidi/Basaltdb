import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PG_IMAGES } from './helpers/images.js';

const deploy = (file: string) => fileURLToPath(new URL(`../../deploy/${file}`, import.meta.url));

/** Stands in for the docker CLI: basalt_net exists and has the subnet and gateway in FAKE_SUBNET / FAKE_GATEWAY. */
const FAKE_DOCKER = `#!/bin/sh
case "$*" in
  "network inspect basalt_net") exit 0 ;;
  "network inspect basalt_net --format "*) printf '%s %s\\n' "$FAKE_SUBNET" "$FAKE_GATEWAY" ;;
  *) echo "fake docker: unexpected: $*" >&2; exit 2 ;;
esac
`;

// deploy/init.sh, run in a throwaway container (bash, openssl) against a copy of .env.example, never deploy/.env.
describe('deploy/init.sh', () => {
  let box: StartedTestContainer;
  beforeAll(async () => {
    box = await new GenericContainer(PG_IMAGES[18]).withCommand(['sleep', 'infinity']).start();
  }, 120_000);
  afterAll(async () => { await box?.stop(); });

  const runInit = async (subnet: string, gateway: string) => {
    const dir = `/work-${subnet.replace(/[^0-9]/g, '-')}`;
    await box.copyFilesToContainer([
      { source: deploy('init.sh'), target: `${dir}/init.sh` },
      { source: deploy('.env.example'), target: `${dir}/.env.example` },
    ]);
    await box.copyContentToContainer([{ content: FAKE_DOCKER, target: `${dir}/bin/docker`, mode: 0o755 }]);
    const r = await box.exec(['bash', `${dir}/init.sh`], {
      env: { PATH: `${dir}/bin:/usr/local/bin:/usr/bin:/bin`, FAKE_SUBNET: subnet, FAKE_GATEWAY: gateway },
    });
    const env = (await box.exec(['cat', `${dir}/.env`])).stdout;
    return { exitCode: r.exitCode, stderr: r.stderr, env };
  };

  it('records a private basalt_net subnet and gateway', async () => {
    const r = await runInit('172.30.0.0/16', '172.30.0.1');
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.env).toMatch(/^BASALT_NET_SUBNET=172\.30\.0\.0\/16$/m);
    expect(r.env).toMatch(/^BASALT_NET_GATEWAY=172\.30\.0\.1$/m);
  });

  it.each([['100.64.0.0/16', '100.64.0.1'], ['8.8.0.0/16', '8.8.0.1'], ['10.1.2.0/31', '10.1.2.0']])(
    'refuses basalt_net %s and says how to recreate it with a private --subnet',
    async (subnet, gateway) => {
      const r = await runInit(subnet, gateway);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain(`basalt_net has the subnet ${subnet}, which is not a private range from /8 to /30`);
      expect(r.stderr).toContain('docker network create --subnet ');
      expect(r.stderr).toContain('never add -v');
      expect(r.env).not.toContain(`BASALT_NET_SUBNET=${subnet}`);
    },
  );
});
