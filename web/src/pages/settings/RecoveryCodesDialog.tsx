import type { RecoveryCodesResponse } from '@basalt/shared';
import { Download, TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { Button, Checkbox, CopyButton, Dialog, Field, Input } from '../../components/ui';
import { errorText } from './parts';

const HEADER = 'Basalt recovery codes — each works once';

function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** Generate new recovery codes. The codes live in this component's state only; once shown, the dialog can't be dismissed until they're saved. */
export function RecoveryCodesDialog({ onClose }: { onClose: () => void }) {
  const formId = useId();
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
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

  if (codes) {
    return (
      <Dialog
        open
        onClose={onClose}
        title="Your new recovery codes"
        dismissable={false}
        footer={
          <Button variant="primary" disabled={!saved} onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-3.5">
          <p className="flex items-start gap-2 text-md text-warn">
            <TriangleAlert className="mt-px size-4 shrink-0" aria-hidden="true" />
            <span>Your old codes stop working now. Each new code signs you in once; they won't be shown again.</span>
          </p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-control border border-input-border bg-input px-3 py-3 font-mono text-md text-strong">
            {codes.map((code) => (
              <span key={code} data-testid="recovery-code">
                {code}
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <CopyButton text={codes.join('\n')} label="Copy all" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => downloadText('basalt-recovery-codes.txt', `${HEADER}\n${codes.join('\n')}\n`)}
            >
              <Download aria-hidden="true" />
              Download .txt
            </Button>
          </div>
          <Checkbox checked={saved} onChange={setSaved} label="I saved these codes" />
        </div>
      </Dialog>
    );
  }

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
