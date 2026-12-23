import { Lock, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { isModified, MAX_TABS, type SqlTab, type TabsState } from '../../lib/sql-tabs';
import { cx } from '../ui/cx';

interface EditorTabsProps {
  state: TabsState;
  /** Tabs with a query still running. */
  running: ReadonlySet<string>;
  onActivate(id: string): void;
  onClose(id: string): void;
  onNew(): void;
  onRename(id: string, title: string): void;
}

function RenameInput({ tab, onDone }: { tab: SqlTab; onDone(title: string | null): void }) {
  const [value, setValue] = useState(tab.title);
  return (
    <input
      autoFocus
      aria-label="Tab name"
      value={value}
      maxLength={80}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => onDone(value.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(value.trim() || null);
        if (e.key === 'Escape') onDone(null);
      }}
      className="w-32 rounded-[5px] border border-input-border bg-input px-1.5 py-0.5 text-md text-strong outline-none focus:border-accent"
    />
  );
}

/** The open queries. A lock marks a read-only tab, a dot one with changes that aren't saved. */
export function EditorTabs({ state, running, onActivate, onClose, onNew, onRename }: EditorTabsProps) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const full = state.tabs.length >= MAX_TABS;
  return (
    <div role="tablist" aria-label="Open queries" className="flex h-[38px] shrink-0 items-stretch overflow-x-auto border-b border-border bg-topnav">
      {state.tabs.map((t) => {
        const active = t.id === state.activeId;
        return (
          <div
            key={t.id}
            className={cx(
              'group flex shrink-0 items-center gap-2 border-r border-border pr-2 pl-3.5 text-md',
              active ? 'bg-bg text-strong shadow-[inset_0_2px_0_var(--color-accent)]' : 'text-muted hover:text-text',
            )}
          >
            {t.readOnly && <Lock className="size-3 text-warn" aria-label="Read-only" />}
            {renaming === t.id ? (
              <RenameInput
                tab={t}
                onDone={(title) => {
                  setRenaming(null);
                  if (title !== null) onRename(t.id, title);
                }}
              />
            ) : (
              <button
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onActivate(t.id)}
                onDoubleClick={() => {
                  if (t.savedQueryId === null) setRenaming(t.id);
                }}
                className="max-w-[180px] cursor-pointer self-stretch truncate focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                {t.title}
              </button>
            )}
            {running.has(t.id) && <span role="img" aria-label="Running" className="size-2 animate-pulse rounded-full bg-accent" />}
            {isModified(t) && !running.has(t.id) && <span role="img" aria-label="Unsaved changes" className="size-[7px] rounded-full bg-muted" />}
            <button
              type="button"
              aria-label={`Close ${t.title}`}
              onClick={() => onClose(t.id)}
              className={cx(
                'grid size-5 cursor-pointer place-items-center rounded-[5px] text-faint hover:bg-track hover:text-text',
                'focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent',
                !active && 'opacity-0 group-hover:opacity-100',
              )}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        aria-label="New query"
        title={full ? `At most ${MAX_TABS} open queries. Close one first.` : 'New query'}
        disabled={full}
        onClick={onNew}
        className="grid shrink-0 cursor-pointer place-items-center px-3.5 text-faint hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45"
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
