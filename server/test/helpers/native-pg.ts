import { spawn } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import type { PgEndpoint } from '../../src/config.js';

/**
 * Postgres for the integration tests on a machine without Docker: BASALT_TEST_PG_HOME names a folder holding 13/, 16/,
 * 17/, 18/ and 19/, each a Postgres install (bin, lib, share) of the version images.ts names. Tests that need a Linux container
 * (the entrypoint, init.sh) still need Docker. native-setup.ts makes the template each server is copied from, so servers
 * of one version share a system identifier.
 */
export const NATIVE_PG_HOME = process.env.BASALT_TEST_PG_HOME ?? null;
export const TEMPLATE_PASSWORD = 'template';
export const nativeTemplate = (major: number): string => path.join(NATIVE_PG_HOME!, `template-${major}`);

const EXE = process.platform === 'win32' ? '.exe' : '';

export function nativeTool(major: number, tool: string): string {
  const file = path.join(NATIVE_PG_HOME!, String(major), 'bin', `${tool}${EXE}`);
  if (!existsSync(file)) throw new Error(`BASALT_TEST_PG_HOME has no ${tool} for Postgres ${major}: ${file}`);
  return file;
}

/** pg_ctl with no pipes: the server it starts would inherit them, and on Windows keep us waiting for as long as it runs. */
function pgCtl(major: number, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(nativeTool(major, 'pg_ctl'), args, { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_ctl ${args[0]} exited with ${code}`))));
  });
}

/** Stops a server whatever state it is in: without pg_ctl's help, by the process id in its own postmaster.pid. */
async function stopServer(major: number, data: string): Promise<void> {
  try {
    await pgCtl(major, ['stop', '-m', 'immediate', '-w', '-D', data]);
  } catch {
    const pid = Number((await readFile(path.join(data, 'postmaster.pid'), 'utf8').catch(() => '')).split('\n')[0]);
    if (pid > 0) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
  }
}

/** `<network>/<alias>`: where a server's container name would lead on that Docker network. */
const aliases = new Map<string, PgEndpoint>();
export function nativeEndpoint(network: string, alias: string): PgEndpoint {
  const ep = aliases.get(`${network}/${alias}`);
  if (!ep) throw new Error(`No native Postgres is known as ${alias} on ${network}`);
  return ep;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

export async function startNativePg(
  major: number, password: string, name?: { network: string; alias: string },
): Promise<{ endpoint: PgEndpoint; stop(): Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), `basalt-pg${major}-`));
  const data = path.join(dir, 'data');
  try {
    // The async copy is many times slower on Windows.
    cpSync(nativeTemplate(major), data, { recursive: true });
    const port = await freePort();
    await writeFile(path.join(data, 'postgresql.auto.conf'), [
      `port = ${port}`, "listen_addresses = '127.0.0.1'", "unix_socket_directories = ''",
      "shared_preload_libraries = 'pg_stat_statements'", 'password_encryption = scram-sha-256', 'fsync = off', "timezone = 'UTC'", "log_timezone = 'UTC'", '',
    ].join('\n'));
    await pgCtl(major, ['start', '-w', '-t', '60', '-D', data, '-l', path.join(dir, 'log')]);
    const endpoint = { host: '127.0.0.1', port };
    const admin = new Client({ ...endpoint, user: 'basalt_admin', password: TEMPLATE_PASSWORD, database: 'postgres' });
    await admin.connect();
    await admin.query(`alter role basalt_admin password ${admin.escapeLiteral(password)}`);
    await admin.end();
    if (name) aliases.set(`${name.network}/${name.alias}`, endpoint);
    return {
      endpoint,
      stop: async () => {
        if (name) aliases.delete(`${name.network}/${name.alias}`);
        await stopServer(major, data);
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
    };
  } catch (e) {
    await stopServer(major, data);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    throw e;
  }
}
