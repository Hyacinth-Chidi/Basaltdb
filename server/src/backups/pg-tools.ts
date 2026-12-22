import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { Config, PgEndpoint } from '../config.js';
import { PINNED_SEARCH_PATH } from '../servers/admin-pools.js';

export type PgTool = 'pg_dump' | 'pg_restore';
export interface ToolTarget { major: number; database: string }
export interface ToolRun {
  stdin: Writable;
  stdout: Readable;
  /** Resolves when the tool exits with 0; otherwise rejects with a ToolError. */
  done: Promise<void>;
  kill(): void;
}

/** Error messages carry at most this much of a tool's stderr: its end, where the error is. */
export const STDERR_TAIL_BYTES = 2048;

export class ToolError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly stderrTail: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface PgTools {
  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun;
}

/** Custom format only, never plain SQL. Owners and grants come from the restoring role, not from the archive. */
export const DUMP_ARGS: readonly string[] = Object.freeze(['-Fc', '--no-owner', '--no-acl', '--lock-wait-timeout=60s']);

/**
 * pg_restore does `SET ROLE <role>`, so everything it creates belongs to the project role from the start and no
 * attacker-shaped object (a SECURITY DEFINER function, say) is ever owned by the superuser. `null` is only for Basalt's
 * own metadata database, which belongs to basalt_admin. One transaction, stopped at the first error: a restore that
 * fails leaves nothing behind.
 *
 * A dump of a database the project role fully owns restores as that role without any TOC entry filtered out
 * (pg-tools.int.test.ts restores one with a trusted extension, a SECURITY DEFINER function, a view, sequences and an
 * expression index), so no `pg_restore -l` / `-L` list is needed.
 */
export function restoreArgs(role: string | null): string[] {
  return ['--no-owner', '--no-acl', ...(role === null ? [] : [`--role=${role}`]), '--single-transaction', '--exit-on-error'];
}

/**
 * A tool's whole environment, built from scratch: nothing else from process.env (PGSSLMODE, PGPASSFILE, PGSERVICE…)
 * reaches it, and the password is never in its arguments. The search_path is pinned in the startup packet, which
 * outranks the project's own `ALTER DATABASE/ROLE … SET`, as for AdminPools.withDatabase.
 */
export function toolEnv(endpoint: PgEndpoint, user: string, password: string, database: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    PGHOST: endpoint.host,
    PGPORT: String(endpoint.port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: '10',
    PGAPPNAME: 'basalt',
    PGOPTIONS: PINNED_SEARCH_PATH,
  };
}

/** `args`, then `-d <database>` (pg_restore restores into a database only when given one). */
export function toolArgs(target: ToolTarget, args: readonly string[]): string[] {
  // libpq reads a dbname with `=`, or a postgres:// URI, as connection settings that override the environment.
  if (target.database === '' || target.database.includes('=') || /^postgres(ql)?:\/\//i.test(target.database)) {
    throw new Error(`Refusing database name ${JSON.stringify(target.database)} for a tool session`);
  }
  return [...args, '-d', target.database];
}

/** The last STDERR_TAIL_BYTES of `bytes` as text, starting on a whole character. */
function tailText(bytes: Buffer): string {
  const fit = (b: Buffer): Buffer => {
    let i = Math.max(0, b.length - STDERR_TAIL_BYTES);
    while (i < b.length && (b[i]! & 0xc0) === 0x80) i++;
    return b.subarray(i);
  };
  // Invalid bytes decode to U+FFFD (3 bytes each), so cut once more after decoding to stay within the limit.
  return fit(Buffer.from(fit(bytes).toString('utf8'))).toString('utf8').trim();
}

/** Starts `command` with piped stdio and turns its exit into `done`. The tests' Docker runner shares it. */
export function spawnTool(tool: PgTool, command: string, args: string[], env: NodeJS.ProcessEnv): ToolRun {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = Buffer.alloc(0);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk]);
    if (stderr.length > STDERR_TAIL_BYTES) stderr = stderr.subarray(stderr.length - STDERR_TAIL_BYTES);
  });
  // A tool that fails stops reading its input, so writes then fail with EPIPE; `done` reports the actual failure.
  child.stdin.on('error', () => {});
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return; // not a failed start (say, a failed kill): 'close' still reports the exit
      const message = err.code === 'ENOENT' ? `${tool} isn't installed in this container` : `${tool} couldn't start: ${err.message}`;
      reject(new ToolError(message, null, ''));
    });
    child.on('close', (code, signal) => {
      if (code === 0) return resolve();
      const stderrTail = tailText(stderr);
      const why = stderrTail !== '' ? stderrTail : signal !== null ? `stopped by ${signal}` : `exit code ${code}`;
      reject(new ToolError(`${tool} failed: ${why}`, code, stderrTail));
    });
  });
  // A caller that settles on a stream error first must not turn this rejection into an unhandled one.
  done.catch(() => {});
  return { stdin: child.stdin, stdout: child.stdout, done, kill: () => void child.kill() };
}

/** Runs the tools installed in this container (postgresql-client-<newest>) against config.pgEndpoints[major]. */
export class LocalPgTools implements PgTools {
  constructor(private readonly config: Config) {}

  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun {
    const endpoint = this.config.pgEndpoints[target.major];
    if (!endpoint) throw new Error(`No Postgres endpoint configured for version ${target.major}`);
    const env = toolEnv(endpoint, this.config.pgAdminUser, this.config.pgAdminPassword, target.database);
    return spawnTool(tool, tool, toolArgs(target, args), env);
  }
}
