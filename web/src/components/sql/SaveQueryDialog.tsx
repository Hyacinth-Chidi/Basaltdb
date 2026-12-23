import type { SavedQuery } from '@basalt/shared';
import { useId, useState, type FormEvent } from 'react';
import { useCreateSavedQuery } from '../../api/queries';
import { Button, Dialog, Field, Input } from '../ui';
import { messageOf } from './message';

interface SaveQueryDialogProps {
  projectName: string;
  sql: string;
  initialName: string;
  onSaved(q: SavedQuery): void;
  onClose(): void;
}

/** Names a query the first time it is saved (mockup 05 §5). */
export function SaveQueryDialog({ projectName, sql, initialName, onSaved, onClose }: SaveQueryDialogProps) {
  const formId = useId();
  const [name, setName] = useState(initialName);
  const create = useCreateSavedQuery(projectName);

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (name.trim() !== '' && !create.isPending) create.mutate({ name: name.trim(), sql }, { onSuccess: onSaved });
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Save query"
      dismissable={!create.isPending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={create.isPending} disabled={name.trim() === ''}>
            Save
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-3.5">
        <p className="-mt-2 text-sm text-muted">Saved in {projectName}, next to your tables.</p>
        <Field label="Name" error={create.error ? messageOf(create.error) : undefined}>
          <Input data-autofocus autoComplete="off" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}
