import type { ProjectSummary } from '@basalt/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import { lastBackupCell } from '../../lib/backups';
import { formatBytes } from '../../lib/format';
import { formatProjectConnections, isNew } from '../../lib/health';
import { Badge, Panel } from '../ui';
import { HealthPill } from './HealthPill';

const HEAD = 'px-3.5 py-2.5 text-left text-2xs font-semibold tracking-[0.06em] text-faint uppercase';
const CELL = 'px-3.5 py-3';
const BACKUP_TONES = { ok: 'text-ok', bad: 'text-danger-soft', muted: 'text-muted' } as const;

function formatCreated(iso: string, now: Date): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** The Projects table (mockup 02 §2). Each row opens the project. */
export function ProjectsTable({ projects }: { projects: ProjectSummary[] }) {
  const navigate = useNavigate();
  const now = new Date();
  return (
    <Panel className="overflow-hidden">
      <table className="w-full border-collapse text-md">
        <thead>
          <tr className="border-b border-border">
            <th className={HEAD}>Name</th>
            <th className={HEAD}>Server</th>
            <th className={HEAD}>Size</th>
            <th className={HEAD}>Connections</th>
            <th className={HEAD}>Last backup</th>
            <th className={HEAD}>Created</th>
            <th className="w-8" aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <tr
              key={p.name}
              onClick={() => void navigate({ to: '/projects/$name', params: { name: p.name } })}
              className="cursor-pointer border-b border-border-soft last:border-b-0 hover:bg-white/[0.03]"
            >
              <td className={CELL}>
                <span className="inline-flex items-center gap-2.5">
                  <HealthPill health={p.health} />
                  <Link
                    to="/projects/$name"
                    params={{ name: p.name }}
                    onClick={(e) => e.stopPropagation()}
                    className="font-semibold text-strong hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {p.name}
                  </Link>
                  {p.source === 'adopted' ? <Badge tone="neutral">existing container</Badge> : isNew(p.createdAt, now) && <Badge tone="ok">new</Badge>}
                </span>
              </td>
              <td className={`${CELL} text-muted`}>{p.source === 'adopted' ? `${p.serverName} (${p.majorVersion})` : `Postgres ${p.majorVersion}`}</td>
              <td className={`${CELL} text-muted`}>{formatBytes(p.sizeBytes)}</td>
              <td className={`${CELL} text-muted`}>{formatProjectConnections(p.connections, p.connectionLimit)}</td>
              {(() => {
                const cell = lastBackupCell(p, now);
                return <td className={`${CELL} ${BACKUP_TONES[cell.tone]}`}>{cell.text}</td>;
              })()}
              <td className={`${CELL} text-muted`}>{formatCreated(p.createdAt, now)}</td>
              <td className="pr-3 text-faint">
                <ChevronRight className="size-4" aria-hidden="true" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}
