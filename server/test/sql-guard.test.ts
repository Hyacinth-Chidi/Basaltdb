import { describe, expect, it } from 'vitest';
import { analyzeSql } from '../src/sql/analyze.js';
import { guardHits } from '../src/sql/guard.js';

describe('guardHits', () => {
  it('read-only never asks', async () => {
    const text = 'delete from orders; drop table t';
    expect(guardHits(await analyzeSql(text), text, 18, true)).toEqual([]);
    expect(guardHits(await analyzeSql('selec 1'), 'selec 1', 19, true)).toEqual([]);
  });

  it('an unreadable query asks only on a server newer than the parser', async () => {
    const text = '  selec new_v19_syntax()  ';
    const analysis = await analyzeSql(text);
    expect(analysis.ok).toBe(false);
    expect(guardHits(analysis, text, 18, false)).toEqual([]);
    expect(guardHits(analysis, text, 17, false)).toEqual([]);
    expect(guardHits(analysis, text, 19, false)).toEqual([
      { statementIndex: null, kind: 'unreadable', text: 'selec new_v19_syntax()', target: null, objectType: null, relation: null },
    ]);
  });

  it('a query the parser gave up on asks on every version', async () => {
    const text = `delete from orders where a = ${'('.repeat(20_000)}1${')'.repeat(20_000)}`;
    expect(guardHits(await analyzeSql(text), text, 17, false).map((h) => h.kind)).toEqual(['unreadable']);
    expect(guardHits(await analyzeSql(text), text, 18, false).map((h) => h.kind)).toEqual(['unreadable']);
  });

  it('hit text is trimmed and cut at 2,048 characters', async () => {
    const text = `select 1;\n  delete from orders where false or ${"'x' = 'x' or ".repeat(300)}true is null and false\n\n; drop table t`;
    // The DELETE has a WHERE, so only the DROP asks; then a long DELETE without WHERE:
    const long = `delete from orders /* ${'x'.repeat(3000)} */`;
    const hits = guardHits(await analyzeSql(long), long, 18, false);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text.length).toBe(2048);
    expect(hits[0]!.text.startsWith('delete from orders')).toBe(true);
    const two = guardHits(await analyzeSql(text), text, 18, false);
    expect(two).toEqual([{ statementIndex: 2, kind: 'drop', text: 'drop table t', target: 't', objectType: 'table', relation: { schema: null, name: 't' } }]);
  });
});
