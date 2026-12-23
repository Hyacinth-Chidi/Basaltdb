import { describe, expect, it } from 'vitest';
import { sqlDialect } from './dialect';

/** Each word of the text with the kind the editor colours it as. */
function kinds(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  sqlDialect.language.parser.parse(text).iterate({
    enter: (n) => {
      if (['Keyword', 'Builtin', 'Type', 'Identifier'].includes(n.name)) out[text.slice(n.from, n.to)] = n.name;
    },
  });
  return out;
}

describe('sqlDialect', () => {
  it('common column names are not coloured as keywords', () => {
    expect(kinds('select id, name, value, message, token, day, size from public.events')).toEqual({
      select: 'Keyword', id: 'Identifier', name: 'Identifier', value: 'Identifier', message: 'Identifier', token: 'Identifier',
      day: 'Identifier', size: 'Identifier', from: 'Keyword', public: 'Identifier', events: 'Identifier',
    });
  });

  it('functions are coloured as functions, in either case', () => {
    expect(kinds("SELECT count(*), SUM(x), date_trunc('day', y), now(), coalesce(z, 0)")).toMatchObject({
      SELECT: 'Keyword', count: 'Builtin', SUM: 'Builtin', date_trunc: 'Builtin', now: 'Builtin', coalesce: 'Builtin',
    });
  });

  it('statements keep their keywords and types', () => {
    expect(kinds('create table t (a bigint primary key, b text not null); insert into t values (1) on conflict do nothing returning a')).toMatchObject({
      create: 'Keyword', table: 'Keyword', bigint: 'Type', primary: 'Keyword', key: 'Keyword', text: 'Type', not: 'Keyword', insert: 'Keyword',
      into: 'Keyword', values: 'Keyword', on: 'Keyword', conflict: 'Keyword', do: 'Keyword', nothing: 'Keyword', returning: 'Keyword',
    });
    expect(kinds('truncate t; merge into t using s on true when matched then delete; vacuum analyze t; explain select 1')).toMatchObject({
      truncate: 'Keyword', merge: 'Keyword', using: 'Keyword', matched: 'Keyword', delete: 'Keyword', vacuum: 'Keyword', analyze: 'Keyword', explain: 'Keyword',
    });
  });
});
