import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { analyzeSql, byteToCharOffset, type AnalyzedStatement } from '../src/sql/analyze.js';

interface Case { sql: string; findings: Array<{ statementIndex: number; kind: string; target: string | null; objectType: string | null }> }
const CASES: Case[] = JSON.parse(readFileSync(new URL('../../shared/fixtures/sql-guard.json', import.meta.url), 'utf8'));

async function statements(sql: string): Promise<AnalyzedStatement[]> {
  const a = await analyzeSql(sql);
  if (!a.ok) throw new Error(`did not parse: ${a.message}`);
  return a.statements;
}

describe('guard findings (shared fixture)', () => {
  for (const c of CASES) {
    it(c.sql, async () => {
      const found = (await statements(c.sql)).flatMap((s) =>
        s.guard.map((g) => ({ statementIndex: s.index, kind: g.kind, target: g.target, objectType: g.objectType })));
      expect(found).toEqual(c.findings);
    });
  }
});

describe('statements', () => {
  it('statement offsets are characters after multi-byte text', async () => {
    const text = "select 'é'; delete from orders where id = 1; truncate a;";
    const s = await statements(text);
    expect(s).toHaveLength(3);
    for (const st of s) expect(text.slice(st.offset, st.offset + st.length)).toBe(st.text);
    expect(s[1]!.offset).toBe(text.indexOf('delete'));
    expect(s[2]!.offset).toBe(text.indexOf('truncate'));
    expect(s[2]!.text.endsWith(';')).toBe(false);
  });

  it('a statement starts at its first token, after any leading comment', async () => {
    const text = '-- who owes us\nselect 1;  /* next */ select 2 -- trailing';
    const s = await statements(text);
    expect(s.map((x) => x.text)).toEqual(['select 1', 'select 2 -- trailing']);
    expect(s[1]!.offset).toBe(text.indexOf('select 2'));
  });

  it('a parse error gives the message and a character position', async () => {
    const text = "select 'é', selec 1";
    const a = await analyzeSql(text);
    expect(a.ok).toBe(false);
    if (a.ok) return;
    expect(a.message).toMatch(/syntax error/);
    expect(a.position).toBe(text.indexOf('1'));
  });

  it('a parse error position after an emoji counts UTF-16 units', async () => {
    const text = "select '😀', selec 1";
    const a = await analyzeSql(text);
    expect(a.ok ? null : a.position).toBe(text.indexOf('1'));
  });

  it('plainRead: select yes; select into / for update / with-delete no', async () => {
    const read = async (sql: string) => (await statements(sql))[0]!.plainRead;
    expect(await read('select * from orders')).toBe(true);
    expect(await read('select 1 union select 2')).toBe(true);
    expect(await read('select 1 into x')).toBe(false);
    expect(await read('select 1 from t for update')).toBe(false);
    expect(await read('with d as (delete from t returning *) select * from d')).toBe(false);
    expect(await read('insert into t values (1)')).toBe(false);
  });

  it('transactionKind is set for BEGIN and COMMIT', async () => {
    const s = await statements('begin; select 1; commit');
    expect(s.map((x) => x.transactionKind)).toEqual(['TRANS_STMT_BEGIN', null, 'TRANS_STMT_COMMIT']);
    expect(s.map((x) => x.type)).toEqual(['TransactionStmt', 'SelectStmt', 'TransactionStmt']);
  });

  it('a DELETE without WHERE names its relation for the estimate', async () => {
    const [s] = await statements('delete from billing.invoices');
    expect(s!.guard[0]!.relation).toEqual({ schema: 'billing', name: 'invoices' });
    const [d] = await statements('drop schema s');
    expect(d!.guard[0]!.relation).toBeNull();
  });

  it('empty or comment-only text has no statements', async () => {
    expect(await statements('')).toEqual([]);
    expect(await statements('  -- nothing here\n')).toEqual([]);
  });
});

it('byteToCharOffset counts characters, not bytes', () => {
  expect(byteToCharOffset('éa', 2)).toBe(1);
  expect(byteToCharOffset('a😀b', 5)).toBe(3);
});
