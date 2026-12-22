import { PageHeader } from '../../components/ui';
import { DefaultsSection } from './DefaultsSection';

export function DefaultsPage() {
  return (
    <>
      <PageHeader title="New-project defaults" meta="What a new project starts with." />
      <DefaultsSection />
    </>
  );
}
