import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { StderrCapture, spawnTool, ToolError } from '../src/backups/pg-tools.js';

/** Feeds `stderr` to a capture in `chunkSize`-byte pieces, as a pipe would, and returns the text errors carry. */
function errorTextOf(stderr: string, chunkSize = 700): string {
  const capture = new StderrCapture();
  const bytes = Buffer.from(stderr);
  for (let i = 0; i < bytes.length; i += chunkSize) capture.push(bytes.subarray(i, i + chunkSize));
  return capture.text();
}

const ERROR_LINE = 'pg_restore: error: could not execute query: ERROR:  relation "t" already exists';
const LONG_STATEMENT =
  `Command was: CREATE TABLE public.t (\n    v text,\n` +
  `    CONSTRAINT t_v_check CHECK ((v <> 'HEAD_MARK${'x'.repeat(4000)}TAIL_MARK'::text))\n);\n`;

describe('tool error text', () => {
  it('a failing statement over 2 KB still leads with its ERROR line and stays within 2 KB', () => {
    // 15-byte chunks split both "error:" and "ERROR:" across reads.
    const text = errorTextOf(`${ERROR_LINE}\n${LONG_STATEMENT}`, 15);
    expect(text.startsWith(`${ERROR_LINE}\n…\n`)).toBe(true);
    expect(text.endsWith("TAIL_MARK'::text))\n);")).toBe(true);
    expect(text).not.toContain('HEAD_MARK');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(text)).toBeGreaterThan(2000); // the end fills the rest of the budget
  });

  it('without an error line it is the plain end of stderr', () => {
    const stderr = `pg_dump: warning: ${'y'.repeat(3000)} END\n`;
    expect(errorTextOf(stderr)).toBe(stderr.slice(-2048).trim());
  });

  it('short stderr is unchanged', () => {
    expect(errorTextOf(`${ERROR_LINE}\n`)).toBe(ERROR_LINE);
  });

  it('an error line already inside the end is not repeated', () => {
    const stderr = `${'pg_restore: warning: noise\n'.repeat(200)}${ERROR_LINE}\n`;
    expect(errorTextOf(stderr)).toBe(stderr.slice(-2048).trim());
  });

  it('the leading error line is cut to 512 bytes', () => {
    const line = `pg_dump: error: ${'z'.repeat(1000)}`;
    const text = errorTextOf(`${line}\n${'w'.repeat(3000)}\n`);
    expect(text.startsWith(`${line.slice(0, 512)}\n…\nwww`)).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
  });
});

describe('stopping a tool', () => {
  // LocalPgTools.run returns spawnTool's ToolRun as it is, so this is production's kill().
  it('kill() ends a running tool: done rejects with a ToolError whose exitCode is null', async () => {
    const run = spawnTool('pg_dump', process.execPath, ['-e', 'process.stdout.write("PGDMP"); setInterval(() => {}, 1000)'], process.env);
    run.stdin.end();
    await once(run.stdout, 'data');
    run.kill();
    const err = await run.done.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({ exitCode: null, stderrTail: '', message: 'pg_dump failed: stopped by SIGTERM' });
  });
});
