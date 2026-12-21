import { useServers } from '../api/queries';
import { ServerStatus } from '../components/servers/ServerStatus';
import { Badge, CodeBlock, PageHeader } from '../components/ui';
import { plural } from '../lib/format';
import { COMPOSE_PG_VERSIONS, enabledManagedServers, turnOnVersionLines } from '../lib/servers';
import { AccountSection } from './settings/AccountSection';
import { AuditLogSection } from './settings/AuditLogSection';
import { DefaultsSection } from './settings/DefaultsSection';
import { Code, Row, Section } from './settings/parts';
import { PublicHostSection } from './settings/PublicHostSection';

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
            Versions are turned on in the config file, not from the browser, and a version can be turned off only when it has no projects. For example, Postgres {lines.major}:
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
    <Section title="Postgres versions" id="postgres-versions">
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
            description={`Postgres ${server.majorVersion} · port ${server.publishedPort ?? '—'} · ${plural(server.projectCount, 'project')}`}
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

/** Global settings (spec §8.11). Account, public host, defaults, Postgres versions and the audit log. */
export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" meta="Your account and the Postgres versions this VPS runs." />
      <div className="flex max-w-[820px] flex-col gap-4">
        <AccountSection />
        <PublicHostSection />
        <DefaultsSection />
        <PostgresVersionsSection />
        <AuditLogSection />
      </div>
    </>
  );
}
