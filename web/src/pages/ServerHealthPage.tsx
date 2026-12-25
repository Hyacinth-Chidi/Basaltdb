import type { ServerView } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ApiError, api } from '../api/client';
import { useServers } from '../api/queries';
import { AdoptDialog } from '../components/servers/AdoptDialog';
import { ConnectServerDialog } from '../components/servers/ConnectServerDialog';
import { ServerStatus } from '../components/servers/ServerStatus';
import { ServerStrip } from '../components/servers/ServerStrip';
import { Badge, Button, Dialog, PageHeader, Panel } from '../components/ui';
import { NO_VALUE, formatConnections, formatUptime } from '../lib/format';

const COLUMNS = ['Server', 'Version', 'Status', 'Uptime', 'Connections', 'Shared buffers'];

type Action = 'adopt' | 'edit' | 'disconnect';

function ServerRow({ server, onAction }: { server: ServerView; onAction: (action: Action, server: ServerView) => void }) {
  return (
    <tr className="border-b border-border-soft last:border-b-0">
      <td className="px-4 py-[11px] align-top whitespace-nowrap">
        <span className="font-semibold text-strong">{server.name}</span>
        {server.kind === 'connected' && (
          <span className="mt-1.5 flex gap-1.5">
            <Button variant="secondary" size="sm" disabled={server.status !== 'online'} onClick={() => onAction('adopt', server)}>
              Add databases
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onAction('edit', server)}>
              Edit connection
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onAction('disconnect', server)}>
              Disconnect
            </Button>
          </span>
        )}
      </td>
      <td className="px-4 py-[11px] align-top whitespace-nowrap">
        <span className="inline-flex items-center gap-2">
          Postgres {server.majorVersion}
          {server.isPrimary && <Badge tone="neutral">primary</Badge>}
          {server.kind === 'connected' && <Badge tone="neutral">existing container</Badge>}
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

function DisconnectDialog({ server, onClose }: { server: ServerView; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function disconnect(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api<void>(`/api/servers/${server.id}`, { method: 'DELETE' });
      void queryClient.invalidateQueries({ queryKey: ['servers'] });
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Couldn’t disconnect the server. Try again.');
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      title={`Disconnect ${server.name}?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" loading={busy} onClick={() => void disconnect()}>
            Disconnect
          </Button>
        </>
      }
    >
      <p>Basaltdb forgets its login. The server and everything on it stay as they are.</p>
      {error !== null && (
        <p role="alert" className="mt-3 text-md text-danger-soft">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** VPS usage and every Postgres server Basalt knows, with its probe result (spec §8.10). */
export function ServerHealthPage() {
  const servers = useServers();
  const [connecting, setConnecting] = useState(false);
  const [adopting, setAdopting] = useState<{ id: number; name: string } | null>(null);
  const [acting, setActing] = useState<{ action: 'edit' | 'disconnect'; server: ServerView } | null>(null);
  const onAction = (action: Action, server: ServerView): void => {
    if (action === 'adopt') setAdopting(server);
    else setActing({ action, server });
  };

  return (
    <>
      <PageHeader
        title="Server health"
        meta="This VPS and its Postgres servers."
        actions={
          <Button variant="secondary" onClick={() => setConnecting(true)}>
            Connect existing server
          </Button>
        }
      />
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
                servers.data.map((server) => <ServerRow key={server.id} server={server} onAction={onAction} />)
              ) : (
                <MessageRow>No Postgres servers are set up. Check BASALT_PG_VERSIONS in Dokploy (Environment).</MessageRow>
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
      {connecting && <ConnectServerDialog onClose={() => setConnecting(false)} onConnected={(id, name) => setAdopting({ id, name })} />}
      {acting?.action === 'edit' && <ConnectServerDialog server={acting.server} onClose={() => setActing(null)} />}
      {acting?.action === 'disconnect' && <DisconnectDialog server={acting.server} onClose={() => setActing(null)} />}
      {adopting && <AdoptDialog serverId={adopting.id} serverName={adopting.name} onClose={() => setAdopting(null)} />}
    </>
  );
}
