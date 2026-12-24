import { Link, Outlet, useLocation, useMatches } from '@tanstack/react-router';
import { useState } from 'react';
import { crumbsFor } from '../../lib/nav';
import { NewProjectProvider } from '../projects/NewProjectProvider';
import { cx } from '../ui/cx';
import { AppSidebar } from './AppSidebar';
import { CommandPalette, usePaletteKey } from './CommandPalette';

/** The breadcrumb above every page: earlier crumbs link back, the last names the page. Nothing else lives here. */
function Breadcrumb() {
  const crumbs = crumbsFor(useLocation().pathname);
  return (
    <header className="flex h-[50px] shrink-0 items-center border-b border-border bg-topnav px-[22px]">
      <nav aria-label="Breadcrumb" className="text-muted">
        {crumbs.map((crumb, i) => (
          <span key={crumb.label}>
            {i > 0 && (
              <span aria-hidden="true" className="px-2">
                /
              </span>
            )}
            {crumb.to !== undefined ? (
              <Link to={crumb.to} className="hover:text-text hover:underline">
                {crumb.label}
              </Link>
            ) : (
              <b aria-current="page" className="font-semibold text-text">
                {crumb.label}
              </b>
            )}
          </span>
        ))}
      </nav>
    </header>
  );
}

/**
 * Every signed-in page: the one sidebar, the breadcrumb bar and the page column. A route with `staticData.fullBleed`
 * (the SQL Editor, Tables) fills the window instead and scrolls inside its own panes.
 */
export function AppLayout() {
  const fullBleed = useMatches().some((m) => m.staticData.fullBleed === true);
  const [searching, setSearching] = useState(false);
  // Another dialog may hold something half typed: the palette stays out of its way.
  usePaletteKey(() => setSearching((open) => !open && document.querySelector('[role=dialog]') === null));
  return (
    <NewProjectProvider>
      <div className="flex min-h-screen">
        <AppSidebar onSearch={() => setSearching(true)} />
        <div className={cx('flex min-w-0 flex-1 flex-col', fullBleed && 'h-screen')}>
          <Breadcrumb />
          <main className={fullBleed ? 'flex min-h-0 flex-1 flex-col' : 'flex w-full max-w-[1100px] flex-col gap-4 px-[22px] py-5'}>
            <Outlet />
          </main>
        </div>
      </div>
      {searching && <CommandPalette onClose={() => setSearching(false)} />}
    </NewProjectProvider>
  );
}
