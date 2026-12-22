import { Link, Outlet, useParams } from '@tanstack/react-router';
import { SearchX } from 'lucide-react';
import { useProject } from '../../api/queries';
import { projectView } from '../../lib/project-view';
import { EmptyState } from '../ui';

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

/** Everything under /projects/$name: loads the project and shows "not found", the error or the loading line in place of the page. */
export function ProjectLayout() {
  const { name } = useParams({ strict: false }) as { name: string };
  const view = projectView(useProject(name));

  if (view === 'not-found') return <ProjectNotFound />;
  if (view === 'error') {
    return (
      <p role="alert" className="text-md text-danger-soft">
        Couldn’t load the project.
      </p>
    );
  }
  if (view === 'loading') return <p className="text-md text-muted">Loading project…</p>;
  return <Outlet key={name} />;
}
