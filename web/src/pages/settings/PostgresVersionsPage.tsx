import { useServers } from '../../api/queries';
import { ServerStatus } from '../../components/servers/ServerStatus';
import { Badge, CodeBlock, PageHeader } from '../../components/ui';
import { plural } from '../../lib/format';
import { COMPOSE_PG_VERSIONS, enabledManagedServers, turnOnVersionLines } from '../../lib/servers';
import { Row, Section } from './parts';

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
            Versions are turned on in Dokploy, not here, and a version can be turned off only when it has no projects. For example, Postgres {lines.major}:
          </p>
          <ol className="mt-3 flex flex-col gap-3">
            <li className="flex gap-2.5">
              <StepNumber n={1} />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <p>
                  In Dokploy, open Basaltdb’s <strong className="font-semibold text-strong">Environment</strong> tab and change these two lines.
                </p>
                <CodeBlock code={lines.env} label="Environment lines" />
              </div>
            </li>
            <li className="flex gap-2.5">
              <StepNumber n={2} />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <p>
                  Save, then click <strong className="font-semibold text-strong">Deploy</strong>. The versions that are already on keep running.
                </p>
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

export function PostgresVersionsPage() {
  return (
    <>
      <PageHeader title="Postgres versions" meta="The Postgres servers this VPS runs." />
      <PostgresVersionsSection />
    </>
  );
}
