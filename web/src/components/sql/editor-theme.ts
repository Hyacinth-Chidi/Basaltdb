import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

/** Midnight for the code editor (mockup 05 §1). Colours are the app's CSS variables, so the tokens stay in app.css. */
const theme = EditorView.theme(
  {
    '&': { height: '100%', backgroundColor: 'var(--color-bg)', color: 'var(--color-text)', fontSize: '12.8px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '21px' },
    '.cm-content': { padding: '10px 0', caretColor: 'var(--color-accent)' },
    '.cm-line': { padding: '0 14px 0 4px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-accent)' },
    '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--color-gutter)' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 6px 0 8px' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--color-muted)' },
    '.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--color-strong) 3%, transparent)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
      backgroundColor: 'color-mix(in oklab, var(--color-accent) 25%, transparent)',
    },
    '.cm-selectionMatch': { backgroundColor: 'color-mix(in oklab, var(--color-accent) 12%, transparent)' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in oklab, var(--color-accent) 22%, transparent)' },
    '.cm-sql-error': { textDecoration: 'underline wavy var(--color-danger-soft)', textUnderlineOffset: '3px' },
    '.cm-tooltip': {
      backgroundColor: 'var(--color-modal)', border: '1px solid var(--color-modal-border)', borderRadius: '8px', color: 'var(--color-text)',
    },
    '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', fontSize: '12px' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--color-track)', color: 'var(--color-strong)' },
    '.cm-panels': { backgroundColor: 'var(--color-topnav)', color: 'var(--color-text)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--color-border)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--color-border)' },
    '.cm-textfield': { backgroundColor: 'var(--color-input)', border: '1px solid var(--color-input-border)', borderRadius: '6px' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--color-track)', border: '1px solid var(--color-border)', borderRadius: '6px' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--color-track)', border: 'none', color: 'var(--color-muted)' },
  },
  { dark: true },
);

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'var(--color-syntax-keyword)' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name), tags.typeName], color: 'var(--color-syntax-function)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--color-syntax-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--color-syntax-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--color-syntax-comment)', fontStyle: 'italic' },
]);

export const editorTheme: Extension = [theme, syntaxHighlighting(highlight)];
