import { describe, expect, it } from 'vitest';
import { editorSql, filterLabel, nextSort, readTablesSearch, rowsLabel } from './browse';

describe('readTablesSearch', () => {
  it('keeps what makes sense and drops the rest', () => {
    expect(readTablesSearch({})).toEqual({});
    expect(readTablesSearch({ page: 3, sort: 'id' })).toEqual({});
    expect(readTablesSearch({ table: 'orders' })).toEqual({ schema: 'public', table: 'orders' });
    expect(readTablesSearch({ schema: 'billing', table: 'orders', page: 2, sort: 'id', desc: true, x: 1 })).toEqual({ schema: 'billing', table: 'orders', page: 2, sort: 'id', desc: true });
    expect(readTablesSearch({ table: 'orders', page: -4, desc: true })).toEqual({ schema: 'public', table: 'orders' });
    expect(readTablesSearch({ table: 'orders', page: 1e9 }).page).toBe(2000);
    expect(readTablesSearch({ table: 'orders', page: 'x', sort: '' })).toEqual({ schema: 'public', table: 'orders' });
  });

  it('a name that reads as a number or a boolean is still a name', () => {
    expect(readTablesSearch({ table: 2024, sort: true })).toEqual({ schema: 'public', table: '2024', sort: 'true' });
  });
});

describe('nextSort', () => {
  it('goes up, down, off, and starts over on another column', () => {
    expect(nextSort(null, 'id')).toEqual({ column: 'id', desc: false });
    expect(nextSort({ column: 'id', desc: false }, 'id')).toEqual({ column: 'id', desc: true });
    expect(nextSort({ column: 'id', desc: true }, 'id')).toBeNull();
    expect(nextSort({ column: 'id', desc: true }, 'total')).toEqual({ column: 'total', desc: false });
  });
});

describe('editorSql', () => {
  const orders = { schema: 'public', name: 'orders' };
  it('is the first page of a table, in key order', () => {
    expect(editorSql(orders, { page: 1, sort: null, filters: [], keyColumns: ['id'] })).toBe('select *\nfrom orders\norder by id\nlimit 50;');
    expect(editorSql({ schema: 'Billing', name: 'my "table"' }, { page: 1, sort: null, filters: [], keyColumns: [] })).toBe('select *\nfrom "Billing"."my ""table"""\nlimit 50;');
  });

  it('carries the sort, the filters and the page, with every value quoted', () => {
    expect(editorSql(orders, {
      page: 3, sort: { column: 'Total', desc: true }, keyColumns: ['Total', 'id'],
      filters: [
        { column: 'status', op: 'eq', value: "it's; drop table x" }, { column: 'note', op: 'contains', value: '50%_\\' },
        { column: 'paid', op: 'notnull', value: 'ignored' }, { column: 'id', op: 'gte', value: '10' },
      ],
    })).toBe([
      'select *', 'from orders', "where status = 'it''s; drop table x'", "  and note::text ilike '%50\\%\\_\\\\%'", '  and paid is not null', "  and id >= '10'",
      'order by "Total" desc, id', 'limit 50 offset 100;',
    ].join('\n'));
  });
});

describe('labels', () => {
  it('names a filter', () => {
    expect(filterLabel({ column: 'status', op: 'neq', value: 'paid' })).toBe('status is not paid');
    expect(filterLabel({ column: 'status', op: 'eq', value: '' })).toBe('status is (empty)');
    expect(filterLabel({ column: 'status', op: 'null', value: 'x' })).toBe('status is NULL');
  });
  it('says which rows are shown', () => {
    expect(rowsLabel(1, 50)).toBe('Rows 1–50');
    expect(rowsLabel(41, 3)).toBe('Rows 2,001–2,003');
    expect(rowsLabel(1, 1)).toBe('Row 1');
    expect(rowsLabel(2, 0)).toBe('No rows');
  });
});
