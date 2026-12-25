import { CopyButton } from './CopyButton';

interface CodeBlockProps {
  /** The exact text to show and copy. It may span several lines. */
  code: string;
  /** Names the block for screen readers, e.g. "Environment lines". */
  label?: string;
}

/** Mono text on the dark code panel, with a Copy button (mockup 02 §1 "codebox"). */
export function CodeBlock({ code, label }: CodeBlockProps) {
  return (
    <div
      role={label ? 'group' : undefined}
      aria-label={label}
      className="flex items-start gap-2 rounded-control border border-border bg-code py-2 pr-2 pl-3"
    >
      <pre className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-sm leading-5 text-code-text">
        <code>{code}</code>
      </pre>
      <CopyButton text={code} />
    </div>
  );
}
