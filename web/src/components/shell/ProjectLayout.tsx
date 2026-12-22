import { Link, Outlet, useParams } from '@tanstack/react-router';
import { Plus, SearchX } from 'lucide-react';
import { useProject } from '../../api/queries';
import { projectView } from '../../lib/project-view';
import { NewProjectProvider, useOpenNewProject } from '../projects/NewProjectProvider';
import { Button, EmptyState } from '../ui';
import { AccountMenu } from './AccountMenu';
import { ProjectSidebar } from './ProjectSidebar';

function TopBar({ name }: { name: string }) {
  const openNewProject = useOpenNewProject();
  return (
    <header className="flex h-[50px] shrink-0 items-center justify-between border-b border-border bg-topnav px-[22px]">
      <div className="text-muted">
        <Link to="/projects" className="hover:text-text hover:underline">
          Projects
        </Link>
        <span className="px-2">/</span>
        <b className="font-semibold text-text">{name}</b>
      </div>
      <div className="flex items-center gap-2.5">
        <Button variant="primary" onClick={openNewProject}>
          <Plus aria-hidden="true" />
          New project
        </Button>
        <AccountMenu />
      </div>
    </header>
  );
}

function ProjectNotFound() {
  return (
    <EmptyState
      icon={SearchX}
      title="Project not found"
      body="There's no project with this name."
      action={
        <Link to="/projects" className="text-md font-medium text-ok hover:underline">
          Go to Projects
        </Link>
      }
    />
  );
}

/** Everything under /projects/$name: the sidebar plus the page. An unknown name shows "Project not found" inside this frame. */
export function ProjectLayout() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name);
  const view = projectView(project);
  const notFound = view === 'not-found';

  return (
    <NewProjectProvider>
      <div className="flex min-h-screen">
        <ProjectSidebar name={name} project={project.data ?? null} missing={notFound} />
        <div className="flex min-w-0 flex-1 flex-col">
          <TopBar name={name} />
          <main className="flex w-full max-w-[1100px] flex-col gap-4 px-[22px] py-5">
            {notFound ? (
              <ProjectNotFound />
            ) : view === 'error' ? (
              <p role="alert" className="text-md text-danger-soft">
                Couldn’t load the project.
              </p>
            ) : view === 'loading' ? (
              <p className="text-md text-muted">Loading project…</p>
            ) : (
              <Outlet key={name} />
            )}
          </main>
        </div>
      </div>
    </NewProjectProvider>
  );
}
