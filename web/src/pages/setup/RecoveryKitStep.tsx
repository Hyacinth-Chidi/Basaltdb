import type { CsrfResponse, RecoveryKit } from '@basalt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { api, setCsrfToken } from '../../api/client';
import { AuthCardBody, AuthCardFooter, AuthCardHeader } from '../../components/shell/AuthLayout';
import { Button, Checkbox, CopyButton, Field } from '../../components/ui';

export function RecoveryKitStep() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [saved, setSaved] = useState(false);

  // The key is a secret: don't keep it in the query cache once this step unmounts.
  const kit = useQuery({
    queryKey: ['setup', 'recovery-kit'],
    queryFn: () => api<RecoveryKit>('/api/setup/recovery-kit'),
    gcTime: 0,
    staleTime: 0,
  });

  const finish = useMutation({
    mutationFn: () => api<CsrfResponse>('/api/setup/finish', { method: 'POST', body: { savedRecoveryKit: true } }),
    onSuccess: async (res) => {
      setCsrfToken(res.csrfToken);
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      await navigate({ to: '/projects' });
    },
  });

  return (
    <div>
      <AuthCardHeader
        title="Save your recovery kit"
        description="Save this key off this server (e.g. in your password manager). If the VPS is ever lost, it lets you restore every project with the same passwords."
      />
      <AuthCardBody>
        <Field label="Recovery key" error={kit.error ? kit.error.message : finish.error?.message}>
          <div className="flex items-center gap-2">
            <div
              data-testid="secret-key"
              className="min-h-[38px] flex-1 rounded-control border border-input-border bg-input px-3 py-2 font-mono text-md break-all text-strong select-all"
            >
              {kit.data?.secretKey}
            </div>
            {kit.data && <CopyButton text={kit.data.secretKey} />}
          </div>
        </Field>
        <Checkbox checked={saved} onChange={setSaved} label="I saved the recovery kit" />
      </AuthCardBody>
      <AuthCardFooter>
        <Button variant="primary" disabled={!saved || !kit.data} loading={finish.isPending} onClick={() => finish.mutate()}>
          Finish setup
        </Button>
      </AuthCardFooter>
    </div>
  );
}
