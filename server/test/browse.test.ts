import { describe, expect, it } from 'vitest';
import type { TableRowsRequest } from '@basalt/shared';
import { buildBrowse, type CatalogColumn } from '../src/sql/browse.js';

const columns: CatalogColumn[] = [
  { name: 'b', type: 'integer', key: 2 }, { name: 'a', type: 'integer', key: 1 }, { name: 'We"ird %', type: 'text', key: null }, { name: 'raw', type: 'bytea', key: null },
];
const req = (over: Partial<TableRowsRequest> = {}): TableRowsRequest => ({ schema: 'app', name: 'Or"ders', page: 1, sort: null, filters: [], ...over });

describe('buildBrowse', () => {
  it('quotes every name and orders by the primary key, in the key’s own order', () => {
    const { text, values } = buildBrowse(req({ page: 3 }), columns);
    expect(text).toContain('from "app"."Or""ders"');
    expect(text).toContain('"We""ird %"::pg_catalog.text');
    expect(text).toContain('order by "a", "b"\nlimit 51 offset 100');
    expect(values).toEqual([]);
  });

  it('sorts by the chosen column first, and not twice by a key column', () => {
    expect(buildBrowse(req({ sort: { column: 'We"ird %', desc: true } }), columns).text).toContain('order by "We""ird %" desc, "a", "b"\n');
    expect(buildBrowse(req({ sort: { column: 'b', desc: false } }), columns).text).toContain('order by "b", "a"\n');
  });

  it('never puts a value in the text, and takes a pattern’s own characters literally', () => {
    const { text, values } = buildBrowse(req({
      filters: [
        { column: 'a', op: 'eq', value: "1'; drop table x; --" }, { column: 'We"ird %', op: 'contains', value: '50%_\\' },
        { column: 'We"ird %', op: 'starts', value: 'x' }, { column: 'b', op: 'null', value: 'ignored' }, { column: 'b', op: 'neq', value: '2' },
      ],
    }), columns);
    expect(text).toContain('where "a" = $1 and "We""ird %"::pg_catalog.text ilike $2 and "We""ird %"::pg_catalog.text ilike $3 and "b" is null and "b" is distinct from $4\n');
    expect(text).not.toContain('drop');
    expect(values).toEqual(["1'; drop table x; --", '%50\\%\\_\\\\%', 'x%', '2']);
  });

  it('refuses a column the table doesn’t have', () => {
    expect(() => buildBrowse(req({ sort: { column: 'gone', desc: false } }), columns)).toThrow(/no column “gone”/);
    expect(() => buildBrowse(req({ filters: [{ column: 'a = 1 or true', op: 'eq', value: '' }] }), columns)).toThrow(/no column/);
  });
});
