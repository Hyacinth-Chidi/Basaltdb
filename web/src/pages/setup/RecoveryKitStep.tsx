import type { CsrfResponse, RecoveryKit } from '@basalt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { api, setCsrfToken } from '../../api/client';
import { AuthCardBody, AuthCardFooter, AuthCardHeader } from '../../components/shell/AuthLayout';
import { Button, CopyButton, Field } from '../../components/ui';

export function RecoveryKitStep() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // The key is a secret: don't keep it in the query cache once this step unmounts.
  const kit = useQuery({
    queryKey: ['setup', 'recovery-kit'],
    queryFn: () => api<RecoveryKit>('/api/setup/recovery-kit'),
    gcTime: 0,
    staleTime: 0,
  });

  const finish = useMutation({
    mutationFn: () => api<CsrfResponse>('/api/setup/finish', { method: 'POST' }),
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
        description="Keep this key off this server, for example in a password manager. If the VPS is ever lost, it lets you restore every project with the same passwords. Until then it is also in Dokploy, on Basaltdb’s Environment tab, as BASALT_SECRET_KEY."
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
      </AuthCardBody>
      <AuthCardFooter>
        <Button variant="primary" loading={finish.isPending} onClick={() => finish.mutate()}>
          Finish setup
        </Button>
      </AuthCardFooter>
    </div>
  );
}
