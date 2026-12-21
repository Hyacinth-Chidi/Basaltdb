import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface HbaStore {
  read(major: number): Promise<string | null>;
  write(major: number, content: string): Promise<void>;
}

/** The server has not created its `basalt/` directory yet (it never started with the current entrypoint). */
export class HbaNotReadyError extends Error {
  constructor(public readonly major: number, dir: string) {
    super(`pg_hba directory ${dir} for Postgres ${major} does not exist yet`);
    this.name = 'HbaNotReadyError';
  }
}

/** Reads and writes `<dir>/<major>/basalt/internet.conf` on the volume shared with the Postgres server. */
export class FileHbaStore implements HbaStore {
  constructor(private readonly dir: string) {}

  private baseDir(major: number): string {
    return path.join(this.dir, String(major), 'basalt');
  }

  async read(major: number): Promise<string | null> {
    try {
      return await fs.readFile(path.join(this.baseDir(major), 'internet.conf'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async write(major: number, content: string): Promise<void> {
    const base = this.baseDir(major);
    const tmp = path.join(base, `.internet.conf.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmp, content, { mode: 0o644 });
      await fs.chmod(tmp, 0o644);
      await fs.rename(tmp, path.join(base, 'internet.conf'));
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !(await exists(base))) throw new HbaNotReadyError(major, base);
      throw e;
    }
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(() => true, () => false);
}
