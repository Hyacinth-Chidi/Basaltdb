import { Outlet } from '@tanstack/react-router';
import { NewProjectProvider } from '../projects/NewProjectProvider';
import { TopNav } from './TopNav';

/** Projects, Server health and Settings: the top nav over one page column. */
export function GlobalLayout() {
  return (
    <NewProjectProvider>
      <div className="flex min-h-screen flex-col">
        <TopNav />
        <main className="mx-auto flex w-full max-w-[1280px] flex-col gap-4 px-6 pt-[22px] pb-6">
          <Outlet />
        </main>
      </div>
    </NewProjectProvider>
  );
}
