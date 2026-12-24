import { useLocation, useNavigate } from '@tanstack/react-router';
import { Activity, Boxes, CornerDownLeft, Layers, LayoutGrid, Plus, Search, Server, SlidersHorizontal, SquareTerminal, Table2, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useProject, useProjects, useSqlSchema } from '../../api/queries';
import { SETTINGS_PAGES, sidebarState } from '../../lib/nav';
import { isPaletteKey, matchItems, type PaletteItem } from '../../lib/palette';
import { tableLabel } from '../../lib/sql-text';
import { useOpenNewProject } from '../projects/NewProjectProvider';
import { Dialog } from '../ui';
import { cx } from '../ui/cx';

interface Item extends PaletteItem { icon: LucideIcon; go(): void }

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
/** The shortcut as this computer writes it. */
export const PALETTE_KEYS = isMac ? '⌘K' : 'Ctrl K';

/** Calls `toggle` on Ctrl K, also from inside the SQL editor. */
export function usePaletteKey(toggle: () => void): void {
  const latest = useRef(toggle);
  latest.current = toggle;
  useEffect(() => {
    // Capturing, so the browser's own Ctrl K and the code editor don't get it first.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isPaletteKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) latest.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

/** Jump to a page of this project, one of its tables, another project, or Settings. */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const openNewProject = useOpenNewProject();
  const { projectName } = sidebarState(useLocation().pathname);
  const projects = useProjects().data;
  const project = useProject(projectName).data;
  // Reading the tables logs in to the project's database, so only with a password to do it with.
  const tables = useSqlSchema(projectName ?? '', project !== undefined && (project.source !== 'adopted' || project.passwordKnown)).data?.tables;
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();

  const { pages, all } = useMemo(() => {
    const page = (label: string, icon: LucideIcon, to: string): Item => ({
      id: `page:${to}`, group: projectName ?? '', label, icon, go: () => void navigate({ to, params: { name: projectName ?? '' } }),
    });
    const pages: Item[] = [
      ...(project ? [
        page('Overview', LayoutGrid, '/projects/$name'), page('SQL Editor', SquareTerminal, '/projects/$name/sql'), page('Tables', Table2, '/projects/$name/tables'),
        page('Backups', Boxes, '/projects/$name/backups'), page('Monitoring', Activity, '/projects/$name/monitoring'),
        page('Settings', SlidersHorizontal, '/projects/$name/settings'),
      ] : []),
      ...(projects ?? []).filter((p) => p.name !== projectName).map((p): Item => ({
        id: `project:${p.name}`, group: 'Projects', label: p.name, icon: Layers, ...(p.displayName !== p.name ? { hint: p.displayName } : {}),
        go: () => void navigate({ to: '/projects/$name', params: { name: p.name } }),
      })),
      { id: 'new', group: 'Server', label: 'New project', icon: Plus, go: openNewProject },
      { id: 'projects', group: 'Server', label: 'All projects', icon: Layers, go: () => void navigate({ to: '/projects' }) },
      { id: 'health', group: 'Server', label: 'Server health', icon: Server, go: () => void navigate({ to: '/server-health' }) },
      ...SETTINGS_PAGES.map((s): Item => ({ id: s.to, group: 'Settings', label: s.label, icon: SlidersHorizontal, go: () => void navigate({ to: s.to }) })),
    ];
    return {
      pages,
      all: [...pages, ...(tables ?? []).map((t): Item => ({
        id: `table:${t.schema}.${t.name}`, group: 'Tables', label: tableLabel(t), icon: Table2,
        go: () => void navigate({ to: '/projects/$name/tables', params: { name: projectName ?? '' }, search: { schema: t.schema, table: t.name } }),
      }))],
    };
  }, [navigate, openNewProject, project, projectName, projects, tables]);

  // Tables only once something is typed: two hundred of them would bury the pages.
  const shown = matchItems(query.trim() === '' ? pages : all, query);
  const at = Math.min(active, Math.max(0, shown.length - 1));

  function choose(item: Item | undefined): void {
    if (!item) return;
    onClose();
    item.go();
  }

  function move(to: number): void {
    setActive(to);
    list.current?.querySelectorAll('[role=option]')[to]?.scrollIntoView({ block: 'nearest' });
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (shown.length === 0) return;
    if (e.key === 'ArrowDown') move((at + 1) % shown.length);
    else if (e.key === 'ArrowUp') move((at - 1 + shown.length) % shown.length);
    else if (e.key === 'Enter' && !e.nativeEvent.isComposing) choose(shown[at]);
    else return;
    e.preventDefault();
  }

  return (
    <Dialog open onClose={onClose} title="Go to" widthClass="max-w-[540px]">
      <label className="flex items-center gap-2 rounded-control border border-input-border bg-input px-3 py-2 focus-within:border-accent">
        <Search className="size-4 shrink-0 text-faint" aria-hidden="true" />
        <input
          data-autofocus
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown[at] ? `${listId}-${at}` : undefined}
          aria-label="Search projects, tables and pages"
          placeholder={project ? 'Search projects, tables and pages…' : 'Search projects and pages…'}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            list.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={onKeyDown}
          className="w-full min-w-0 bg-transparent text-lg text-strong outline-none placeholder:text-faint"
        />
      </label>
      <ul ref={list} id={listId} role="listbox" aria-label="Results" className="-mx-2 mt-2 h-[320px] overflow-y-auto">
        {shown.map((item, i) => (
          <li
            key={item.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === at}
            onPointerMove={() => { if (i !== at) setActive(i); }}
            onClick={() => choose(item)}
            className={cx('flex cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 py-[7px]', i === at ? 'bg-accent/12 text-strong' : 'text-text')}
          >
            <item.icon className={cx('size-4 shrink-0', i === at ? 'text-ok' : 'text-faint')} aria-hidden="true" />
            <span className="truncate">{item.label}</span>
            {item.hint !== undefined && <span className="truncate text-sm text-muted">{item.hint}</span>}
            <span className="ml-auto flex shrink-0 items-center gap-2 text-sm text-faint">
              {item.group}
              <CornerDownLeft className={cx('size-3.5', i !== at && 'invisible')} aria-hidden="true" />
            </span>
          </li>
        ))}
        {shown.length === 0 && <li className="px-2.5 py-2 text-md text-muted">Nothing matches “{query.trim()}”.</li>}
      </ul>
    </Dialog>
  );
}
