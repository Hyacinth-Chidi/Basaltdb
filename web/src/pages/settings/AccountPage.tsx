import { PageHeader } from '../../components/ui';
import { AccountSection } from './AccountSection';

export function AccountPage() {
  return (
    <>
      <PageHeader title="Account" meta="Your sign-in, password and recovery codes." />
      <AccountSection />
    </>
  );
}
