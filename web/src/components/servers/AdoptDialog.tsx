import type { AdoptableDatabase, AdoptableDatabases } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { useAdoptableDatabases } from '../../api/queries';
import { limitedText } from '../../lib/adopted';
import { formatBytes } from '../../lib/format';
import { validateProjectName } from '../../lib/project-name';
import { Notice } from '../backups/Notice';
import { Button, Dialog, Field, Input, Select, toast } from '../ui';

function AdoptForm({ serverId, db, logins, onDone, onCancel }: {
  serverId: number; db: AdoptableDatabase; logins: string[]; onDone: () => void; onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(db.suggestedName);
  const [roleName, setRoleName] = useState(db.ownerCanLogin ? db.owner : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const checked = validateProjectName(name);
  const nameError = checked.ok ? null : checked.message;

  async function adopt(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (nameError !== null || roleName === '' || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api<void>(`/api/servers/${serverId}/adopt`, { method: 'POST', body: { dbName: db.name, name, roleName } });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['servers'] });
      toast(`Added ${name}`);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Couldn’t add the database. Try again.');
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void adopt(e)} className="flex flex-col gap-3 border-t border-border-soft px-3.5 py-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Project name" hint="The database keeps its own name." error={nameError}>
          <Input data-autofocus mono autoComplete="off" spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="User your app connects as" hint={db.ownerCanLogin ? 'The database’s owner, unless you know better.' : `${db.owner}, its owner, can’t log in.`}>
          <Select value={roleName} onChange={(e) => setRoleName(e.target.value)}>
            <option value="" disabled>
              Pick a user
            </option>
            {logins.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {db.limitedReason !== null && roleName === db.owner && (
        <Notice tone="warn">
          <span className="font-mono">{db.owner}</span> {limitedText(db.limitedReason)}, so Basaltdb won’t change its password or connection limit. Everything else works.
        </Notice>
      )}
      {error !== null && <Notice tone="danger">{error}</Notice>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" loading={saving} disabled={nameError !== null || roleName === ''}>
          Add to projects
        </Button>
      </div>
    </form>
  );
}

/** Pick a connected server's databases to manage. Adding one changes nothing on the server. */
export function AdoptDialog({ serverId, serverName, onClose }: { serverId: number; serverName: string; onClose: () => void }) {
  const query = useAdoptableDatabases(serverId);
  const [open, setOpen] = useState<string | null>(null);
  const data: AdoptableDatabases | undefined = query.data;

  return (
    <Dialog open onClose={onClose} title={`Databases on ${serverName}`} widthClass="max-w-[640px]" footer={<Button variant="secondary" onClick={onClose}>Done</Button>}>
      <p className="mb-3 text-md text-muted">Add the ones Basaltdb should back up and show as projects. Your apps notice nothing.</p>
      {query.isError ? (
        <Notice tone="danger">{query.error instanceof ApiError ? query.error.message : 'Couldn’t list the databases.'}</Notice>
      ) : data === undefined ? (
        <p className="py-4 text-md text-muted">Looking…</p>
      ) : data.databases.length === 0 ? (
        <p className="py-4 text-md text-muted">No databases here besides postgres, which is Postgres’s own.</p>
      ) : (
        <ul className="max-h-[52vh] overflow-y-auto rounded-control border border-border">
          {data.databases.map((db) => (
            <li key={db.name} className="border-b border-border-soft last:border-b-0">
              <div className="flex items-center gap-3 px-3.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-md font-semibold text-strong">{db.name}</div>
                  <div className="text-xs text-muted">
                    {formatBytes(db.sizeBytes)} · owner <span className="font-mono">{db.owner}</span>
                  </div>
                  {db.problem !== null && <div className="mt-0.5 text-xs text-danger-soft">{db.problem}</div>}
                </div>
                {db.project !== null ? (
                  <Link to="/projects/$name" params={{ name: db.project }} className="text-md font-medium text-ok hover:underline">
                    {db.project}
                  </Link>
                ) : open !== db.name ? (
                  <Button variant="secondary" size="sm" disabled={db.problem !== null} onClick={() => setOpen(db.name)} aria-label={`Add ${db.name}`}>
                    Add
                  </Button>
                ) : null}
              </div>
              {open === db.name && db.project === null && (
                <AdoptForm
                  serverId={serverId}
                  db={db}
                  logins={data.logins}
                  onCancel={() => setOpen(null)}
                  onDone={() => {
                    setOpen(null);
                    void query.refetch();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
