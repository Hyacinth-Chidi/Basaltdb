import type { SetupStartRequest, SetupStartResponse } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { sessionQuery } from '../../api/queries';
import { AuthCardBody, AuthCardFooter, AuthCardHeader } from '../../components/shell/AuthLayout';
import { Button, Field, Input } from '../../components/ui';

const TOKEN_HELP = "That setup token doesn't match. Find BASALT_SETUP_TOKEN in Dokploy, on Basaltdb’s Environment tab.";

export function AccountStep({ onDone }: { onDone: (start: SetupStartResponse) => void }) {
  const queryClient = useQueryClient();
  const [setupToken, setSetupToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const start = useMutation({
    mutationFn: async (body: SetupStartRequest): Promise<SetupStartResponse> => {
      const res = await api<SetupStartResponse>('/api/setup/start', { method: 'POST', body });
      // The server just opened a setup session; fetch its CSRF token for the writes that follow.
      await queryClient.fetchQuery({ ...sessionQuery, staleTime: 0 });
      return res;
    },
    onSuccess: onDone,
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (password !== confirm) {
      setConfirmError("Passwords don't match");
      return;
    }
    setConfirmError(null);
    start.mutate({ setupToken, email, password });
  }

  const apiError = start.error instanceof ApiError ? start.error : null;
  const tokenError = apiError?.code === 'setup_token' ? TOKEN_HELP : null;
  let otherError: string | null = null;
  if (apiError && apiError.code !== 'setup_token') otherError = apiError.message;
  else if (start.error && !apiError) otherError = 'Something went wrong. Try again.';

  return (
    <form onSubmit={submit}>
      <AuthCardHeader title="Create your account" description="This account will be the only admin." />
      <AuthCardBody>
        <Field label="Setup token" error={tokenError}>
          <Input mono value={setupToken} onChange={(e) => setSetupToken(e.target.value)} autoComplete="off" required />
        </Field>
        <Field label="Email" hint="You sign in with it. Basaltdb never sends email.">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </Field>
        <Field label="Password" hint="At least 12 characters.">
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
        </Field>
        <Field label="Confirm password" error={confirmError ?? otherError}>
          <Input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
        </Field>
      </AuthCardBody>
      <AuthCardFooter>
        <Button type="submit" variant="primary" loading={start.isPending}>
          Continue
        </Button>
      </AuthCardFooter>
    </form>
  );
}
