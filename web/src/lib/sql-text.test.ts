import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GuardHit, SqlHistoryEntry, SqlRunResult } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import {
  compactCount, durationLabel, errorText, estimateLabel, exportPlan, firstLine, guardActionLabel, guardHeadline, guardReason, guardTitle, historyCell,
  isNumericType, lineCol, resultMeta, runNote, runText, sqlName, statementLabel, suggestedName, tableLabel, toCsv, toJson,
} from './sql-text';

const cases = JSON.parse(readFileSync(fileURLToPath(new URL('../../../shared/fixtures/csv-cases.json', import.meta.url)), 'utf8')) as Array<{
  values: Array<string | null>; line: string;
}>;
const hit = (over: Partial<GuardHit>): GuardHit => ({ statementIndex: 0, kind: 'delete_all', text: 'delete from orders', target: 'orders', objectType: null, estimate: null, ...over });

describe('sql text helpers', () => {
  it('runText uses the selection, else everything', () => {
    const doc = 'select 1;\nselect 2';
    expect(runText(doc, { from: 10, to: 18 })).toEqual({ text: 'select 2', base: 10 });
    expect(runText(doc, { from: 18, to: 10 })).toEqual({ text: 'select 2', base: 10 });
    expect(runText(doc, { from: 4, to: 4 })).toEqual({ text: doc, base: 0 });
  });

  it('lineCol counts lines and columns', () => {
    expect(lineCol('a\nbc\nd', 0)).toEqual({ line: 1, col: 1 });
    expect(lineCol('a\nbc\nd', 3)).toEqual({ line: 2, col: 2 });
    expect(lineCol('a\nbc\nd', 5)).toEqual({ line: 3, col: 1 });
  });

  it('toCsv matches every shared fixture case', () => {
    expect(cases.length).toBeGreaterThan(5);
    for (const c of cases) {
      const columns = c.values.map((_, i) => ({ name: `c${i + 1}`, type: 'text' }));
      expect(toCsv(columns, [c.values])).toBe(`${columns.map((x) => x.name).join(',')}\r\n${c.line}`);
    }
    expect(toJson([{ name: 'a', type: 'int' }, { name: 'a', type: 'text' }, { name: 'b', type: 'text' }], [['1', null, 'x']]))
      .toBe(JSON.stringify([{ a: '1', a_2: null, b: 'x' }], null, 2));
    expect(toJson([{ name: 'a', type: 'int' }], [])).toBe('[]');
  });

  it('compactCount', () => {
    expect(compactCount(912)).toBe('912');
    expect(compactCount(1500)).toBe('1.5k');
    expect(compactCount(48_213)).toBe('48k');
    expect(compactCount(3_400_000)).toBe('3.4M');
    expect(compactCount(100_001)).toBe('100,000+');
  });

  it('guard copy and action labels for each kind', () => {
    expect([guardTitle(hit({})), guardReason(hit({}))]).toEqual([
      'This query deletes every row in orders', "It's a DELETE with no WHERE, so nothing limits what it removes."]);
    expect([guardTitle(hit({ kind: 'update_all' })), guardReason(hit({ kind: 'update_all' }))]).toEqual([
      'This query changes every row in orders', "It's an UPDATE with no WHERE, so every row gets the new values."]);
    expect([guardTitle(hit({ kind: 'truncate' })), guardReason(hit({ kind: 'truncate' }))]).toEqual([
      'This query empties orders', 'TRUNCATE removes every row at once.']);
    const drop = hit({ kind: 'drop', objectType: 'materialized view', target: 'daily_totals' });
    expect([guardTitle(drop), guardReason(drop)]).toEqual([
      'This query drops the materialized view daily_totals', 'Dropping it removes it and everything in it.']);
    const col = hit({ kind: 'drop_column', target: 'orders.note' });
    expect([guardTitle(col), guardReason(col)]).toEqual(['This query drops the column orders.note', 'Every value in that column is lost.']);
    const unreadable = hit({ kind: 'unreadable', statementIndex: null, target: null });
    expect([guardTitle(unreadable), guardReason(unreadable)]).toEqual([
      "Basaltdb can't check this query",
      "Its checker couldn't read it: the syntax may be too new, or the query too deeply nested. So it can't tell whether the query removes data."]);

    expect(guardActionLabel([hit({ estimate: 48_213 })])).toBe('Delete 48k rows');
    expect(guardActionLabel([hit({ estimate: 1 })])).toBe('Delete 1 row');
    expect(guardActionLabel([hit({})])).toBe('Delete all rows');
    expect(guardActionLabel([hit({ kind: 'update_all', estimate: 100_001 })])).toBe('Update 100,000+ rows');
    expect(guardActionLabel([hit({ kind: 'update_all' })])).toBe('Update all rows');
    expect(guardActionLabel([hit({ kind: 'truncate' })])).toBe('Empty orders');
    expect(guardActionLabel([drop])).toBe('Drop materialized view');
    expect(guardActionLabel([col])).toBe('Drop column');
    expect(guardActionLabel([unreadable])).toBe('Run anyway');
    expect(guardActionLabel([hit({}), hit({ kind: 'truncate' })])).toBe('Run anyway');
  });

  it('one guarded statement is named in the headline; several are counted', () => {
    expect(guardHeadline([hit({})])).toBe('This query deletes every row in orders');
    expect(guardHeadline([hit({}), hit({ kind: 'truncate' })])).toBe('This query could remove data in 2 places');
  });

  it('estimateLabel says when the number is unknown or past the cap', () => {
    expect([estimateLabel(null), estimateLabel(0), estimateLabel(1_204_332), estimateLabel(100_001)]).toEqual(['—', '0', '1,204,332', '100,000+']);
  });

  it('exportPlan reads everything again only when the grid is missing something', () => {
    const result = (over: { truncated?: boolean; cellsCut?: boolean; exportable?: boolean }): SqlRunResult => ({
      status: 'ok', statements: [], statementCount: 1, error: null, durationMs: 1, notices: [], rolledBack: false, exportable: over.exportable ?? true,
      rows: { statementIndex: 0, columns: [{ name: 'a', type: 'text' }], rows: [['1'], ['2']], truncated: over.truncated ?? false, cellsCut: over.cellsCut ?? false },
    });
    expect(exportPlan(result({}))).toEqual({ from: 'grid', note: null });
    expect(exportPlan(result({ exportable: false }))).toEqual({ from: 'grid', note: null });
    expect(exportPlan(result({ truncated: true }))).toEqual({ from: 'server', note: 'Exports up to 100,000 rows.' });
    // A value cut for the grid is whole in the server's export.
    expect(exportPlan(result({ cellsCut: true }))).toEqual({ from: 'server', note: null });
    expect(exportPlan(result({ truncated: true, exportable: false }))).toEqual({
      from: 'grid', note: 'Exports the first 2 rows. Run the SELECT on its own to export more.',
    });
    expect(exportPlan(result({ cellsCut: true, exportable: false }))).toEqual({
      from: 'grid', note: 'Exports long values cut at 10,000 characters. Run the SELECT on its own to export them whole.',
    });
  });

  it('historyCell shows rows and time, or how the run ended', () => {
    const entry = (over: Partial<SqlHistoryEntry>): SqlHistoryEntry => ({
      id: 1, sql: 'select 1', sqlTruncated: false, readOnly: false, status: 'ok', rowCount: 7, durationMs: 38, error: null, ranAt: '2026-12-23T10:42:00Z', ...over,
    });
    expect(historyCell(entry({}))).toEqual({ text: '7 rows · 38 ms', mark: '✓', outcome: 'Succeeded' });
    expect(historyCell(entry({ rowCount: 1, durationMs: 400 }))).toEqual({ text: '1 row · 0.4 s', mark: '✓', outcome: 'Succeeded' });
    expect(historyCell(entry({ rowCount: null }))).toEqual({ text: '38 ms', mark: '✓', outcome: 'Succeeded' });
    expect(historyCell(entry({ status: 'error', durationMs: 12 }))).toEqual({ text: '12 ms', mark: '✕', outcome: 'Failed' });
    expect(historyCell(entry({ status: 'cancelled' }))).toEqual({ text: 'Cancelled', mark: '■', outcome: 'Cancelled' });
    expect(historyCell(entry({ status: 'timeout' }))).toEqual({ text: 'Stopped (time limit)', mark: '■', outcome: 'Stopped' });
  });

  it('suggestedName keeps a real title and drops "Untitled 3"', () => {
    expect([suggestedName('Revenue by day'), suggestedName('Untitled 3'), suggestedName('Untitled orders')]).toEqual(['Revenue by day', '', 'Untitled orders']);
  });

  it('durationLabel', () => {
    expect(durationLabel(38)).toBe('38 ms');
    expect(durationLabel(400)).toBe('0.4 s');
    expect(durationLabel(12_340)).toBe('12.3 s');
    expect(durationLabel(65_000)).toBe('1:05');
  });

  it('firstLine', () => {
    expect(firstLine('  select\n  *\tfrom t  ')).toBe('select * from t');
    const long = firstLine(`select ${'x'.repeat(300)}`);
    expect(long).toHaveLength(120);
    expect(long.endsWith('…')).toBe(true);
    expect(firstLine('select 12345', 8)).toBe('select …');
  });

  it('numeric types align right, everything else left', () => {
    for (const t of ['int', 'bigint', 'smallint', 'numeric', 'real', 'float8', 'money']) expect(isNumericType(t), t).toBe(true);
    for (const t of ['int[]', 'text', 'interval', 'point', 'timestamptz']) expect(isNumericType(t), t).toBe(false);
  });

  it('a table is shown without public and inserted as valid SQL', () => {
    expect(tableLabel({ schema: 'public', name: 'orders' })).toBe('orders');
    expect(tableLabel({ schema: 'billing', name: 'invoices' })).toBe('billing.invoices');
    expect(sqlName({ schema: 'public', name: 'orders' })).toBe('orders');
    expect(sqlName({ schema: 'billing', name: 'invoices' })).toBe('billing.invoices');
    expect(sqlName({ schema: 'public', name: 'User' })).toBe('"User"');
    expect(sqlName({ schema: 'public', name: 'user' })).toBe('"user"');
    expect(sqlName({ schema: 'My App', name: 'a"b' })).toBe('"My App"."a""b"');
  });

  it('a statement chip names what it did', () => {
    const st = (sql: string, command: string | null, rowCount: number | null) =>
      statementLabel(sql, { index: 0, offset: 0, length: sql.length, command, rowCount, durationMs: 1 });
    expect(st('create table t (a int)', 'CREATE', null)).toBe('CREATE TABLE ✓');
    expect(st('CREATE OR REPLACE FUNCTION f() ...', 'CREATE', null)).toBe('CREATE FUNCTION ✓');
    expect(st('create unique index concurrently on t (a)', 'CREATE', null)).toBe('CREATE INDEX ✓');
    expect(st('drop materialized view v', 'DROP', null)).toBe('DROP MATERIALIZED VIEW ✓');
    expect(st('insert into t select 1', 'INSERT', 120)).toBe('INSERT 120');
    expect(st('select 1', 'SELECT', 7)).toBe('SELECT 7');
    expect(st('select 1', 'SELECT', null)).toBe('SELECT ✓');
    expect(st('do $$ begin end $$', null, null)).toBe('DO ✓');
  });

  const result = (over: Partial<SqlRunResult>): SqlRunResult => ({
    status: 'ok', statements: [], rows: null, error: null, statementCount: 1, durationMs: 38, notices: [], rolledBack: false, exportable: false, ...over,
  });
  const done = (command: string, rowCount: number | null) => ({ index: 0, offset: 0, length: 1, command, rowCount, durationMs: 1 });
  const set = (n: number, truncated: boolean) => ({ statementIndex: 0, columns: [{ name: 'a', type: 'int' }], rows: Array.from({ length: n }, () => ['1']), truncated, cellsCut: false });
  const failed = { kind: 'postgres' as const, message: 'boom', detail: null, hint: null, code: '42703', statementIndex: 1, position: null };

  it('resultMeta counts the rows shown, else the rows changed', () => {
    expect(resultMeta(result({ rows: set(7, false) }))).toBe('7 rows · 38 ms');
    expect(resultMeta(result({ rows: set(1, false) }))).toBe('1 row · 38 ms');
    expect(resultMeta(result({ rows: set(1000, true) }))).toBe('First 1,000 rows · 38 ms');
    expect(resultMeta(result({ statements: [done('INSERT', 1200)] }))).toBe('1,200 rows affected · 38 ms');
    expect(resultMeta(result({ statements: [done('CREATE', null)] }))).toBe('Done · 38 ms');
    expect(resultMeta(result({ status: 'cancelled' }))).toBe('Cancelled · 38 ms');
    expect(resultMeta(result({ status: 'timeout', durationMs: 60_000 }))).toBe('Stopped · 1:00');
    expect(resultMeta(result({ status: 'error' }))).toBe('Failed · 38 ms');
  });

  it('runNote says which statement failed and only claims what was really undone', () => {
    expect(runNote(result({ status: 'error', error: failed, statementCount: 2, rolledBack: true, statements: [done('INSERT', 1)] }), false))
      .toBe('Statement 2 of 2 · nothing in this run was kept');
    expect(runNote(result({ status: 'error', error: { ...failed, statementIndex: 0 } }), false)).toBeNull();
    // The author's own COMMIT kept something, so "nothing was kept" would be wrong.
    expect(runNote(result({ status: 'error', error: { ...failed, statementIndex: 4 }, statementCount: 5, rolledBack: true, statements: [done('BEGIN', null), done('INSERT', 1), done('COMMIT', null), done('BEGIN', null)] }), false))
      .toBe('Statement 5 of 5 · what ran after the last BEGIN was rolled back');
    expect(runNote(result({ status: 'error', error: { ...failed, statementIndex: 1 }, statementCount: 3, rolledBack: false }), false))
      .toBe('Statement 2 of 3 · statements before it may have been kept');
    // A read-only run has nothing to keep.
    expect(runNote(result({ status: 'error', error: { ...failed, statementIndex: 1 }, statementCount: 3 }), true)).toBe('Statement 2 of 3');
    expect(runNote(result({ rolledBack: true, statementCount: 2 }), false)).toBe('The transaction still open at the end was rolled back.');
    expect(runNote(result({}), false)).toBeNull();
  });

  it('errorText names the line, and puts a read-only refusal in plain words', () => {
    const e = { ...failed, message: 'column "totl" does not exist', hint: 'Perhaps you meant "total".', position: 9 };
    expect(errorText(e, 'select 1;\nselect totl', 3)).toEqual({ title: 'Line 3: column "totl" does not exist', lines: ['Hint: Perhaps you meant "total".'] });
    expect(errorText({ ...e, position: 17 }, 'select 1;\nselect totl', 3).title).toBe('Line 4: column "totl" does not exist');
    expect(errorText({ ...e, position: null, hint: null, detail: 'Key exists.' }, '', 1)).toEqual({ title: 'column "totl" does not exist', lines: ['Key exists.'] });
    expect(errorText({
      ...failed, kind: 'read_only', message: 'Not changed: this tab is read-only', position: null,
      detail: 'cannot execute UPDATE in a read-only transaction', hint: 'Switch the tab to Read & write to change data.',
    }, '', 1)).toEqual({ title: 'Not changed: this tab is read-only', lines: ["UPDATE can't run in a read-only tab. Switch it to Read & write to change data."] });
  });
});
