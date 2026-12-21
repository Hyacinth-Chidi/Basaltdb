import { useParams } from '@tanstack/react-router';
import { SquareTerminal } from 'lucide-react';
import { useProject, useProjectOverview } from '../../api/queries';
import { ConnectionPanel } from '../../components/projects/ConnectionPanel';
import { HealthPill } from '../../components/projects/HealthPill';
import { Button, PageHeader, Panel, StatCard } from '../../components/ui';
import { NO_VALUE, formatBytes, formatDate, plural, usageRatio } from '../../lib/format';
import { formatProjectConnections } from '../../lib/health';

/** A project's home (mockup 01 option A): header, connection, four numbers, largest tables, backups. */
export function OverviewPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const overview = useProjectOverview(name).data;
  if (!project) return null;

  const connections = overview?.connections ?? project.connections;
  const limit = overview?.connectionLimit ?? project.connectionLimit;
  const size = overview ? overview.sizeBytes : project.sizeBytes;
  const slowest = overview?.slowestQuery ?? null;
  const tables = overview?.largestTables.slice(0, 5) ?? [];

  const meta = [
    `Created ${formatDate(project.createdAt)}`,
    overview?.tableCount != null ? plural(overview.tableCount, 'table') : null,
  ].filter((part): part is string => part !== null);

  return (
    <>
      <PageHeader
        title={project.displayName}
        meta={
          <span className="inline-flex flex-wrap items-center gap-2.5">
            <HealthPill health={overview?.health ?? project.health} labelled />
            <span>
              {meta.join(' · ')} · user <span className="font-mono text-code-text">{project.roleName}</span>
            </span>
          </span>
        }
        actions={
          <Button variant="secondary" disabled title="Arrives in a later update">
            <SquareTerminal aria-hidden="true" />
            Open SQL Editor
          </Button>
        }
      />

      <Panel className="px-4 py-3.5">
        <h2 className="mb-3 text-lg font-semibold text-strong">Connect your app</h2>
        <ConnectionPanel info={project.connection} projectName={project.name} />
      </Panel>

      <div className="grid grid-cols-4 gap-3">
        <StatCard label="Storage" value={formatBytes(size)} />
        <StatCard
          label="Connections"
          value={formatProjectConnections(connections, limit)}
          progress={connections === null ? null : usageRatio(connections, limit)}
          tone={connections !== null && connections / limit > 0.8 ? 'warn' : 'default'}
        />
        <StatCard label="Last backup" value="Not set up yet" />
        {slowest ? (
          <StatCard
            label="Slowest query"
            value={Math.round(slowest.maxMs)}
            unit="ms"
            sub={slowest.since ? `slowest run since ${formatDate(slowest.since)}` : undefined}
          />
        ) : (
          <StatCard label="Slowest query" value={NO_VALUE} />
        )}
      </div>

      <div className="grid grid-cols-[1.5fr_1fr] gap-3">
        <Panel>
          <h2 className="border-b border-border px-3.5 py-2.5 font-semibold text-strong">Largest tables</h2>
          {tables.length === 0 ? (
            <p className="px-3.5 py-4 text-md text-muted">No tables yet.</p>
          ) : (
            <table className="w-full border-collapse text-md">
              <tbody>
                {tables.map((t) => (
                  <tr key={`${t.schema}.${t.name}`} className="border-b border-border-soft last:border-b-0">
                    <td className="px-3.5 py-2.5 font-mono font-semibold text-strong">
                      {t.schema === 'public' ? t.name : `${t.schema}.${t.name}`}
                    </td>
                    <td className="px-3.5 py-2.5 text-right text-muted tabular-nums">
                      {t.rowEstimate === null ? NO_VALUE : `~${t.rowEstimate.toLocaleString('en-US')} rows`}
                    </td>
                    <td className="px-3.5 py-2.5 text-right text-muted tabular-nums">{formatBytes(t.totalBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel>
          <h2 className="border-b border-border px-3.5 py-2.5 font-semibold text-strong">Backups</h2>
          <p className="px-3.5 py-4 text-md text-muted">Backups aren’t set up yet.</p>
        </Panel>
      </div>
    </>
  );
}
