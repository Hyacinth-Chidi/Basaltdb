import { QueryClient } from '@tanstack/react-query';
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
  useRouter,
  type ErrorComponentProps,
} from '@tanstack/react-router';
import { Compass, PlugZap } from 'lucide-react';
import { ApiError, onUnauthenticated } from './api/client';
import { sessionQuery } from './api/queries';
import { resolveGate } from './auth/gate';
import { APP_NAME } from './brand';
import { AppLayout } from './components/shell/AppLayout';
import { ProjectLayout } from './components/shell/ProjectLayout';
import { Button, EmptyState, Toaster, toast } from './components/ui';
import { readTablesSearch } from './lib/browse';
import { LoginPage } from './pages/LoginPage';
import { BackupsPage as ProjectBackupsPage } from './pages/project/BackupsPage';
import { OverviewPage } from './pages/project/OverviewPage';
import { MonitoringPage } from './pages/project/MonitoringPage';
import { ProjectSettingsPage } from './pages/project/ProjectSettingsPage';
import { TablesPage } from './pages/project/TablesPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ServerHealthPage } from './pages/ServerHealthPage';
import { SetupPage } from './pages/SetupPage';
import { AccountPage } from './pages/settings/AccountPage';
import { ActivityPage } from './pages/settings/ActivityPage';
import { BackupsPage as SettingsBackupsPage } from './pages/settings/BackupsPage';
import { DefaultsPage } from './pages/settings/DefaultsPage';
import { PostgresVersionsPage } from './pages/settings/PostgresVersionsPage';
import { PublicAddressPage } from './pages/settings/PublicAddressPage';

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
// Every signed-in page shares one layout: the sidebar, the breadcrumb bar and the page column (a pathless layout route).
const appLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  component: AppLayout,
});
const projectsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/projects',
  component: ProjectsPage,
});
const serverHealthRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/server-health',
  component: ServerHealthPage,
});
const settingsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/settings',
  component: Outlet,
});
const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/settings/account', replace: true });
  },
});
const settingsAccountRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'account', component: AccountPage });
const settingsPublicAddressRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'public-address', component: PublicAddressPage });
const settingsDefaultsRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'defaults', component: DefaultsPage });
const settingsPostgresRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'postgres', component: PostgresVersionsPage });
const settingsBackupsRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'backups', component: SettingsBackupsPage });
const settingsActivityRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'activity', component: ActivityPage });
// A project's own pages; the project is loaded here, the frame comes from the layout above.
const projectRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/projects/$name',
  component: ProjectLayout,
});
const projectOverviewRoute = createRoute({ getParentRoute: () => projectRoute, path: '/', component: OverviewPage });
// Its own chunk: the code editor is heavy and only this page needs it.
const projectSqlRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'sql',
  staticData: { fullBleed: true },
  component: lazyRouteComponent(() => import('./pages/project/SqlEditorPage'), 'SqlEditorPage'),
});
const projectTablesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'tables',
  staticData: { fullBleed: true },
  validateSearch: readTablesSearch,
  component: TablesPage,
});
const projectMonitoringRoute = createRoute({ getParentRoute: () => projectRoute, path: 'monitoring', component: MonitoringPage });
const projectBackupsRoute = createRoute({ getParentRoute: () => projectRoute, path: 'backups', component: ProjectBackupsPage });
const projectSettingsRoute = createRoute({ getParentRoute: () => projectRoute, path: 'settings', component: ProjectSettingsPage });

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  appLayoutRoute.addChildren([
    projectsRoute,
    serverHealthRoute,
    settingsRoute.addChildren([
      settingsIndexRoute,
      settingsAccountRoute,
      settingsPublicAddressRoute,
      settingsDefaultsRoute,
      settingsPostgresRoute,
      settingsBackupsRoute,
      settingsActivityRoute,
    ]),
    projectRoute.addChildren([
      projectOverviewRoute, projectSqlRoute, projectTablesRoute, projectBackupsRoute, projectMonitoringRoute, projectSettingsRoute,
    ]),
  ]),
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
  interface StaticDataRouteOption {
    /** The page fills the window instead of sitting in the page column. */
    fullBleed?: boolean;
  }
  interface Register {
    router: typeof router;
  }
}
