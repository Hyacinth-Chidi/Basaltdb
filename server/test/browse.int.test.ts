import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TableRowsRequest, TableRowsResult } from '@basalt/shared';
import { makeTestApp, type AdminSession, type TestApp } from './helpers/app.js';

let t: TestApp;
let s: AdminSession;
const sql = async (text: string): Promise<void> => {
  const res = await t.app.inject({
    method: 'POST', url: '/api/projects/shop/sql/run', headers: s.headers, payload: { runId: crypto.randomUUID(), sql: text, readOnly: false, confirmName: 'shop' },
  });
  expect(res.json(), res.body).toMatchObject({ status: 'ok' });
};
const rows = async (over: Partial<TableRowsRequest> & { name: string }) => {
  const res = await t.app.inject({
    method: 'POST', url: '/api/projects/shop/tables/rows', headers: s.headers, payload: { schema: 'public', page: 1, sort: null, filters: [], ...over },
  });
  return { status: res.statusCode, body: res.json<TableRowsResult & { error?: string; message?: string }>() };
};
const first = (r: { body: TableRowsResult }): Array<string | null> => r.body.rows.map((x) => x[0]!);

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  s = await t.adminSession();
  const made = await t.app.inject({ method: 'POST', url: '/api/projects', headers: s.headers, payload: { name: 'shop', majorVersion: 18, internetAccess: false, backupsEnabled: false } });
  expect(made.statusCode, made.body).toBe(201);
  await sql(`
    create table items (id int primary key, grp int, label text, ok bool, doc json, raw bytea, at timestamptz);
    insert into items select i, i % 2, 'item ' || i, i % 2 = 0, '{"n":1}', '\\x00ff', '2026-01-01T00:00:00Z' from generate_series(1, 120) i;
    update items set label = null where id = 7;
    update items set label = '100% sure' where id = 8;
    update items set label = repeat('é', 5000), raw = decode(repeat('ab', 5000), 'hex') where id = 9;
    create view evens as select id, label from items where id % 2 = 0;
    create table "We""ird %" ("Sp ace?" text, "$1" int); insert into "We""ird %" values ('a', 1), ('b', 2);
    create table nothing ();
  `);
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('the tables browser', () => {
  it('pages in key order, 50 at a time, with types and the key marked', async () => {
    const one = await rows({ name: 'items' });
    expect(one.body).toMatchObject({ hasMore: true, atLimit: false, keyColumns: ['id'] });
    expect(one.body.columns[0]).toEqual({ name: 'id', type: 'int', primaryKey: true });
    expect(first(one)).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 1)));
    const three = await rows({ name: 'items', page: 3 });
    expect(three.body).toMatchObject({ hasMore: false });
    expect(first(three)).toHaveLength(20);
  });

  it('a sort with many equal values neither repeats nor skips a row across pages', async () => {
    const pages = await Promise.all([1, 2, 3].map((page) => rows({ name: 'items', page, sort: { column: 'grp', desc: true } })));
    const ids = pages.flatMap(first);
    expect(ids.slice(0, 2)).toEqual(['1', '3']);
    expect(new Set(ids).size).toBe(120);
  });

  it('filters read the value as the column’s type', async () => {
    const f = (column: string, op: TableRowsRequest['filters'][number]['op'], value = '') => rows({ name: 'items', filters: [{ column, op, value }] });
    expect(first(await f('id', 'gte', '119'))).toEqual(['119', '120']);
    expect(first(await f('label', 'contains', '0% S'))).toEqual(['8']);
    expect(first(await f('label', 'starts', 'item 12'))).toEqual(['12', '120']);
    expect(first(await f('label', 'null'))).toEqual(['7']);
    expect(first(await f('id', 'contains', '99'))).toEqual(['99']);
    expect(first(await f('doc', 'contains', '"n"'))).toHaveLength(50);
    // "is not" keeps the rows without a value.
    expect(first(await rows({ name: 'items', filters: [{ column: 'label', op: 'neq', value: 'item 6' }, { column: 'id', op: 'lt', value: '9' }] }))).toEqual(['1', '2', '3', '4', '5', '7', '8']);
  });

  it('says what is wrong with a filter that can’t work', async () => {
    expect(await rows({ name: 'items', filters: [{ column: 'id', op: 'eq', value: 'abc' }] }))
      .toMatchObject({ status: 400, body: { error: 'filter_invalid', message: expect.stringContaining('invalid input syntax for type integer') } });
    expect(await rows({ name: 'items', filters: [{ column: 'doc', op: 'eq', value: '{}' }] }))
      .toMatchObject({ status: 400, body: { error: 'filter_invalid', message: expect.stringContaining('doc is json') } });
    expect(await rows({ name: 'items', sort: { column: 'nope', desc: false } })).toMatchObject({ status: 400, body: { error: 'column_unknown' } });
    expect(await rows({ name: 'gone' })).toMatchObject({ status: 404 });
  });

  it('cuts long values, text and binary', async () => {
    const { body } = await rows({ name: 'items', filters: [{ column: 'id', op: 'eq', value: '9' }] });
    expect(body.cellsCut).toBe(true);
    expect(body.rows[0]![2]).toBe('é'.repeat(2000));
    expect(body.rows[0]![5]).toBe(`\\x${'ab'.repeat(1000)}`);
    expect((await rows({ name: 'items', filters: [{ column: 'id', op: 'eq', value: '1' }] })).body).toMatchObject({ cellsCut: false, rows: [['1', '1', 'item 1', 'false', '{"n":1}', '\\x00ff', expect.any(String)]] });
  });

  it('reads views, strange names and a table without columns', async () => {
    expect((await rows({ name: 'evens' })).body).toMatchObject({ hasMore: true, keyColumns: [] });
    expect((await rows({ name: 'We"ird %', sort: { column: 'Sp ace?', desc: true }, filters: [{ column: '$1', op: 'gt', value: '0' }] })).body.rows).toEqual([['b', '2'], ['a', '1']]);
    expect((await rows({ name: 'nothing' })).body).toMatchObject({ columns: [], rows: [] });
  });

  it('is the project’s own user and can’t write', async () => {
    await sql("create function sneaky() returns int language plpgsql as $$ begin insert into items (id) values (999); return 1; end $$; create view trap as select sneaky() as n");
    expect(await rows({ name: 'trap' })).toMatchObject({ status: 502, body: { message: expect.stringContaining('read-only transaction') } });
    await sql('create view who as select current_user::text as me');
    expect((await rows({ name: 'who' })).body.rows).toEqual([['shop']]);
    expect(await rows({ schema: 'pg_catalog', name: 'pg_authid' })).toMatchObject({ status: 409, body: { error: 'not_allowed' } });
  });
});
