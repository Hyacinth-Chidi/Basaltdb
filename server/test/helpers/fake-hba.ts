import type { HbaStore } from '../../src/hba/store.js';
import type { AdminPools } from '../../src/servers/admin-pools.js';

/** An in-memory internet.conf per major; `failWrite(n)` makes the n-th write throw. */
export class MemoryHbaStore implements HbaStore {
  readonly files = new Map<number, string>();
  writes = 0;
  constructor(private readonly failWrite: (n: number) => boolean = () => false) {}
  async read(major: number): Promise<string | null> { return this.files.get(major) ?? null; }
  async write(major: number, content: string): Promise<void> {
    if (this.failWrite(++this.writes)) throw new Error('disk full');
    this.files.set(major, content);
  }
}

/** Pools whose rules check always passes and whose reloads answer from `reloads`, one per call (the last repeats). */
export function fakeHbaPools(reloads: Array<'ok' | 'false' | 'throw'>): { pools: AdminPools; calls: string[] } {
  const calls: string[] = [];
  let n = 0;
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('pg_hba_file_rules')) { calls.push('check'); return { rows: [] }; }
      if (sql.includes('pg_reload_conf')) {
        calls.push('reload');
        const r = reloads[Math.min(n++, reloads.length - 1)];
        if (r === 'throw') throw new Error('connection lost');
        return { rows: [{ ok: r === 'ok' }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { pools: { get: () => pool } as unknown as AdminPools, calls };
}
