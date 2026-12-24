import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BackupView, RestoreJobView } from '@basalt/shared';
import { adoptedDb, type AdoptedDb } from '../src/projects/adopted-db.js';
import { startConnectedTest, type ConnectedTest } from './helpers/connected.js';

let c: ConnectedTest;
let id: number;
/** What the replacement steps do in a test: by default, the real thing. */
let steps: Partial<AdoptedDb> = {};
const app = { user: 'Shop App', password: 'app-pw' };
const call = <K extends keyof AdoptedDb>(k: K): AdoptedDb[K] => ((...args: Parameters<AdoptedDb[K]>) =>
  ((steps[k] ?? adoptedDb[k]) as (...a: Parameters<AdoptedDb[K]>) => Promise<void>)(...args)) as AdoptedDb[K];

beforeAll(async () => {
  c = await startConnectedTest({
    adoptedDb: {
      createLike: call('createLike'), dressLike: call('dressLike'), moveAway: call('moveAway'), moveIn: call('moveIn'), putBackAdopted: call('putBackAdopted'),
    },
  });
  await c.sql('postgres', "create role \"Shop App\" login password 'app-pw'");
  await c.sql('postgres', 'create role auditor');
  await c.sql('postgres', "create role reader login password 'read-pw'");
  await c.sql('postgres', "create database \"Shop-DB\" owner \"Shop App\" template template0 encoding 'LATIN1' lc_collate 'C' lc_ctype 'C' connection limit 33");
  await c.sql('postgres', 'revoke connect on database "Shop-DB" from public');
  await c.sql('postgres', 'grant connect on database "Shop-DB" to reader');
  await c.sql('postgres', 'alter database "Shop-DB" set search_path to app, public');
  await c.sql('postgres', "alter database \"Shop-DB\" set timezone to 'Africa/Lagos'");
  // Would stop any load into a database that already had it.
  await c.sql('postgres', 'alter role reader in database "Shop-DB" set default_transaction_read_only to on');
  await c.sql('postgres', "comment on database \"Shop-DB\" is 'the owner''s shop'");
  await c.sql('Shop-DB', 'create schema app; create table app.orders (id int primary key, note text); insert into app.orders values (1, \'first\')', app);
  await c.sql('Shop-DB', 'create table app.audit (what text); alter table app.audit owner to auditor; grant usage on schema app to reader, auditor; grant select on app.audit to reader; insert into app.audit values (\'kept\')');
  id = await c.connect();
  await c.adopt(id, 'Shop-DB', 'shop', 'Shop App');
}, 300_000);
afterAll(async () => { await c?.close(); });
beforeEach(() => { steps = {}; });

const databases = async (): Promise<string[]> => (await c.sql('postgres', 'select datname::text as n from pg_database where not datistemplate order by 1')).map((r) => r.n as string);
const notes = async (): Promise<string[]> => (await c.sql('Shop-DB', 'select note from app.orders order by id', app)).map((r) => r.note as string);
/** Everything a restore over the database has to bring back, or leave as it was. */
const shape = async () => ({
  db: await c.sql('postgres', `select pg_get_userbyid(datdba)::text as owner, pg_encoding_to_char(encoding)::text as enc, datcollate::text as coll, datconnlimit as lim,
    datallowconn as open, shobj_description(oid, 'pg_database') as comment,
    (select array_agg(a.x order by a.x) from (select coalesce(nullif(e.grantee, 0)::regrole::text, 'PUBLIC') || ':' || e.privilege_type as x from aclexplode(datacl) e) a) as acl
    from pg_database where datname = 'Shop-DB'`),
  settings: await c.sql('postgres', `select coalesce(nullif(s.setrole, 0)::regrole::text, '') as role, s.setconfig from pg_db_role_setting s
    join pg_database d on d.oid = s.setdatabase where d.datname = 'Shop-DB' order by 1`),
  tables: await c.sql('Shop-DB', `select c.relname::text as name, c.relowner::regrole::text as owner, c.relacl::text as acl from pg_class c
    join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app' and c.relkind = 'r' order by 1`),
});

describe('restoring over an adopted database', () => {
  let good: BackupView;
  let before: Awaited<ReturnType<typeof shape>>;

  it('brings back data, other roles’ owners and grants, and the database’s own settings', async () => {
    before = await shape();
    good = await c.backup('shop');
    expect(good).toMatchObject({ status: 'succeeded', majorVersion: 17 });
    await c.sql('Shop-DB', 'drop table app.audit; insert into app.orders values (2, \'after the backup\')');

    const job = await c.restore(good.id, { mode: 'replace', confirmName: 'shop' });
    expect(job.error).toBeNull();
    expect(job).toMatchObject({ status: 'succeeded', preBackupId: expect.any(Number) });
    expect(await notes()).toEqual(['first']);
    expect(await shape()).toEqual(before);
    expect(await c.sql('Shop-DB', 'select what from app.audit', { user: 'reader', password: 'read-pw' })).toEqual([{ what: 'kept' }]);
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
    const pre = (await c.call('GET', '/api/projects/shop/backups')).json<{ entries: BackupView[] }>().entries.find((b) => b.id === job.preBackupId)!;
    expect(pre).toMatchObject({ kind: 'pre-restore', status: 'succeeded' });
  });

  it('a "Before restore" backup that fails puts the live database back', async () => {
    const { local } = c.t.deps.backups;
    const put = local.put.bind(local);
    local.put = async (key, ...rest) => {
      if (key.includes('pre-restore')) throw new Error('the disk broke');
      return put(key, ...rest);
    };
    try {
      const job = await c.restore(good.id, { mode: 'replace', confirmName: 'shop' });
      expect(job).toMatchObject({ status: 'failed', error: expect.stringContaining('The backup before the restore failed, so nothing was changed') });
    } finally {
      local.put = put;
    }
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
    expect(await shape()).toEqual(before);
    expect(await notes()).toEqual(['first']);
  });

  it('settings that can’t be copied stop it before the app is paused', async () => {
    let moved = false;
    steps = {
      dressLike: async () => { throw new Error('permission denied'); },
      moveAway: async (...a) => { moved = true; return adoptedDb.moveAway(...a); },
    };
    const job = await c.restore(good.id, { mode: 'replace', confirmName: 'shop' });
    expect(job.error).toMatch(/grants and settings .* nothing was changed: permission denied/);
    expect(moved).toBe(false);
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
  });

  it('a swap that fails puts the live database back', async () => {
    steps = { moveIn: async () => { throw new Error('no swap today'); } };
    const job = await c.restore(good.id, { mode: 'replace', confirmName: 'shop' });
    expect(job.error).toBe('Couldn\'t swap in the restored database, so shop was left as it was: no swap today');
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
    expect(await shape()).toEqual(before);
  });

  it('a swap that landed although it reported an error counts as restored', async () => {
    steps = { moveIn: async (...a) => { await adoptedDb.moveIn(...a); throw new Error('the reply was lost'); } };
    expect(await c.restore(good.id, { mode: 'replace', confirmName: 'shop' })).toMatchObject({ status: 'succeeded' });
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
  });

  it.each(['pre-backup', 'swapping'])('a restart at %s puts the live database back', async (step) => {
    const { rows: [p] } = await c.t.deps.meta.query<{ id: number }>("select id from project where name = 'shop'");
    const { rows: [job] } = await c.t.deps.meta.query<{ id: number }>(
      "insert into restore_job (backup_id, mode, source_project_id, target_project_id, target_name, step) values ($1, 'replace', $2, $2, 'shop', $3) returning id",
      [good.id, p!.id, step],
    );
    await c.sql('postgres', `create database basalt_restore_${job!.id}`);
    await c.sql('postgres', `alter database "Shop-DB" rename to basalt_old_${job!.id}`);
    // Its project is the only thing that leads back to the database.
    expect((await c.call('DELETE', '/api/projects/shop', { confirmName: 'shop' })).json().error).toBe('busy');

    await c.t.deps.restores.service.recoverInterrupted();
    expect(await databases()).toEqual(['Shop-DB', 'postgres']);
    expect(await notes()).toEqual(['first']);
    expect((await c.call('GET', `/api/restores/${job!.id}`)).json<RestoreJobView>()).toMatchObject({ status: 'failed', error: 'Interrupted by a restart' });
  });

  it('restores as new onto Basalt’s own server, as the new project’s own user', async () => {
    const job = await c.restore(good.id, { mode: 'new' });
    expect(job.error).toBeNull();
    const made = (await c.call('GET', `/api/projects/${job.targetName}`)).json();
    expect(made).toMatchObject({ source: 'created', majorVersion: 18, serverName: 'basalt-pg18', limitedReason: null });
    const run = await c.call('POST', `/api/projects/${job.targetName}/sql/run`, {
      runId: crypto.randomUUID(), sql: 'select o.note, a.what, pg_get_userbyid((select relowner from pg_class where oid = \'app.audit\'::regclass))::text from app.orders o, app.audit a', readOnly: true,
    });
    expect(run.json().rows.rows).toEqual([['first', 'kept', made.roleName]]);
  });

  it('the recovery list leaves adopted projects out', async () => {
    await c.t.deps.backups.service.writeManifest();
    const { local } = c.t.deps.backups;
    const manifest = await local.getJson<{ body: { projects: Array<{ name: string }> } }>('manifest.json');
    expect(manifest.body.projects.map((p) => p.name)).not.toContain('shop');
  });
});
