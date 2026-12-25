import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { Button, Dialog, Field, Input, toast } from '../../components/ui';
import { errorText } from './parts';

/** Turn two-factor authentication off: signing in takes only the password, and the recovery codes go. */
export function TwoFactorOffDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      await api<void>('/api/account/totp/disable', { method: 'POST', body: { currentPassword: password } });
      toast('Two-factor authentication is off.');
      void queryClient.invalidateQueries({ queryKey: ['session'] });
      onClose();
    } catch (err) {
      setError(errorText(err));
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Turn off two-factor authentication"
      dismissable={!pending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="danger" loading={pending}>
            Turn off
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void submit(e)} className="flex flex-col gap-3.5">
        <p className="text-md text-muted">Your password will be all that protects your databases. Your recovery codes stop working too.</p>
        <Field label="Current password" error={error}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required data-autofocus />
        </Field>
      </form>
    </Dialog>
  );
}
