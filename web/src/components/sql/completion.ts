import type { Completion, CompletionSource } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { SqlSchema } from '@basalt/shared';
import { quoteIdent } from '../../lib/sql-text';

/**
 * The project's column names, wherever a bare word is typed. The dialect offers columns only after `table.`, so without
 * this a plain `id` would match keywords alone, and Enter would turn it into `identity`.
 */
export function columnCompletion(schema: SqlSchema | undefined): CompletionSource {
  const names = [...new Set((schema?.tables ?? []).flatMap((t) => t.columns.map((c) => c.name)))].sort();
  const options: Completion[] = names.map((label) => ({ label, apply: quoteIdent(label), type: 'property', boost: 2 }));
  return (context) => {
    const word = context.matchBefore(/[\w$]+/);
    if (!word || context.state.sliceDoc(word.from - 1, word.from) === '.') return null;
    if (/String|Comment/.test(syntaxTree(context.state).resolveInner(context.pos, -1).name)) return null;
    return { from: word.from, options, validFor: /^[\w$]*$/ };
  };
}
