import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { useSessionInfo } from '../../api/queries';
import { Button, toast } from '../../components/ui';
import { plural } from '../../lib/format';
import { PasswordDialog } from './PasswordDialog';
import { RecoveryCodesDialog } from './RecoveryCodesDialog';
import { RepairDialog } from './RepairDialog';
import { Row, Section } from './parts';

type Open = 'password' | 'repair' | 'codes' | null;

export function AccountSection() {
  const username = useSessionInfo().data?.username;
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  const logoutOthers = useMutation({
    mutationFn: () => api<{ revoked: number }>('/api/auth/logout-others', { method: 'POST' }),
    onSuccess: ({ revoked }) => toast(`Logged out ${plural(revoked, 'other session')}`),
    onError: (error) => toast(`Couldn't log out other sessions. ${error.message}`),
  });

  return (
    <Section title="Account">
      <Row label="Username" description="The one admin account of this dashboard.">
        <span className="font-medium text-strong">{username}</span>
      </Row>
      <Row label="Password" description="Changing it signs out every other session.">
        <Button variant="secondary" onClick={() => setOpen('password')}>
          Change password…
        </Button>
      </Row>
      <Row label="Two-factor authentication" description="Pair a new authenticator app. The old one stops working.">
        <Button variant="secondary" onClick={() => setOpen('repair')}>
          Re-pair authenticator…
        </Button>
      </Row>
      <Row label="Recovery codes" description="Ten one-time codes for when you lose your authenticator. Generating new ones replaces the old.">
        <Button variant="secondary" onClick={() => setOpen('codes')}>
          Generate new codes…
        </Button>
      </Row>
      <Row label="Sessions" description="Sign out every other browser and device. This one stays signed in.">
        <Button variant="secondary" loading={logoutOthers.isPending} onClick={() => logoutOthers.mutate()}>
          Log out other sessions
        </Button>
      </Row>
      {open === 'password' && <PasswordDialog onClose={close} />}
      {open === 'repair' && <RepairDialog onClose={close} />}
      {open === 'codes' && <RecoveryCodesDialog onClose={close} />}
    </Section>
  );
}
