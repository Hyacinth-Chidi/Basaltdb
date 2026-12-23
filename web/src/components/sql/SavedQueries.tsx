import type { SavedQuery } from '@basalt/shared';
import { FileCode, Pencil, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useDeleteSavedQuery, useSavedQueries, useUpdateSavedQuery } from '../../api/queries';
import { Button, Dialog, toast } from '../ui';
import { cx } from '../ui/cx';
import { messageOf } from './message';
import { PanelHeading } from './SchemaPanel';

interface SavedQueriesProps {
  projectName: string;
  /** The saved query the active tab shows. */
  activeId: number | null;
  onOpen(q: SavedQuery): void;
  onRenamed(q: SavedQuery): void;
  onDeleted(id: number): void;
}

const ACTION =
  'hidden size-6 shrink-0 cursor-pointer place-items-center text-faint group-focus-within:grid group-hover:grid hover:text-text '
  + 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent';

function RenameInput({ query, onDone }: { query: SavedQuery; onDone(name: string | null): void }) {
  const [value, setValue] = useState(query.name);
  const done = () => onDone(value.trim() !== '' && value.trim() !== query.name ? value.trim() : null);
  return (
    <input
      autoFocus
      aria-label={`New name for ${query.name}`}
      value={value}
      maxLength={80}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') onDone(null);
      }}
      className="my-0.5 w-full min-w-0 rounded-[6px] border border-input-border bg-input px-1.5 py-1 text-sm text-strong outline-none focus:border-accent"
    />
  );
}

/** The project's saved queries, under its tables (mockup 05 §1). */
export function SavedQueries({ projectName, activeId, onOpen, onRenamed, onDeleted }: SavedQueriesProps) {
  const saved = useSavedQueries(projectName);
  const update = useUpdateSavedQuery(projectName);
  const remove = useDeleteSavedQuery(projectName);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<SavedQuery | null>(null);

  function rename(q: SavedQuery, name: string | null): void {
    setRenaming(null);
    if (name !== null) update.mutate({ id: q.id, name }, { onSuccess: onRenamed, onError: (e) => toast(messageOf(e)) });
  }

  return (
    <div className="mt-2">
      <PanelHeading count={saved.data ? String(saved.data.length) : null}>Saved queries</PanelHeading>
      {saved.data?.length === 0 && <p className="px-1.5 py-1 text-sm text-muted">None yet. Save keeps a query here.</p>}
      {saved.data === undefined && saved.error && (
        <p role="alert" className="px-1.5 py-1 text-sm text-danger-soft">
          {messageOf(saved.error)}
        </p>
      )}
      <ul className="flex flex-col gap-px">
        {saved.data?.map((q) =>
          renaming === q.id ? (
            <li key={q.id}>
              <RenameInput query={q} onDone={(name) => rename(q, name)} />
            </li>
          ) : (
            <li key={q.id} className={cx('group flex items-center rounded-[6px] text-sm', q.id === activeId ? 'bg-[#14171d]' : 'hover:bg-white/[0.03]')}>
              <button
                type="button"
                title={q.name}
                onClick={() => onOpen(q)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] px-1.5 py-[5px] text-left text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                <FileCode className="size-[13px] shrink-0 text-faint" aria-hidden="true" />
                <span className="truncate">{q.name}</span>
              </button>
              <button type="button" aria-label={`Rename ${q.name}`} title="Rename" onClick={() => setRenaming(q.id)} className={ACTION}>
                <Pencil className="size-3" aria-hidden="true" />
              </button>
              <button type="button" aria-label={`Delete ${q.name}`} title="Delete" onClick={() => setDeleting(q)} className={ACTION}>
                <Trash2 className="size-3" aria-hidden="true" />
              </button>
            </li>
          ),
        )}
      </ul>
      {deleting && (
        <Dialog
          open
          onClose={() => setDeleting(null)}
          title="Delete this saved query?"
          dismissable={!remove.isPending}
          footer={
            <>
              <Button variant="ghost" data-autofocus onClick={() => setDeleting(null)} disabled={remove.isPending}>
                Cancel
              </Button>
              <Button
                variant="danger"
                loading={remove.isPending}
                onClick={() =>
                  remove.mutate(deleting.id, {
                    onSuccess: () => {
                      onDeleted(deleting.id);
                      setDeleting(null);
                    },
                    onError: (e) => {
                      toast(messageOf(e));
                      setDeleting(null);
                    },
                  })
                }
              >
                Delete
              </Button>
            </>
          }
        >
          <p>
            <b className="font-[550] text-strong">{deleting.name}</b> is removed for good. No data in {projectName} changes.
          </p>
        </Dialog>
      )}
    </div>
  );
}
