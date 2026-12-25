import type { RecoveryCodesResponse } from '@basalt/shared';
import { useId, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { Button, Dialog, Field, Input } from '../../components/ui';
import { RecoveryCodesShown } from './RecoveryCodesShown';
import { errorText } from './parts';

/** Generate new recovery codes. The codes live in this component's state only. */
export function RecoveryCodesDialog({ onClose }: { onClose: () => void }) {
  const formId = useId();
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await api<RecoveryCodesResponse>('/api/account/recovery-codes', { method: 'POST', body: { currentPassword: password } });
      setPassword('');
      setCodes(res.recoveryCodes);
    } catch (err) {
      setError(errorText(err));
    }
    setPending(false);
  }

  if (codes) return <RecoveryCodesShown codes={codes} title="Your new recovery codes" note="Your old codes stop working now." onClose={onClose} />;

  return (
    <Dialog
      open
      onClose={onClose}
      title="Generate new recovery codes"
      dismissable={!pending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={pending}>
            Generate codes
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void submit(e)} className="flex flex-col gap-3.5">
        <p className="text-md text-muted">Your old codes stop working now.</p>
        <Field label="Current password" error={error}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required data-autofocus />
        </Field>
      </form>
    </Dialog>
  );
}
