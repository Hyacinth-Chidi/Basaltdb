import { PageHeader } from '../../components/ui';
import { PublicHostSection } from './PublicHostSection';

export function PublicAddressPage() {
  return (
    <>
      <PageHeader title="Public address" meta="The hostname apps use to reach this VPS’s databases." />
      <PublicHostSection />
    </>
  );
}
