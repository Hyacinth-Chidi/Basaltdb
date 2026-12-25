import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { NATIVE_PG_HOME, nativeTemplate, nativeTool, TEMPLATE_PASSWORD } from './native-pg.js';

/** Vitest global setup without Docker: initdb runs once per version, and each test server starts from a copy of its result. */
export default async function setup(): Promise<void> {
  if (!NATIVE_PG_HOME) return;
  await Promise.all([13, 16, 17, 18, 19].map(async (major) => {
    const dir = nativeTemplate(major);
    if (existsSync(dir)) return;
    const partial = `${dir}.partial`;
    const pwfile = path.join(NATIVE_PG_HOME!, `pw-${major}`);
    await rm(partial, { recursive: true, force: true });
    await writeFile(pwfile, TEMPLATE_PASSWORD);
    try {
      await promisify(execFile)(nativeTool(major, 'initdb'), [
        '-D', partial, '-U', 'basalt_admin', `--pwfile=${pwfile}`, '--auth=scram-sha-256', '-E', 'UTF8', '--locale=C', '--no-sync',
      ], { windowsHide: true });
      await rename(partial, dir);
    } finally {
      await rm(pwfile, { force: true });
    }
  }));
}
