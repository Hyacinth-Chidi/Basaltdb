import type { BackupView } from '@basalt/shared';
import { Link, useParams } from '@tanstack/react-router';
import { SquareTerminal } from 'lucide-react';
import { useState } from 'react';
import { useProject, useProjectOverview } from '../../api/queries';
import { ConnectionPanel } from '../../components/projects/ConnectionPanel';
import { EnterPasswordDialog } from '../../components/projects/EnterPasswordDialog';
import { HealthPill } from '../../components/projects/HealthPill';
import { LimitedNotice } from '../../components/projects/LimitedNotice';
import { LINK_BUTTON, PageHeader, Panel, StatCard } from '../../components/ui';
import { formatWhen, kindLabel } from '../../lib/backups';
import { NO_VALUE, formatBytes, formatDate, plural, usageRatio } from '../../lib/format';
import { formatProjectConnections } from '../../lib/health';

const STATUS_MARK = { succeeded: '✓', failed: '✕', running: '…' } as const;
const STATUS_TONE = { succeeded: 'text-ok', failed: 'text-danger-soft', running: 'text-muted' } as const;

/** Where a backup lives, for the stat card's line under the time. */
function storageNote(b: BackupView): string {
  if (b.status === 'failed') return '✕ Failed';
  if (b.status === 'running') return 'Running…';
  if (b.storage === 'cloud') return '✓ Stored off the VPS';
  if (b.storage === 'vps') return '✓ Saved on this VPS only';
  return '✓ Saved in earlier storage';
}

/** "03:00 today" as a value and unit; an older backup shows its date and time instead. */
function lastBackupValue(iso: string, now: Date): { value: string; unit: string } {
  const [day = '', time = ''] = formatWhen(iso, now).split(', ');
  return day === 'Today' || day === 'Yesterday' ? { value: time, unit: day.toLowerCase() } : { value: day, unit: time };
}

/** A project's home (mockup 01 option A): header, connection, four numbers, largest tables, backups. */
export function OverviewPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const overview = useProjectOverview(name).data;
  const [entering, setEntering] = useState(false);
  if (!project) return null;

  const connections = overview?.connections ?? project.connections;
  const limit = overview?.connectionLimit ?? project.connectionLimit;
  const size = overview ? overview.sizeBytes : project.sizeBytes;
  const slowest = overview?.slowestQuery ?? null;
  const tables = overview?.largestTables.slice(0, 5) ?? [];
  const backups = overview?.backups ?? [];
  const latest = backups[0];
  const now = new Date();

  const meta = [
    `${project.source === 'adopted' ? `On ${project.serverName}, added` : 'Created'} ${formatDate(project.createdAt)}`,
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
          <Link to="/projects/$name/sql" params={{ name: project.name }} className={LINK_BUTTON}>
            <SquareTerminal aria-hidden="true" />
            Open SQL Editor
          </Link>
        }
      />

      <LimitedNotice project={project} />

      <Panel className="px-4 py-3.5">
        <h2 className="mb-3 text-lg font-semibold text-strong">Connect your app</h2>
        <ConnectionPanel
          info={project.connection}
          projectName={project.name}
          {...(project.source === 'adopted' ? { adopted: { passwordKnown: project.passwordKnown, onEnterPassword: () => setEntering(true) } } : {})}
        />
      </Panel>
      {entering && <EnterPasswordDialog project={project} onClose={() => setEntering(false)} />}

      <div className="grid grid-cols-4 gap-3">
        <StatCard label="Storage" value={formatBytes(size)} />
        <StatCard
          label="Connections"
          value={formatProjectConnections(connections, limit)}
          progress={connections === null ? null : usageRatio(connections, limit)}
          tone={connections !== null && limit > 0 && connections / limit > 0.8 ? 'warn' : 'default'}
        />
        {latest ? (
          <StatCard
            label="Last backup"
            {...lastBackupValue(latest.startedAt, now)}
            sub={<span className={STATUS_TONE[latest.status]}>{storageNote(latest)}</span>}
          />
        ) : (
          <StatCard label="Last backup" value={overview === undefined ? NO_VALUE : project.backupsEnabled ? 'None yet' : 'Off'} />
        )}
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
            <p className="px-3.5 py-4 text-md text-muted">{overview === undefined ? 'Loading…' : 'No tables yet.'}</p>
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
          <div className="flex items-baseline justify-between border-b border-border px-3.5 py-2.5">
            <h2 className="font-semibold text-strong">Backups</h2>
            <Link to="/projects/$name/backups" params={{ name }} className="text-sm font-medium text-ok hover:underline">
              Restore…
            </Link>
          </div>
          {backups.length === 0 ? (
            <p className="px-3.5 py-4 text-md text-muted">{overview === undefined ? 'Loading…' : 'No backups yet.'}</p>
          ) : (
            <ul>
              {backups.slice(0, 3).map((b) => (
                <li key={b.id} className="flex items-center gap-2.5 border-b border-border-soft px-3.5 py-2.5 text-md last:border-b-0">
                  <span className={STATUS_TONE[b.status]} aria-label={b.status}>
                    {STATUS_MARK[b.status]}
                  </span>
                  <span className="text-strong">{formatWhen(b.startedAt, now)}</span>
                  {b.kind !== 'scheduled' && <span className="text-sm text-muted">{kindLabel(b.kind)}</span>}
                  <span className="ml-auto text-muted tabular-nums">{b.status === 'failed' ? 'Failed' : formatBytes(b.sizeBytes)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
