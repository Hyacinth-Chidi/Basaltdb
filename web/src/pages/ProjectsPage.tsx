import { Layers } from 'lucide-react';
import { useServers } from '../api/queries';
import { ServerStrip } from '../components/servers/ServerStrip';
import { EmptyState, PageHeader } from '../components/ui';
import { plural } from '../lib/format';
import { countServers } from '../lib/servers';

/** Home after login (mockup 02 §2). Projects arrive in M2; until then the server strip and an empty state. */
export function ProjectsPage() {
  const servers = useServers();
  const counts = servers.data ? countServers(servers.data) : null;
  const meta = counts
    ? `${plural(counts.enabled, 'Postgres server')} · ${counts.online} online`
    : servers.isError
      ? "Couldn't check the Postgres servers"
      : 'Checking Postgres servers…';

  return (
    <>
      <PageHeader title="Projects" meta={meta} />
      <ServerStrip />
      <EmptyState
        icon={Layers}
        title="No projects yet"
        body="Your projects will appear here. Creating projects arrives in the next update."
      />
    </>
  );
}
