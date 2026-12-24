import type { ProjectMonitoring } from '@basalt/shared';
import { useParams } from '@tanstack/react-router';
import { useProject, useProjectMonitoring } from '../../api/queries';
import { AreaChart } from '../../components/monitoring/AreaChart';
import { ChartPanel } from '../../components/monitoring/ChartPanel';
import { RunningQueries } from '../../components/monitoring/RunningQueries';
import { SlowQueries } from '../../components/monitoring/SlowQueries';
import { messageOf } from '../../components/sql/message';
import { PageHeader, StatCard } from '../../components/ui';
import { formatWhen } from '../../lib/backups';
import { hourTicks, yTicks } from '../../lib/chart';
import { NO_VALUE, formatBytes, usageRatio } from '../../lib/format';
import { formatProjectConnections } from '../../lib/health';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One point covers five minutes. */
const SLOT = 5 * 60_000;

const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

function ConnectionsPanel({ data, now }: { data: ProjectMonitoring; now: Date }) {
  const points = data.connectionPoints.map((p) => ({ x: new Date(p.at).getTime(), y: p.highest, average: p.average }));
  const highest = Math.max(0, ...points.map((p) => p.y));
  const limit = data.connectionLimit > 0 ? data.connectionLimit : null;
  // The limit is drawn once it matters: far above the line it would press the line flat.
  const showLimit = limit !== null && highest >= limit / 2;
  const to = now.getTime();
  const reading = (i: number) => ({ when: formatWhen(new Date(points[i]!.x).toISOString(), now), value: `${points[i]!.y} at most`, note: `${points[i]!.average} on average` });
  return (
    <ChartPanel
      title="Connections"
      note={`Last 24 hours, the most at once in each 5 minutes${limit === null ? '' : `. Limit: ${limit}`}`}
      chart={
        <AreaChart
          label="Connections, last 24 hours"
          points={points}
          from={to - DAY}
          to={to}
          step={SLOT}
          yTicks={yTicks(showLimit ? Math.max(limit, highest) : highest)}
          xTicks={hourTicks(to - DAY, to, 4).map((at) => ({ at, label: clock(at) }))}
          formatY={(v) => v.toLocaleString('en-US')}
          reading={reading}
          {...(showLimit ? { limit: { value: limit, label: `Limit: ${limit}` } } : {})}
        />
      }
      table={{ columns: ['Time', 'Highest', 'Average'], rows: points.map((p, i) => [reading(i).when, String(p.y), String(p.average)]).reverse() }}
    />
  );
}

function StoragePanel({ data, now }: { data: ProjectMonitoring; now: Date }) {
  const points = data.sizePoints.map((p) => ({ x: Date.parse(`${p.day}T00:00:00Z`), y: p.bytes }));
  const today = Math.floor(now.getTime() / DAY) * DAY;
  const from = today - 30 * DAY;
  const reading = (i: number) => ({ when: day(points[i]!.x), value: formatBytes(points[i]!.y) });
  return (
    <ChartPanel
      title="Storage"
      note="Last 30 days, tables and indexes together"
      chart={
        <AreaChart
          label="Storage, last 30 days"
          points={points}
          from={from}
          to={today}
          step={DAY}
          yTicks={yTicks(Math.max(0, ...points.map((p) => p.y)), 1024)}
          xTicks={[0, 10, 20, 30].map((d) => ({ at: from + d * DAY, label: day(from + d * DAY) }))}
          formatY={formatBytes}
          reading={reading}
        />
      }
      table={{ columns: ['Day', 'Size'], rows: points.map((_, i) => [reading(i).when, reading(i).value]).reverse() }}
    />
  );
}

/** Monitoring: how a project's database has been doing, and what it is doing now. */
export function MonitoringPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const monitoring = useProjectMonitoring(name);
  const data = monitoring.data;
  if (!project) return null;
  const now = new Date();
  const connections = data?.connections ?? null;
  const limit = data?.connectionLimit ?? project.connectionLimit;
  const highest = data && data.connectionPoints.length > 0 ? Math.max(...data.connectionPoints.map((p) => p.highest)) : null;
  // The first day known, unless that is today: then there is nothing to compare with yet.
  const first = data?.sizePoints[0];
  const grown = data && first && data.sizePoints.length > 1 && data.sizeBytes !== null ? data.sizeBytes - first.bytes : null;

  return (
    <>
      <PageHeader title="Monitoring" meta={project.displayName} />
      {monitoring.error && data === undefined && (
        <p role="alert" className="text-md text-danger-soft">
          {messageOf(monitoring.error)}
        </p>
      )}
      {data && !data.reachable && (
        <p role="status" className="rounded-panel border border-warn/30 bg-warn/5 px-3.5 py-2.5 text-md text-text">
          {project.serverName} can’t be reached right now. The charts show what was recorded before.
        </p>
      )}
      <div className="grid grid-cols-4 gap-3">
        <StatCard
          label="Connections now"
          value={formatProjectConnections(connections, limit)}
          progress={connections === null ? null : usageRatio(connections, limit)}
          tone={connections !== null && limit > 0 && connections / limit > 0.8 ? 'warn' : 'default'}
        />
        <StatCard label="Most connections" value={highest ?? NO_VALUE} sub="in the last 24 hours" />
        <StatCard
          label="Storage"
          value={formatBytes(data?.sizeBytes ?? null)}
          sub={grown === null || !first ? undefined : `${grown < 0 ? '−' : '+'}${formatBytes(Math.abs(grown))} since ${day(Date.parse(`${first.day}T00:00:00Z`))}`}
        />
        <StatCard
          label="Cache hits"
          value={data?.cacheHitRatio == null ? NO_VALUE : (Math.floor(data.cacheHitRatio * 1000) / 10).toFixed(1)}
          unit={data?.cacheHitRatio == null ? undefined : '%'}
          sub="of reads came from memory"
        />
      </div>
      {data && (
        <div className="grid grid-cols-2 gap-3">
          <ConnectionsPanel data={data} now={now} />
          <StoragePanel data={data} now={now} />
        </div>
      )}
      <RunningQueries projectName={name} />
      {data && <SlowQueries queries={data.slowQueries} reachable={data.reachable} />}
    </>
  );
}
