import { closeCompletion } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { sql, type SQLNamespace } from '@codemirror/lang-sql';
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import type { SqlSchema } from '@basalt/shared';
import { basicSetup } from 'codemirror';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { columnCompletion } from './completion';
import { sqlDialect } from './dialect';
import { editorTheme } from './editor-theme';

export interface CodeEditorHandle {
  selection(): { from: number; to: number };
  doc(): string;
  focus(): void;
  /** Underlines the word at this offset until the next edit; null clears it. */
  markError(at: number | null): void;
  /** Replaces the whole text as one undoable edit; `quietly` leaves the focus where it is. */
  replaceAll(text: string, quietly?: boolean): void;
  /** Types text at the cursor, over any selection. */
  insert(text: string): void;
}

interface CodeEditorProps {
  /** The open tab. Each keeps its own text, cursor and undo history while the page is open. */
  docId: string;
  value: string;
  onChange(value: string): void;
  onRun(): void;
  schema: SqlSchema | undefined;
  ref?: Ref<CodeEditorHandle>;
}

const setError = StateEffect.define<{ from: number; to: number } | null>();
const errorMark = Decoration.mark({ class: 'cm-sql-error' });
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    let next = tr.docChanged ? Decoration.none : marks;
    for (const e of tr.effects) {
      if (e.is(setError)) next = e.value === null ? Decoration.none : Decoration.set([errorMark.range(e.value.from, e.value.to)]);
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Completions: `public` tables by bare name, every other schema's under its name. */
function namespace(schema: SqlSchema | undefined): SQLNamespace {
  const out: Record<string, Record<string, string[]>> = { public: {} };
  for (const t of schema?.tables ?? []) (out[t.schema] ??= {})[t.name] = t.columns.map((c) => c.name);
  return out;
}

const language = (schema: SqlSchema | undefined): Extension => [
  sql({ dialect: sqlDialect, schema: namespace(schema), defaultSchema: 'public', upperCaseKeywords: false }),
  sqlDialect.language.data.of({ autocomplete: columnCompletion(schema) }),
];

/** The SQL text (CodeMirror 6). The view is made once; changing `docId` swaps the text, cursor and undo history in. */
export function CodeEditor({ docId, value, onChange, onRun, schema, ref }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const current = useRef(docId);
  const lang = useRef(new Compartment());
  // The view outlives renders, so its listeners read the latest callbacks from here.
  const latest = useRef({ onChange, onRun, schema });
  useLayoutEffect(() => {
    latest.current = { onChange, onRun, schema };
  });

  const makeState = (doc: string): EditorState =>
    EditorState.create({
      doc,
      extensions: [
        Prec.highest(keymap.of([{ key: 'Mod-Enter', run: (v) => { closeCompletion(v); latest.current.onRun(); return true; } }])),
        basicSetup,
        lang.current.of(language(latest.current.schema)),
        editorTheme,
        errorField,
        EditorView.contentAttributes.of({ 'aria-label': 'SQL' }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) latest.current.onChange(u.state.doc.toString());
        }),
      ],
    });

  useLayoutEffect(() => {
    const v = new EditorView({ state: makeState(value), parent: host.current! });
    view.current = v;
    v.focus();
    return () => {
      v.destroy();
      view.current = null;
    };
    // Once: later tabs and texts come in through the effects below and the handle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const v = view.current;
    if (!v || current.current === docId) return;
    states.current.set(current.current, v.state);
    current.current = docId;
    const kept = states.current.get(docId);
    v.setState(kept && kept.doc.toString() === value ? kept : makeState(value));
    // A kept state still has the tables it was left with.
    v.dispatch({ effects: lang.current.reconfigure(language(latest.current.schema)) });
    v.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);

  useEffect(() => {
    view.current?.dispatch({ effects: lang.current.reconfigure(language(schema)) });
  }, [schema]);

  useImperativeHandle(ref, () => ({
    selection: () => {
      const { from, to } = view.current!.state.selection.main;
      return { from, to };
    },
    doc: () => view.current!.state.doc.toString(),
    focus: () => view.current?.focus(),
    markError: (at) => {
      const v = view.current;
      if (!v) return;
      if (at === null) return v.dispatch({ effects: setError.of(null) });
      const { doc } = v.state;
      const from = Math.min(Math.max(0, at), doc.length);
      const line = doc.lineAt(from);
      // The word the error points at, or one character when it isn't a word (a stray comma).
      const word = /^[\p{L}\p{N}_$]+/u.exec(line.text.slice(from - line.from))?.[0].length ?? 1;
      const to = Math.min(from + word, line.to);
      // An error at the very end of a line has nothing under it: mark the character before it.
      const range = to > from ? { from, to } : from > line.from ? { from: from - 1, to: from } : null;
      v.dispatch({ effects: [setError.of(range), EditorView.scrollIntoView(from, { y: 'nearest' })] });
    },
    replaceAll: (text, quietly = false) => {
      const v = view.current;
      if (!v) return;
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: text },
        selection: { anchor: Math.min(v.state.selection.main.head, text.length) },
        // Undo takes back this edit alone, not the typing just before it.
        annotations: isolateHistory.of('full'),
      });
      if (!quietly) v.focus();
    },
    insert: (text) => {
      const v = view.current;
      if (!v) return;
      v.dispatch(v.state.replaceSelection(text));
      v.focus();
    },
  }), []);

  return <div ref={host} className="min-h-0 flex-1 overflow-hidden" />;
}
