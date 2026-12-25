import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { useSessionInfo } from '../../api/queries';
import { Button, toast } from '../../components/ui';
import { plural } from '../../lib/format';
import { PasswordDialog } from './PasswordDialog';
import { RecoveryCodesDialog } from './RecoveryCodesDialog';
import { RepairDialog } from './RepairDialog';
import { TwoFactorOffDialog } from './TwoFactorOffDialog';
import { Row, Section } from './parts';

type Open = 'password' | 'turn-on' | 'repair' | 'turn-off' | 'codes' | null;

export function AccountSection() {
  const session = useSessionInfo().data;
  const twoFactor = session?.twoFactor ?? false;
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  const logoutOthers = useMutation({
    mutationFn: () => api<{ revoked: number }>('/api/auth/logout-others', { method: 'POST' }),
    onSuccess: ({ revoked }) => toast(`Logged out ${plural(revoked, 'other session')}`),
    onError: (error) => toast(`Couldn't log out other sessions. ${error.message}`),
  });

  return (
    <Section title="Account">
      <Row label="Email" description="The one admin account of this dashboard.">
        <span className="font-medium text-strong">{session?.email}</span>
      </Row>
      <Row label="Password" description="Changing it signs out every other session.">
        <Button variant="secondary" onClick={() => setOpen('password')}>
          Change password…
        </Button>
      </Row>
      {twoFactor ? (
        <>
          <Row label="Two-factor authentication" description="On. Signing in also takes a code from your authenticator app.">
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setOpen('repair')}>
                Re-pair authenticator…
              </Button>
              <Button variant="secondary" onClick={() => setOpen('turn-off')}>
                Turn off…
              </Button>
            </div>
          </Row>
          <Row label="Recovery codes" description="Ten one-time codes for when you lose your authenticator. Generating new ones replaces the old.">
            <Button variant="secondary" onClick={() => setOpen('codes')}>
              Generate new codes…
            </Button>
          </Row>
        </>
      ) : (
        <Row label="Two-factor authentication" description="Off. Your password is all that protects your databases.">
          <Button variant="secondary" onClick={() => setOpen('turn-on')}>
            Turn on…
          </Button>
        </Row>
      )}
      <Row label="Sessions" description="Sign out every other browser and device. This one stays signed in.">
        <Button variant="secondary" loading={logoutOthers.isPending} onClick={() => logoutOthers.mutate()}>
          Log out other sessions
        </Button>
      </Row>
      {open === 'password' && <PasswordDialog onClose={close} />}
      {open === 'turn-on' && <RepairDialog first onClose={close} />}
      {open === 'repair' && <RepairDialog first={false} onClose={close} />}
      {open === 'turn-off' && <TwoFactorOffDialog onClose={close} />}
      {open === 'codes' && <RecoveryCodesDialog onClose={close} />}
    </Section>
  );
}
