import { useParams } from '@tanstack/react-router';
import { PageHeader } from '../../components/ui';

/** Placeholder so the route exists; Task 12 replaces it with the real Backups page (mockup 04 §1). */
export function BackupsPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  return <PageHeader title="Backups" meta={name} />;
}
