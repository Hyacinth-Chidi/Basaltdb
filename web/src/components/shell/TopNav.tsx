import { Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { APP_NAME } from '../../brand';
import { useOpenNewProject } from '../projects/NewProjectProvider';
import { BrandMark, Button } from '../ui';
import { AccountMenu } from './AccountMenu';

const LINKS = [
  { to: '/projects', label: 'Projects' },
  { to: '/server-health', label: 'Server health' },
  { to: '/settings', label: 'Settings' },
] as const;

/** The global pages' top bar (mockup 02 §2): brand, page links, New project and the account menu. */
export function TopNav() {
  const openNewProject = useOpenNewProject();
  return (
    <header className="h-[54px] shrink-0 border-b border-border bg-topnav">
      <div className="mx-auto flex h-full w-full max-w-[1280px] items-center gap-[26px] px-6">
        <div className="flex items-center gap-[9px] text-lg font-[650] text-strong">
          <BrandMark />
          {APP_NAME}
        </div>
        <nav aria-label="Main" className="flex h-full gap-1">
          {LINKS.map((link) => (
            <Link
              key={link.to}
              to={link.to}
              className="flex items-center border-b-2 border-transparent px-3 font-medium text-muted transition-colors duration-150 hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-[current=page]:border-accent aria-[current=page]:text-strong"
            >
              {link.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2.5">
          <Button variant="primary" onClick={openNewProject}>
            <Plus aria-hidden="true" />
            New project
          </Button>
          <AccountMenu />
        </div>
      </div>
    </header>
  );
}
