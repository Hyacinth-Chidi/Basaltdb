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
import { ApiError } from './api/client';
import { sessionQuery } from './api/queries';
import { resolveGate } from './auth/gate';
import { APP_NAME } from './brand';
import { AuthCardHeader, AuthLayout } from './components/shell/AuthLayout';
import { Button, EmptyState, PageHeader, Toaster } from './components/ui';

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

// Placeholders: the real pages arrive in Tasks 12 and 13.
function AuthPlaceholder({ title }: { title: string }) {
  return (
    <AuthLayout>
      <AuthCardHeader title={title} description="This screen arrives in the next update." />
      <div className="pb-5" />
    </AuthLayout>
  );
}

function PagePlaceholder({ title }: { title: string }) {
  return (
    <main className="mx-auto w-full max-w-[1280px] px-6 py-[22px]">
      <PageHeader title={title} meta="This page arrives in the next update." />
    </main>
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
  component: () => <AuthPlaceholder title={`Set up ${APP_NAME}`} />,
});
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: () => <AuthPlaceholder title={`Sign in to ${APP_NAME}`} />,
});
const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects',
  component: () => <PagePlaceholder title="Projects" />,
});
const serverHealthRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/server-health',
  component: () => <PagePlaceholder title="Server health" />,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: () => <PagePlaceholder title="Settings" />,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  projectsRoute,
  serverHealthRoute,
  settingsRoute,
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreloadStaleTime: 0,
  defaultNotFoundComponent: NotFound,
  defaultErrorComponent: RouteError,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
