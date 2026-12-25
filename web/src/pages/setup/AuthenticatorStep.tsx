import type { SetupStartResponse, SetupVerifyResponse } from '@basalt/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { AuthCardBody, AuthCardFooter, AuthCardHeader } from '../../components/shell/AuthLayout';
import { Button, Field, Input } from '../../components/ui';

const CODE_HELP = "That code didn't work. Check your phone's time and try the newest code.";

export function AuthenticatorStep({ start, onDone, onSkip }: { start: SetupStartResponse; onDone: (codes: string[]) => void; onSkip: () => void }) {
  const [code, setCode] = useState('');
  const verify = useMutation({
    mutationFn: (value: string) => api<SetupVerifyResponse>('/api/setup/verify-totp', { method: 'POST', body: { code: value } }),
    onSuccess: (res) => onDone(res.recoveryCodes),
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    verify.mutate(code.trim());
  }

  const error =
    verify.error instanceof ApiError && verify.error.code === 'invalid_code'
      ? CODE_HELP
      : verify.error instanceof ApiError
        ? verify.error.message
        : verify.error
          ? 'Something went wrong. Try again.'
          : null;

  return (
    <form onSubmit={submit}>
      <AuthCardHeader
        title="Add an authenticator (optional)"
        description="With one, signing in also takes a 6-digit code from your phone. Without one, your password is all that protects your databases. You can add it later in Settings → Account."
      />
      <AuthCardBody>
        <p className="text-md text-muted">Scan the QR code with an authenticator app, then enter the code it shows.</p>
        <div className="flex justify-center">
          <img
            alt="QR code for your authenticator app"
            src={`data:image/svg+xml;utf8,${encodeURIComponent(start.qrSvg)}`}
            className="size-[184px] rounded-control bg-white p-1.5"
          />
        </div>
        <div>
          <p className="mb-1.5 text-xs text-muted">Can't scan? Enter this secret by hand:</p>
          <div
            data-testid="totp-secret"
            className="rounded-control border border-input-border bg-input px-3 py-2 font-mono text-md break-all text-strong select-all"
          >
            {start.totpSecret}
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
          />
        </Field>
      </AuthCardBody>
      <AuthCardFooter>
        <Button variant="ghost" onClick={onSkip} disabled={verify.isPending}>
          Skip for now
        </Button>
        <Button type="submit" variant="primary" loading={verify.isPending}>
          Verify
        </Button>
      </AuthCardFooter>
    </form>
  );
}
