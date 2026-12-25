import type { LoginRequest, LoginResponse } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, setCsrfToken } from '../api/client';
import { APP_NAME } from '../brand';
import { AuthCardBody, AuthCardFooter, AuthCardHeader, AuthLayout } from '../components/shell/AuthLayout';
import { Button, Field, Input } from '../components/ui';

/** Email and password; the code is asked for only once those are right and two-factor authentication is on. */
export function LoginPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [askCode, setAskCode] = useState(false);
  const [code, setCode] = useState('');
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (askCode) codeRef.current?.focus();
  }, [askCode]);

  const login = useMutation({
    mutationFn: (body: LoginRequest) => api<LoginResponse>('/api/auth/login', { method: 'POST', body }),
    onSuccess: async (res) => {
      if ('codeNeeded' in res) {
        setAskCode(true);
        return;
      }
      setCsrfToken(res.csrfToken);
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      await navigate({ to: '/projects' });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    login.mutate(askCode ? { email, password, code: code.trim() } : { email, password });
  }

  const error = login.error instanceof ApiError ? login.error.message : login.error ? 'Something went wrong. Try again.' : null;

  return (
    <AuthLayout>
      <form onSubmit={submit}>
        <AuthCardHeader title={`Sign in to ${APP_NAME}`} />
        <AuthCardBody>
          <Field label="Email">
            {/* Not type="email": an install from before emails still signs in with its username. */}
            <Input value={email} onChange={(e) => setEmail(e.target.value)} inputMode="email" autoCapitalize="none" autoComplete="username" required />
          </Field>
          <Field label="Password" error={askCode ? null : error}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </Field>
          {askCode && (
            <Field label="Code" hint="6-digit code from your authenticator app, or a recovery code" error={error}>
              <Input ref={codeRef} mono value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required />
            </Field>
          )}
        </AuthCardBody>
        <AuthCardFooter>
          <Button type="submit" variant="primary" loading={login.isPending}>
            Sign in
          </Button>
        </AuthCardFooter>
      </form>
    </AuthLayout>
  );
}
