import type { CsrfResponse, LoginRequest } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { ApiError, api, setCsrfToken } from '../api/client';
import { APP_NAME } from '../brand';
import { AuthCardBody, AuthCardFooter, AuthCardHeader, AuthLayout } from '../components/shell/AuthLayout';
import { Button, Field, Input } from '../components/ui';

export function LoginPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');

  const login = useMutation({
    mutationFn: (body: LoginRequest) => api<CsrfResponse>('/api/auth/login', { method: 'POST', body }),
    onSuccess: async (res) => {
      setCsrfToken(res.csrfToken);
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      await navigate({ to: '/projects' });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    login.mutate({ username, password, code: code.trim() });
  }

  const error = login.error instanceof ApiError ? login.error.message : login.error ? 'Something went wrong. Try again.' : null;

  return (
    <AuthLayout>
      <form onSubmit={submit}>
        <AuthCardHeader title={`Sign in to ${APP_NAME}`} />
        <AuthCardBody>
          <Field label="Username">
            <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </Field>
          <Field label="Password">
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </Field>
          <Field label="Code" hint="6-digit code from your authenticator app, or a recovery code" error={error}>
            <Input mono value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required />
          </Field>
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
