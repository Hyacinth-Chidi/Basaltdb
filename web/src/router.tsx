import { QueryClient } from '@tanstack/react-query';
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  redirect,
  useRouter,
  type ErrorComponentProps,
} from '@tanstack/react-router';
import { Compass, PlugZap } from 'lucide-react';
import { ApiError, onUnauthenticated } from './api/client';
import { sessionQuery } from './api/queries';
import { resolveGate } from './auth/gate';
import { APP_NAME } from './brand';
import { GlobalLayout } from './components/shell/GlobalLayout';
import { ProjectLayout } from './components/shell/ProjectLayout';
import { Button, EmptyState, Toaster, toast } from './components/ui';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/project/OverviewPage';
import { ProjectSettingsPage } from './pages/project/ProjectSettingsPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ServerHealthPage } from './pages/ServerHealthPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A 4xx won't change on retry; network errors and 5xx get two more tries.
      retry: (failureCount, error) => !(error instanceof ApiError && error.status < 500) && failureCount < 2,
    },
  },
});

interface RouterContext {
  queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  beforeLoad: async ({ context, location }) => {
    // Cached across navigations, but refetched once ['session'] is invalidated (after setup, login or
    // logout), so the gate never acts on a stale answer. `query` + `staleTime: Infinity` replaces
    // `ensureQueryData`, which is deprecated in TanStack Query 5.108 and ignores invalidation.
    const session = await context.queryClient.query({ ...sessionQuery, staleTime: Infinity });
    const target = resolveGate(session, location.pathname);
    if (target !== null) throw redirect({ to: target });
  },
  component: RootLayout,
});

function RootLayout() {
  return (
    <>
      <Outlet />
      <Toaster />
    </>
  );
}

function NotFound() {
  return (
    <main className="mx-auto w-full max-w-[1280px] px-6 py-[22px]">
      <EmptyState
        icon={Compass}
        title="Page not found"
        body="There's nothing at this address."
        action={
          <Link to="/projects" className="text-md font-medium text-ok hover:underline">
            Go to Projects
          </Link>
        }
      />
    </main>
  );
}

function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter();
  const reason = error instanceof Error ? error.message : 'Something went wrong';
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-[560px] items-center px-6">
      <div className="w-full">
        <EmptyState
          icon={PlugZap}
          title={`Can't load ${APP_NAME}`}
          body={`${reason}. Check that the server is running, then try again.`}
          action={
            <Button variant="secondary" onClick={() => void router.invalidate()}>
              Try again
            </Button>
          }
        />
      </div>
    </main>
  );
}

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => null });
const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: SetupPage,
});
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
});
// The signed-in global pages share the top nav (a pathless layout route).
const globalLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'global',
  component: GlobalLayout,
});
const projectsRoute = createRoute({
  getParentRoute: () => globalLayoutRoute,
  path: '/projects',
  component: ProjectsPage,
});
const serverHealthRoute = createRoute({
  getParentRoute: () => globalLayoutRoute,
  path: '/server-health',
  component: ServerHealthPage,
});
const settingsRoute = createRoute({
  getParentRoute: () => globalLayoutRoute,
  path: '/settings',
  component: SettingsPage,
});
// A project's own pages: the sidebar layout, not the global top nav.
const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$name',
  component: ProjectLayout,
});
const projectOverviewRoute = createRoute({ getParentRoute: () => projectRoute, path: '/', component: OverviewPage });
const projectSettingsRoute = createRoute({ getParentRoute: () => projectRoute, path: 'settings', component: ProjectSettingsPage });

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  globalLayoutRoute.addChildren([projectsRoute, serverHealthRoute, settingsRoute]),
  projectRoute.addChildren([projectOverviewRoute, projectSettingsRoute]),
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreloadStaleTime: 0,
  defaultNotFoundComponent: NotFound,
  defaultErrorComponent: RouteError,
});

// A session that ended mid-use: drop the cached session so the gate redirects to /login.
// `onUnauthenticated` keeps a single handler, so re-running this module (HMR) can't stack them.
// It runs once per ended session: the client re-arms it only when a signed-in session is fetched again.
onUnauthenticated(() => {
  queryClient.removeQueries({ queryKey: ['session'] });
  void router.invalidate();
  toast('Your session ended. Sign in again.');
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
