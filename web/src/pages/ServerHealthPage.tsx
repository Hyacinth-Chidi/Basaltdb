import type { ServerView } from '@basalt/shared';
import type { ReactNode } from 'react';
import { useServers } from '../api/queries';
import { ServerStatus } from '../components/servers/ServerStatus';
import { ServerStrip } from '../components/servers/ServerStrip';
import { Badge, PageHeader, Panel } from '../components/ui';
import { NO_VALUE, formatConnections, formatUptime } from '../lib/format';

const COLUMNS = ['Server', 'Version', 'Status', 'Uptime', 'Connections', 'Shared buffers'];

function ServerRow({ server }: { server: ServerView }) {
  return (
    <tr className="border-b border-border-soft last:border-b-0">
      <td className="px-4 py-[11px] align-top font-semibold whitespace-nowrap text-strong">{server.name}</td>
      <td className="px-4 py-[11px] align-top whitespace-nowrap">
        <span className="inline-flex items-center gap-2">
          Postgres {server.majorVersion}
          {server.isPrimary && <Badge tone="neutral">primary</Badge>}
        </span>
      </td>
      <td className="px-4 py-[11px] align-top">
        <ServerStatus server={server} />
      </td>
      <td className="px-4 py-[11px] align-top whitespace-nowrap text-muted tabular-nums">{formatUptime(server.uptimeSeconds)}</td>
      <td className="px-4 py-[11px] align-top whitespace-nowrap text-muted tabular-nums">
        {formatConnections(server.connections, server.maxConnections)}
      </td>
      <td className="px-4 py-[11px] align-top whitespace-nowrap text-muted tabular-nums">{server.sharedBuffers ?? NO_VALUE}</td>
    </tr>
  );
}

/** A full-width row for loading, error and empty states. */
function MessageRow({ children }: { children: ReactNode }) {
  return (
    <tr>
      <td colSpan={COLUMNS.length} className="px-4 py-[11px] text-muted">
        {children}
      </td>
    </tr>
  );
}

/** VPS usage and every Postgres server Basalt knows, with its probe result (spec §8.10). */
export function ServerHealthPage() {
  const servers = useServers();

  return (
    <>
      <PageHeader title="Server health" meta="This VPS and its Postgres servers." />
      <ServerStrip />
      <Panel className="overflow-x-auto">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-border">
              {COLUMNS.map((column) => (
                <th
                  key={column}
                  scope="col"
                  className="px-4 py-2.5 text-2xs font-semibold tracking-[0.06em] whitespace-nowrap text-faint uppercase"
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {servers.data ? (
              servers.data.length > 0 ? (
                servers.data.map((server) => <ServerRow key={server.id} server={server} />)
              ) : (
                <MessageRow>No Postgres servers are set up. Check BASALT_PG_VERSIONS in deploy/.env.</MessageRow>
              )
            ) : servers.isError ? (
              <MessageRow>
                <span className="text-danger-soft">Couldn't load the servers. {servers.error.message}</span>
              </MessageRow>
            ) : (
              <MessageRow>Checking servers…</MessageRow>
            )}
          </tbody>
        </table>
      </Panel>
    </>
  );
}
