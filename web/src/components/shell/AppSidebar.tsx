import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  Activity,
  Boxes,
  ChevronDown,
  Layers,
  LayoutGrid,
  Plus,
  Search,
  Server,
  SlidersHorizontal,
  SquareTerminal,
  Table2,
} from 'lucide-react';
import { useId, useState } from 'react';
import { useProject, useProjects, useVpsStats } from '../../api/queries';
import { APP_NAME } from '../../brand';
import { formatPercent, usageRatio } from '../../lib/format';
import { SETTINGS_PAGES, sidebarState } from '../../lib/nav';
import { projectView } from '../../lib/project-view';
import { useOpenNewProject } from '../projects/NewProjectProvider';
import { BrandMark, Button, Select, StatusDot } from '../ui';
import { AccountMenu } from './AccountMenu';
import { PALETTE_KEYS } from './CommandPalette';

const ITEM =
  'flex items-center gap-2.5 rounded-[7px] px-2.5 py-[7px] text-text transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent';
const ACTIVE_ITEM = `${ITEM} aria-[current=page]:bg-accent/12 aria-[current=page]:font-[550] aria-[current=page]:text-ok hover:text-strong`;
const SUB_ITEM =
  'rounded-[6px] px-2.5 py-[5px] text-[12.5px] text-muted transition-colors duration-150 hover:text-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-[current=page]:bg-accent/12 aria-[current=page]:font-[550] aria-[current=page]:text-ok';

function NavLabel({ children }: { children: string }) {
  return <div className="px-2.5 py-1.5 text-2xs tracking-[0.06em] text-muted uppercase">{children}</div>;
}

/** Settings: a link to the section plus a chevron that opens its pages. Open on every /settings page. */
function SettingsItem({ forcedOpen }: { forcedOpen: boolean }) {
  const [toggled, setToggled] = useState(false);
  const submenuId = useId();
  // On a Settings page the submenu can't be closed; elsewhere the chevron toggles it.
  const open = forcedOpen || toggled;

  return (
    <>
      <div className="relative">
        <Link to="/settings" className={`${ITEM} pr-9 hover:text-strong`}>
          <SlidersHorizontal className="size-4" aria-hidden="true" />
          Settings
        </Link>
        <button
          type="button"
          aria-label="Settings pages"
          aria-expanded={open}
          aria-controls={open ? submenuId : undefined}
          onClick={() => setToggled((o) => !o)}
          className="absolute top-0 right-0 grid size-[34px] cursor-pointer place-items-center rounded-[7px] text-muted transition-colors duration-150 hover:text-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <ChevronDown aria-hidden="true" className={`size-[13px] transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>
      {open && (
        <div id={submenuId} className="mt-px mr-0 mb-1 ml-[18px] flex flex-col gap-px border-l border-border pl-[9px]">
          {SETTINGS_PAGES.map((page) => (
            <Link key={page.to} to={page.to} className={SUB_ITEM}>
              {page.label}
            </Link>
          ))}
        </div>
      )}
    </>
  );
}

/** The one side menu of every signed-in page (mockup 04 §0): brand, New project, switcher, project and server links, status footer. */
export function AppSidebar({ onSearch }: { onSearch: () => void }) {
  const { pathname } = useLocation();
  const { projectName, settingsOpen } = sidebarState(pathname);
  const navigate = useNavigate();
  const openNewProject = useOpenNewProject();
  const projects = useProjects().data;
  const project = useProject(projectName);
  const detail = project.data ?? null;
  const missing = projectName !== null && projectView(project) === 'not-found';
  const disk = useVpsStats().data;
  const diskPercent = disk ? usageRatio(disk.diskUsedBytes, disk.diskTotalBytes) : null;
  const known = projectName !== null && (projects?.some((p) => p.name === projectName) ?? false);

  return (
    <aside className="sticky top-0 flex h-screen w-[232px] shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar px-2.5 py-3.5">
      <div className="flex items-center gap-[9px] px-2 pb-3.5 text-lg font-[650] text-strong">
        <BrandMark />
        {APP_NAME}
      </div>

      <Button variant="primary" onClick={openNewProject} className="mb-2.5 w-full justify-center">
        <Plus aria-hidden="true" />
        New project
      </Button>

      <button
        type="button"
        onClick={onSearch}
        className="mb-2.5 flex w-full cursor-pointer items-center gap-2 rounded-control border border-input-border bg-input px-2.5 py-[6px] text-sm text-muted transition-colors duration-150 hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <Search className="size-3.5" aria-hidden="true" />
        Go to…
        <kbd className="ml-auto rounded-[5px] border border-border px-1.5 font-sans text-2xs text-faint">{PALETTE_KEYS}</kbd>
      </button>

      <div className="relative mb-3">
        <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2">
          <StatusDot tone={detail === null ? 'off' : detail.health === 'healthy' ? 'ok' : detail.health === 'warning' ? 'warn' : 'danger'} />
        </span>
        <Select
          aria-label="Switch project"
          value={known ? projectName : ''}
          onChange={(e) => {
            if (e.target.value !== '') void navigate({ to: '/projects/$name', params: { name: e.target.value } });
          }}
          className="bg-raise pl-7 font-[550]"
        >
          {!known && <option value="">{projectName === null || detail === null ? 'Choose a project' : projectName}</option>}
          {(projects ?? []).map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </Select>
      </div>

      {projectName !== null && !missing && (
        <>
          <NavLabel>Project</NavLabel>
          <nav aria-label="Project" className="flex flex-col gap-px">
            <Link to="/projects/$name" params={{ name: projectName }} activeOptions={{ exact: true }} className={ACTIVE_ITEM}>
              <LayoutGrid className="size-4" aria-hidden="true" />
              Overview
            </Link>
            <Link to="/projects/$name/sql" params={{ name: projectName }} className={ACTIVE_ITEM}>
              <SquareTerminal className="size-4" aria-hidden="true" />
              SQL Editor
            </Link>
            <Link to="/projects/$name/tables" params={{ name: projectName }} className={ACTIVE_ITEM}>
              <Table2 className="size-4" aria-hidden="true" />
              Tables
            </Link>
            <Link to="/projects/$name/backups" params={{ name: projectName }} className={ACTIVE_ITEM}>
              <Boxes className="size-4" aria-hidden="true" />
              Backups
            </Link>
            <Link to="/projects/$name/monitoring" params={{ name: projectName }} className={ACTIVE_ITEM}>
              <Activity className="size-4" aria-hidden="true" />
              Monitoring
            </Link>
            <Link to="/projects/$name/settings" params={{ name: projectName }} className={ACTIVE_ITEM}>
              <SlidersHorizontal className="size-4" aria-hidden="true" />
              Settings
            </Link>
          </nav>
          <div className="mt-2.5" />
        </>
      )}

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
        <SettingsItem forcedOpen={settingsOpen} />
      </nav>

      <div className="mt-auto flex flex-col gap-[9px] border-t border-border px-2.5 pt-3 pb-0.5 text-sm text-muted">
        <div className="flex items-center gap-2">
          <StatusDot tone="ok" />
          {detail !== null && `Postgres ${detail.majorVersion} · `}
          {diskPercent === null ? '—' : formatPercent(diskPercent * 100)}% disk used
        </div>
        <AccountMenu />
      </div>
    </aside>
  );
}
