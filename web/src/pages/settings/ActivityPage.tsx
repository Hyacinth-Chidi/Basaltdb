import { PageHeader } from '../../components/ui';
import { AuditLogSection } from './AuditLogSection';

export function ActivityPage() {
  return (
    <>
      <PageHeader title="Activity log" meta="What was done in this dashboard, and by whom." />
      <AuditLogSection />
    </>
  );
}
