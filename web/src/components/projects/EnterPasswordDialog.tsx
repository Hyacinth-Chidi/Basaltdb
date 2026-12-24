import type { ProjectDetail } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { Button, Dialog, Field, Input, toast } from '../ui';

/** The password an adopted project's app already uses. Postgres checks it before Basalt keeps it. */
export function EnterPasswordDialog({ project, onClose }: { project: ProjectDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Not a mutation: TanStack's MutationCache would keep the password for its gcTime.
  async function save(e?: FormEvent): Promise<void> {
    e?.preventDefault();
    if (password === '' || saving) return;
    setError(null);
    setSaving(true);
    try {
      await api<void>(`/api/projects/${encodeURIComponent(project.name)}/password`, { method: 'POST', body: { password } });
      void queryClient.invalidateQueries({ queryKey: ['project', project.name] });
      toast('Password saved');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Couldn’t save the password. Try again.');
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!saving}
      title="Enter password"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" disabled={password === ''} loading={saving} onClick={() => void save()}>
            Save password
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3.5" onSubmit={(e) => void save(e)}>
        <p>
          The one your app already uses for <span className="font-mono text-code-key">{project.roleName}</span>. It’s in the app’s DATABASE_URL. Nothing
          changes on the server.
        </p>
        <Field label="Password" error={error}>
          <Input data-autofocus type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}
