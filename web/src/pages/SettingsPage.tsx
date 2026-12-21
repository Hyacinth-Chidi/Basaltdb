import type { ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '../api/client';
import { useServers, useSessionInfo } from '../api/queries';
import { ServerStatus } from '../components/servers/ServerStatus';
import { Badge, Button, CodeBlock, PageHeader, Panel, toast } from '../components/ui';
import { plural } from '../lib/format';
import { COMPOSE_PG_VERSIONS, enabledManagedServers, turnOnVersionLines } from '../lib/servers';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel>
      <h2 className="border-b border-border px-4 py-2.5 text-lg font-semibold text-strong">{title}</h2>
      {children}
    </Panel>
  );
}

/** One line of a section: what it is on the left, its value or action on the right. */
function Row({ label, description, children }: { label: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-border-soft px-4 py-3 last:border-b-0">
      <div className="min-w-0">
        <div className="font-[550] text-strong">{label}</div>
        {description != null && <div className="mt-0.5 text-md text-muted">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Inline code in running text: mono, in the code-key green of the mockups' hints. */
function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[0.95em] text-code-key">{children}</code>;
}

function StepNumber({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="mt-px grid size-[18px] shrink-0 place-items-center rounded-full bg-accent/12 text-[10.5px] font-semibold text-ok"
    >
      {n}
    </span>
  );
}

function AccountSection() {
  const username = useSessionInfo().data?.username;
  const logoutOthers = useMutation({
    mutationFn: () => api<{ revoked: number }>('/api/auth/logout-others', { method: 'POST' }),
    onSuccess: ({ revoked }) => toast(`Logged out ${plural(revoked, 'other session')}`),
    onError: (error) => toast(`Couldn't log out other sessions. ${error.message}`),
  });

  return (
    <Section title="Account">
      <Row label="Username" description="The one admin account of this dashboard.">
        <span className="font-medium text-strong">{username}</span>
      </Row>
      <Row label="Sessions" description="Sign out every other browser and device. This one stays signed in.">
        <Button variant="secondary" loading={logoutOthers.isPending} onClick={() => logoutOthers.mutate()}>
          Log out other sessions
        </Button>
      </Row>
    </Section>
  );
}

function TurnOnVersionHelp({ enabled }: { enabled: number[] }) {
  const lines = turnOnVersionLines(enabled);
  return (
    <div className="m-4 rounded-control border border-border-soft bg-sidebar p-3.5">
      <h3 className="font-semibold text-strong">Turn on another version</h3>
      {lines === null ? (
        <p className="mt-1 text-md text-muted">
          Every version this install can run ({COMPOSE_PG_VERSIONS.join(', ')}) is already on.
        </p>
      ) : (
        <>
          <p className="mt-1 text-md text-muted">
            Versions are turned on in the config file, not from the browser. For example, Postgres {lines.major}:
          </p>
          <ol className="mt-3 flex flex-col gap-3">
            <li className="flex gap-2.5">
              <StepNumber n={1} />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <p>
                  Add it to <Code>BASALT_PG_VERSIONS</Code> and <Code>COMPOSE_PROFILES</Code> in <Code>deploy/.env</Code>.
                </p>
                <CodeBlock code={lines.env} label="deploy/.env lines" />
              </div>
            </li>
            <li className="flex gap-2.5">
              <StepNumber n={2} />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <p>
                  Run <Code>docker compose up -d</Code> in <Code>deploy/</Code>.
                </p>
                <CodeBlock code="docker compose up -d" label="Command" />
              </div>
            </li>
          </ol>
        </>
      )}
    </div>
  );
}

function PostgresVersionsSection() {
  const servers = useServers();
  const managed = servers.data ? enabledManagedServers(servers.data) : [];

  return (
    <Section title="Postgres versions">
      {servers.data ? (
        managed.map((server) => (
          <Row
            key={server.id}
            label={
              <span className="inline-flex items-center gap-2">
                {server.name}
                {server.isPrimary && <Badge tone="neutral">primary</Badge>}
              </span>
            }
            description={`Postgres ${server.majorVersion} · port 5432 (internal)`}
          >
            <ServerStatus server={server} />
          </Row>
        ))
      ) : (
        <p className={servers.isError ? 'px-4 py-3 text-danger-soft' : 'px-4 py-3 text-muted'}>
          {servers.isError ? `Couldn't load the servers. ${servers.error.message}` : 'Checking servers…'}
        </p>
      )}
      {servers.data && <TurnOnVersionHelp enabled={managed.map((s) => s.majorVersion)} />}
    </Section>
  );
}

/** Global settings (spec §8.11). M1 has the account's sessions and the Postgres versions view. */
export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" meta="Your account and the Postgres versions this VPS runs." />
      <div className="flex max-w-[820px] flex-col gap-4">
        <AccountSection />
        <PostgresVersionsSection />
      </div>
    </>
  );
}
