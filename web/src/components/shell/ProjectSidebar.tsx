import type { ProjectDetail } from '@basalt/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { Boxes, LayoutGrid, Layers, Server, SlidersHorizontal, SquareTerminal, Table2, Activity, type LucideIcon } from 'lucide-react';
import { useProjects, useSessionInfo, useVpsStats } from '../../api/queries';
import { APP_NAME } from '../../brand';
import { formatPercent, initials, usageRatio } from '../../lib/format';
import { BrandMark, Select, StatusDot } from '../ui';

const ITEM =
  'flex items-center gap-2.5 rounded-[7px] px-2.5 py-[7px] text-text transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent';
const LATER: ReadonlyArray<{ label: string; icon: LucideIcon }> = [
  { label: 'SQL Editor', icon: SquareTerminal },
  { label: 'Tables', icon: Table2 },
  { label: 'Backups', icon: Boxes },
  { label: 'Monitoring', icon: Activity },
];

function NavLabel({ children }: { children: string }) {
  return <div className="px-2.5 py-1.5 text-2xs tracking-[0.06em] text-muted uppercase">{children}</div>;
}

/** An item for a page that doesn't exist yet. Not a link, so it can't be focused or followed. */
function LaterItem({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span aria-disabled="true" title="Arrives in a later update" className={`${ITEM} cursor-not-allowed opacity-45`}>
      <Icon className="size-4" aria-hidden="true" />
      {label}
    </span>
  );
}

const ACTIVE_ITEM = `${ITEM} aria-[current=page]:bg-accent/12 aria-[current=page]:font-[550] aria-[current=page]:text-ok hover:text-strong`;

interface ProjectSidebarProps {
  /** The route's project name; `project` is its loaded detail (null while loading or unknown). */
  name: string;
  project: ProjectDetail | null;
  /** The name matched no project: the project links would lead nowhere, so only the server links show. */
  missing?: boolean;
}

/** The project pages' side menu (mockup 01 option A): switcher, project links, server links, status footer. */
export function ProjectSidebar({ name, project, missing = false }: ProjectSidebarProps) {
  const navigate = useNavigate();
  const projects = useProjects().data;
  const username = useSessionInfo().data?.username ?? null;
  const disk = useVpsStats().data;
  const diskPercent = disk ? usageRatio(disk.diskUsedBytes, disk.diskTotalBytes) : null;
  const known = projects?.some((p) => p.name === name) ?? false;

  return (
    <aside className="sticky top-0 flex h-screen w-[232px] shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar px-2.5 py-3.5">
      <div className="flex items-center gap-[9px] px-2 pb-3.5 text-lg font-[650] text-strong">
        <BrandMark />
        {APP_NAME}
      </div>

      <div className="relative mb-3">
        <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2">
          <StatusDot tone={project === null ? 'off' : project.health === 'healthy' ? 'ok' : project.health === 'warning' ? 'warn' : 'danger'} />
        </span>
        <Select
          aria-label="Switch project"
          value={known ? name : ''}
          onChange={(e) => {
            if (e.target.value !== '') void navigate({ to: '/projects/$name', params: { name: e.target.value } });
          }}
          className="bg-raise pl-7 font-[550]"
        >
          {!known && <option value="">{project === null ? 'Choose a project' : name}</option>}
          {(projects ?? []).map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </Select>
      </div>

      {!missing && (
        <>
          <NavLabel>Project</NavLabel>
          <nav aria-label="Project" className="flex flex-col gap-px">
            <Link to="/projects/$name" params={{ name }} activeOptions={{ exact: true }} className={ACTIVE_ITEM}>
              <LayoutGrid className="size-4" aria-hidden="true" />
              Overview
            </Link>
            {LATER.map((item) => (
              <LaterItem key={item.label} {...item} />
            ))}
            <Link to="/projects/$name/settings" params={{ name }} className={ACTIVE_ITEM}>
              <SlidersHorizontal className="size-4" aria-hidden="true" />
              Settings
            </Link>
          </nav>
        </>
      )}

      {!missing && <div className="mt-2.5" />}
      <NavLabel>Server</NavLabel>
      <nav aria-label="Server" className="flex flex-col gap-px">
        <Link to="/projects" activeOptions={{ exact: true }} className={ACTIVE_ITEM}>
          <Layers className="size-4" aria-hidden="true" />
          All projects
          {projects && (
            <span className="ml-auto rounded-[5px] border border-border px-1.5 text-2xs text-muted">{projects.length}</span>
          )}
        </Link>
        <Link to="/server-health" className={ACTIVE_ITEM}>
          <Server className="size-4" aria-hidden="true" />
          Server health
        </Link>
      </nav>

      <div className="mt-auto flex flex-col gap-[9px] border-t border-border px-2.5 pt-3 pb-0.5 text-sm text-muted">
        <div className="flex items-center gap-2">
          <StatusDot tone="ok" />
          Postgres {project?.majorVersion ?? '—'} · {diskPercent === null ? '—' : formatPercent(diskPercent * 100)}% disk used
        </div>
        <div className="flex items-center gap-2">
          <span className="grid size-[22px] place-items-center rounded-full bg-avatar text-[9.5px] font-bold text-white">{initials(username)}</span>
          {username ?? '—'} · 2FA on
        </div>
      </div>
    </aside>
  );
}
