import type { TotpConfirmResponse, TotpEnrolment } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { Button, Dialog, Field, Input, toast } from '../../components/ui';
import { RecoveryCodesShown } from './RecoveryCodesShown';
import { errorText } from './parts';

const EXPIRED = 'That pairing expired. Start again.';

/**
 * Turn two-factor authentication on (`first`), which ends with its recovery codes, or replace the authenticator. The secret
 * and the codes live in this component's state only and go when the dialog closes.
 */
export function RepairDialog({ first, onClose }: { first: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const [password, setPassword] = useState('');
  const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start(): Promise<void> {
    const res = await api<TotpEnrolment>('/api/account/totp/start', { method: 'POST', body: { currentPassword: password } });
    setPassword('');
    setEnrolment(res);
    setCode('');
  }

  async function confirm(): Promise<void> {
    let res: TotpConfirmResponse;
    try {
      res = await api<TotpConfirmResponse>('/api/account/totp/confirm', { method: 'POST', body: { code: code.trim() } });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'no_pending_enrolment') {
        setEnrolment(null);
        throw new Error(EXPIRED);
      }
      throw err;
    }
    toast(`${res.recoveryCodes ? 'Two-factor authentication is on' : 'Authenticator re-paired'}. Other sessions were signed out.`);
    void queryClient.invalidateQueries({ queryKey: ['session'] });
    if (res.recoveryCodes) setCodes(res.recoveryCodes);
    else onClose();
  }

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      await (enrolment ? confirm() : start());
      setPending(false);
    } catch (err) {
      setError(errorText(err));
      setPending(false);
    }
  }

  if (codes) return <RecoveryCodesShown codes={codes} title="Save your recovery codes" onClose={onClose} />;

  return (
    <Dialog
      open
      onClose={onClose}
      title={first ? 'Turn on two-factor authentication' : 'Re-pair authenticator'}
      dismissable={!pending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={pending}>
            {enrolment ? 'Verify' : 'Continue'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void submit(e)} className="flex flex-col gap-3.5">
        {enrolment ? (
          <>
            <p className="text-md text-muted">Scan the QR code with your authenticator app, then enter the 6-digit code it shows.</p>
            <div className="flex justify-center">
              <img
                alt="QR code for your authenticator app"
                src={`data:image/svg+xml;utf8,${encodeURIComponent(enrolment.qrSvg)}`}
                className="size-[184px] rounded-control bg-white p-1.5"
              />
            </div>
            <div>
              <p className="mb-1.5 text-xs text-muted">Can't scan? Enter this secret by hand:</p>
              <div
                data-testid="totp-secret"
                className="rounded-control border border-input-border bg-input px-3 py-2 font-mono text-md break-all text-strong select-all"
              >
                {enrolment.totpSecret}
              </div>
            </div>
            <Field label="6-digit code" error={error}>
              <Input
                mono
                value={code}
                onChange={(e) => setCode(e.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                data-autofocus
              />
            </Field>
          </>
        ) : (
          <>
            <p className="text-md text-muted">
              {first
                ? 'Signing in will also take a 6-digit code from an authenticator app on your phone. Enter your password to start.'
                : 'Enter your password to pair a new authenticator. The old one stops working once you confirm.'}
            </p>
            <Field label="Current password" error={error}>
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required data-autofocus />
            </Field>
          </>
        )}
      </form>
    </Dialog>
  );
}
