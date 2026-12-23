import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { sql } from '@codemirror/lang-sql';
import { EditorState } from '@codemirror/state';
import type { SqlSchema } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { columnCompletion } from './completion';
import { sqlDialect } from './dialect';

const column = (name: string) => ({ name, type: 'text', nullable: true, primaryKey: false });
const schema: SqlSchema = {
  truncated: false,
  tables: [
    { schema: 'public', name: 'orders', kind: 'table', rowEstimate: 1, columns: [column('id'), column('total_cents')] },
    { schema: 'billing', name: 'invoices', kind: 'table', rowEstimate: 1, columns: [column('id'), column('dueDate')] },
  ],
};

/** What is offered with the cursor at `|`. */
function at(text: string): CompletionResult | null {
  const pos = text.indexOf('|');
  const state = EditorState.create({ doc: text.replace('|', ''), extensions: [sql({ dialect: sqlDialect })] });
  return columnCompletion(schema)(new CompletionContext(state, pos, false)) as CompletionResult | null;
}

describe('columnCompletion', () => {
  it('offers each column once, ahead of keywords, quoted where Postgres needs it', () => {
    const r = at('select * from orders order by i|')!;
    expect(r.from).toBe(30);
    expect(r.options.map((o) => [o.label, o.apply])).toEqual([['dueDate', '"dueDate"'], ['id', 'id'], ['total_cents', 'total_cents']]);
    expect(r.options.every((o) => (o.boost ?? 0) > 0)).toBe(true);
  });

  it('stays out of the way after a dot, in text and in comments, and before anything is typed', () => {
    // After "o." the dialect already offers that table's columns.
    for (const text of ['select o.i| from orders o', "select 'i|'", '-- i|', 'select |']) expect([text, at(text)]).toEqual([text, null]);
  });
});
