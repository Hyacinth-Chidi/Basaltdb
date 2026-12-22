import { Layers, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { useProjects, useServers } from '../api/queries';
import { useOpenNewProject } from '../components/projects/NewProjectProvider';
import { ProjectsTable } from '../components/projects/ProjectsTable';
import { ServerStrip } from '../components/servers/ServerStrip';
import { Button, EmptyState, Input, PageHeader } from '../components/ui';
import { plural } from '../lib/format';
import { countServers } from '../lib/servers';

/** Home after login (mockup 02 §2): server strip, search and the projects table. New project is the sidebar's button; the empty state repeats it. */
export function ProjectsPage() {
  const servers = useServers();
  const projects = useProjects();
  const openNewProject = useOpenNewProject();
  const [search, setSearch] = useState('');
  const counts = servers.data ? countServers(servers.data) : null;

  const list = projects.data ?? [];
  const needle = search.trim().toLowerCase();
  const shown = needle === '' ? list : list.filter((p) => p.name.toLowerCase().includes(needle) || p.displayName.toLowerCase().includes(needle));

  const serversMeta = counts ? `${plural(counts.enabled, 'Postgres server')} · ${counts.online} online` : null;
  const meta = projects.data
    ? [plural(list.length, 'project'), serversMeta].filter(Boolean).join(' · ')
    : (serversMeta ?? (servers.isError ? "Couldn't check the Postgres servers" : 'Checking Postgres servers…'));

  const newButton = (
    <Button variant="primary" onClick={openNewProject}>
      <Plus aria-hidden="true" />
      New project
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Projects"
        meta={meta}
        actions={
          list.length > 0 && (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Search projects"
                placeholder="Search projects…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-[260px] pl-9"
              />
            </div>
          )
        }
      />
      <ServerStrip fourth="backups" />
      {projects.isPending ? (
        <p className="text-md text-muted">Loading projects…</p>
      ) : projects.isError ? (
        <p role="alert" className="text-md text-danger-soft">
          Couldn’t load the projects.
        </p>
      ) : list.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="Create your first project"
          body="A project is a fresh Postgres database with its own user and password."
          action={newButton}
        />
      ) : shown.length === 0 ? (
        <p className="text-md text-muted">No project matches “{search.trim()}”.</p>
      ) : (
        <ProjectsTable projects={shown} />
      )}
    </>
  );
}
