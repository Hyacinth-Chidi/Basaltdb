import { describe, expect, it } from 'vitest';
import { HbaManager } from '../src/hba/manager.js';
import { renderInternetRules } from '../src/hba/render.js';
import { fakeHbaPools as fakePools, MemoryHbaStore as MemoryStore } from './helpers/fake-hba.js';

const a = { dbName: 'app_a', roleName: 'app_a' };
const b = { dbName: 'app_b', roleName: 'app_b' };

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe('HbaManager reload failures', () => {
  it('a reload that throws restores the previous file, reloads that, and fails', async () => {
    const store = new MemoryStore();
    store.files.set(18, renderInternetRules([a]));
    const { pools, calls } = fakePools(['throw', 'ok']);
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => [a, b], logger: quiet });
    await expect(hba.sync(18)).rejects.toThrow('connection lost');
    expect(store.files.get(18)).toBe(renderInternetRules([a]));
    expect(calls).toEqual(['check', 'reload', 'reload']);
  });

  it('a reload that returns false is a failure too', async () => {
    const store = new MemoryStore();
    store.files.set(18, renderInternetRules([a]));
    const { pools, calls } = fakePools(['false', 'ok']);
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => [a, b], logger: quiet });
    await expect(hba.sync(18)).rejects.toMatchObject({ status: 500, code: 'hba_failed' });
    expect(store.files.get(18)).toBe(renderInternetRules([a]));
    expect(calls).toEqual(['check', 'reload', 'reload']);
  });

  it('a failing second reload is logged and the first error surfaces', async () => {
    const errors: string[] = [];
    const store = new MemoryStore();
    store.files.set(18, renderInternetRules([]));
    const { pools } = fakePools(['false', 'throw']);
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => [a], logger: { ...quiet, error: (m) => errors.push(m) } });
    await expect(hba.sync(18)).rejects.toMatchObject({ code: 'hba_failed' });
    expect(store.files.get(18)).toBe(renderInternetRules([]));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Postgres 18');
  });

  it('does not reload when the previous file could not be put back', async () => {
    const errors: string[] = [];
    const store = new MemoryStore((n) => n === 2);
    store.files.set(18, renderInternetRules([]));
    const { pools, calls } = fakePools(['throw', 'ok']);
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => [a], logger: { ...quiet, error: (m) => errors.push(m) } });
    await expect(hba.sync(18)).rejects.toThrow('connection lost');
    // Reloading now would make the unconfirmed rules live.
    expect(calls).toEqual(['check', 'reload']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('must be fixed by hand');
  });

  it('a failed sync makes ensureSynced run again', async () => {
    const store = new MemoryStore();
    const { pools } = fakePools(['ok', 'false', 'false', 'ok']);
    let lists = 0;
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => { lists++; return [a]; }, logger: quiet });
    await hba.ensureSynced(18);
    await hba.ensureSynced(18);
    expect(lists).toBe(1);
    await expect(hba.sync(18)).rejects.toMatchObject({ code: 'hba_failed' });
    expect(lists).toBe(2);
    await hba.ensureSynced(18);
    expect(lists).toBe(3);
    await hba.ensureSynced(18);
    expect(lists).toBe(3);
  });
});
