import { Lock, Play } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button, Segmented } from '../ui';

interface EditorToolbarProps {
  readOnly: boolean;
  onReadOnly(readOnly: boolean): void;
  timeoutSeconds: number;
  running: boolean;
  /** False while only a plan is being fetched: there is no run to cancel. */
  cancellable: boolean;
  onRun(): void;
  onCancel(): void;
  onFormat(): void;
  onExplain(): void;
  /** Save (and what goes with it) sits between Explain and Run. */
  children?: ReactNode;
}

/** The active tab's own controls (mockup 05 §1). Nothing here belongs to the page as a whole. */
export function EditorToolbar({ readOnly, onReadOnly, timeoutSeconds, running, cancellable, onRun, onCancel, onFormat, onExplain, children }: EditorToolbarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3.5 py-2">
      <Segmented
        aria-label="What this tab may do"
        value={readOnly ? 'read-only' : 'read-write'}
        onChange={(v) => onReadOnly(v === 'read-only')}
        options={[
          {
            value: 'read-only',
            label: (
              <span className="inline-flex items-center gap-1.5">
                <Lock className="size-3" aria-hidden="true" />
                Read-only
              </span>
            ),
          },
          { value: 'read-write', label: 'Read & write' },
        ]}
      />
      <span className="text-xs text-faint">Queries stop after {timeoutSeconds} s</span>
      <span className="flex-1" />
      <Button variant="ghost" size="sm" onClick={onFormat} disabled={running}>
        Format
      </Button>
      <Button variant="ghost" size="sm" onClick={onExplain} disabled={running}>
        Explain
      </Button>
      {children}
      {running ? (
        <Button variant="danger-soft" size="sm" onClick={onCancel} disabled={!cancellable}>
          <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-current" />
          Cancel
        </Button>
      ) : (
        <Button variant="primary" size="sm" onClick={onRun}>
          <Play className="size-3" aria-hidden="true" />
          Run
          <kbd className="rounded-[4px] border border-on-accent/30 px-1 font-sans text-[10px]">Ctrl ↵</kbd>
        </Button>
      )}
    </div>
  );
}
