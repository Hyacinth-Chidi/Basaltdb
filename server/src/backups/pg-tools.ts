import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { Config, PgEndpoint } from '../config.js';
import { PINNED_SEARCH_PATH } from '../servers/admin-pools.js';

export type PgTool = 'pg_dump' | 'pg_restore';
/**
 * `login`: the user the tool authenticates as, instead of the admin from config. A project restore logs in as the
 * project role (see restoreArgs); pg_dump and the metadata restore use the admin. `endpoint`: where the server is, for
 * a connected one (whose login is always given: AdminPools.toolTarget).
 */
export interface ToolTarget { major: number; database: string; login?: { user: string; password: string }; endpoint?: PgEndpoint }
export interface ToolRun {
  stdin: Writable;
  stdout: Readable;
  /** Resolves when the tool exits with 0; otherwise rejects with a ToolError. */
  done: Promise<void>;
  kill(): void;
}

/** Error messages carry at most this much of a tool's stderr (see errorText). */
const STDERR_BUDGET_BYTES = 2048;
/** The most of the first error line that errorText puts in front of the end of stderr. */
const LEAD_BYTES = 512;
const ERROR_MARK = /error:|ERROR:/;
const LEAD_SEPARATOR = '\n…\n';

export class ToolError extends Error {
  /** `stderrTail`: the part of stderr error messages carry, ≤ 2 KB (errorText). */
  constructor(message: string, readonly exitCode: number | null, readonly stderrTail: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface PgTools {
  /**
   * Starts the tool; its failures arrive through `done`. It can also throw synchronously, before anything starts:
   * for a version with no configured endpoint, or a database name a tool session refuses (toolArgs).
   */
  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun;
}

/** Custom format only, never plain SQL. Owners and grants come from the restoring role, not from the archive. */
export const DUMP_ARGS: readonly string[] = Object.freeze(['-Fc', '--no-owner', '--no-acl', '--lock-wait-timeout=60s']);

/**
 * An adopted project's dump keeps owners and grants: other roles on its server may hold some, and a restore over it
 * must bring them back. Restored as new, they are left out again (restoreArgs).
 */
export const ADOPTED_DUMP_ARGS: readonly string[] = Object.freeze(['-Fc', '--lock-wait-timeout=60s']);
/** A restore over an adopted project, by its server's superuser: only that can put other roles' owners and grants back. */
export const ADOPTED_RESTORE_ARGS: readonly string[] = Object.freeze(['--single-transaction', '--exit-on-error']);

/**
 * One transaction, stopped at the first error: a restore that fails leaves nothing behind. A project restore passes
 * `null` and logs in as the project role (ToolTarget.login), so the archive's SQL runs in that role's own session and
 * everything it creates belongs to the role. `--role` is no boundary: pg_restore still runs the archive in the
 * admin's session after `SET ROLE`, and a function the archive runs (a CHECK during COPY, say) can `RESET ROLE` back
 * to the superuser. `null` with the admin's login is only for Basalt's own metadata database.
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

const isContinuation = (byte: number): boolean => (byte & 0xc0) === 0x80;

/** Decoded and re-encoded: invalid bytes become U+FFFD (3 bytes each), so cuts are counted in valid UTF-8. */
const utf8 = (b: Buffer): Buffer => Buffer.from(b.toString('utf8'));

/** The last `max` bytes of `b` as text, starting on a whole character. */
function lastBytes(b: Buffer, max: number): string {
  let skip = 0;
  while (skip < b.length && isContinuation(b[skip]!)) skip++; // a tail can start inside a character
  const text = utf8(b.subarray(skip));
  let start = Math.max(0, text.length - max);
  while (start < text.length && isContinuation(text[start]!)) start++;
  return text.subarray(start).toString('utf8');
}

/** The first `max` bytes of `b` as text, ending on a whole character. */
function firstBytes(b: Buffer, max: number): string {
  const text = utf8(b);
  let end = Math.min(text.length, max);
  while (end > 0 && end < text.length && isContinuation(text[end]!)) end--;
  return text.subarray(0, end).toString('utf8');
}

interface StderrSummary { total: number; tail: Buffer; firstError: { at: number; line: Buffer } | null }

/**
 * The part of a tool's stderr that error messages carry, at most 2 KB: all of it if it fits, otherwise its end. When
 * the first error line isn't inside that end (pg_restore echoes a failing statement after the error, so a long one
 * would push the error out), the end is led by that line, cut to 512 bytes, and "…".
 */
function errorText(s: StderrSummary): string {
  if (s.firstError === null || s.firstError.at >= s.total - STDERR_BUDGET_BYTES) {
    return lastBytes(s.tail, STDERR_BUDGET_BYTES).trim();
  }
  const lead = firstBytes(s.firstError.line, LEAD_BYTES).trim();
  const room = STDERR_BUDGET_BYTES - Buffer.byteLength(lead) - Buffer.byteLength(LEAD_SEPARATOR);
  return `${lead}${LEAD_SEPARATOR}${lastBytes(s.tail, room).trim()}`;
}

/**
 * What errorText needs of a tool's stderr, in bounded memory however much the tool writes: its length, its last 2 KB,
 * and the offset and first 512 bytes of its first line containing "error:" or "ERROR:".
 */
export class StderrCapture {
  private total = 0;
  private tail = Buffer.alloc(0);
  private firstError: StderrSummary['firstError'] = null;
  // The line being read: its offset, its first LEAD_BYTES, whether a mark was seen in it, and its last 5 characters
  // (a mark split across two reads is still found).
  private lineAt = 0;
  private lineStart = Buffer.alloc(0);
  private lineMarked = false;
  private carry = '';

  push(chunk: Buffer): void {
    if (this.firstError === null) this.scan(chunk);
    this.total += chunk.length;
    this.tail = Buffer.concat([this.tail, chunk]);
    if (this.tail.length > STDERR_BUDGET_BYTES) this.tail = this.tail.subarray(this.tail.length - STDERR_BUDGET_BYTES);
  }

  text(): string {
    // A last line without a newline counts too.
    const firstError = this.firstError ?? (this.lineMarked ? { at: this.lineAt, line: this.lineStart } : null);
    return errorText({ total: this.total, tail: this.tail, firstError });
  }

  private scan(chunk: Buffer): void {
    for (let from = 0; ;) {
      const nl = chunk.indexOf(0x0a, from);
      const part = chunk.subarray(from, nl === -1 ? chunk.length : nl);
      if (this.lineStart.length < LEAD_BYTES) {
        this.lineStart = Buffer.concat([this.lineStart, part.subarray(0, LEAD_BYTES - this.lineStart.length)]);
      }
      const seen = this.carry + part.toString('latin1');
      this.lineMarked ||= ERROR_MARK.test(seen);
      this.carry = seen.slice(-5);
      if (nl === -1) return;
      if (this.lineMarked) {
        this.firstError = { at: this.lineAt, line: this.lineStart };
        return;
      }
      this.lineAt = this.total + nl + 1; // `total` doesn't count this chunk yet
      this.lineStart = Buffer.alloc(0);
      this.carry = '';
      from = nl + 1;
    }
  }
}

/** Starts `command` with piped stdio and turns its exit into `done`. The tests' Docker runner shares it. */
export function spawnTool(tool: PgTool, command: string, args: string[], env: NodeJS.ProcessEnv): ToolRun {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const stderr = new StderrCapture();
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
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
      const stderrTail = stderr.text();
      const why = stderrTail !== '' ? stderrTail : signal !== null ? `stopped by ${signal}` : `exit code ${code}`;
      reject(new ToolError(`${tool} failed: ${why}`, code, stderrTail));
    });
  });
  // A caller that settles on a stream error first must not turn this rejection into an unhandled one.
  done.catch(() => {});
  return { stdin: child.stdin, stdout: child.stdout, done, kill: () => void child.kill() };
}

const SHUTTING_DOWN = 'Basaltdb is shutting down';

/**
 * Wraps the tools (LocalPgTools in the app) so that shutdown can stop them: stop() kills every run still going, whose
 * failure then says it was stopped for the shutdown, and from then on run() refuses to start a tool.
 */
export class StoppablePgTools implements PgTools {
  private readonly live = new Set<ToolRun>();
  private stopped = false;

  constructor(private readonly inner: PgTools) {}

  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun {
    if (this.stopped) throw new Error(SHUTTING_DOWN);
    const run = this.inner.run(tool, target, args);
    this.live.add(run);
    const forget = (): void => void this.live.delete(run);
    run.done.then(forget, forget);
    const done = run.done.catch((e: unknown) => {
      if (this.stopped) throw new ToolError(`${tool} was stopped because ${SHUTTING_DOWN}`, null, '');
      throw e;
    });
    done.catch(() => {}); // as spawnTool's: the caller handles it
    return { ...run, done };
  }

  stop(): void {
    this.stopped = true;
    for (const run of this.live) run.kill();
  }
}

/**
 * Which client's tools a server gets: the newest, except that a server older than 17 needs the 16 ones, because
 * pg_restore from 17 on always sends a setting (transaction_timeout) that older servers refuse. Only connected servers
 * are that old. One client makes and restores a server's backups, since pg_restore can't read a newer pg_dump's archive.
 */
export const OLD_CLIENT = 16;
export const usesOldClient = (major: number): boolean => major <= OLD_CLIENT;

/** Runs the tools installed in this container (the newest postgresql-client, and postgresql-client-16) against config.pgEndpoints[major]. */
export class LocalPgTools implements PgTools {
  constructor(private readonly config: Config) {}

  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun {
    const endpoint = target.endpoint ?? this.config.pgEndpoints[target.major];
    if (!endpoint) throw new Error(`No Postgres endpoint configured for version ${target.major}`);
    const login = target.login ?? { user: this.config.pgAdminUser, password: this.config.pgAdminPassword };
    const env = toolEnv(endpoint, login.user, login.password, target.database);
    const dir = usesOldClient(target.major) ? this.config.oldPgToolsDir : null;
    return spawnTool(tool, dir === null ? tool : path.join(dir, tool), toolArgs(target, args), env);
  }
}
