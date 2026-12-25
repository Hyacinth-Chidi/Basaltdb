import type { ConnectionInfo, PasswordResponse, ProjectDetail } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { ApiError, api } from '../../api/client';
import { buildConnection, passwordFor, type ConnectionSnippets, type ProjectSecret } from '../../lib/connection';
import { Button, CopyButton, Segmented, Tabs, toast } from '../ui';

type Mode = 'vps' | 'elsewhere';
type Via = 'show' | 'copy';

const SNIPPET_TABS: ReadonlyArray<{ value: keyof ConnectionSnippets; label: string }> = [
  { value: 'env', label: '.env' },
  { value: 'prisma', label: 'Prisma' },
  { value: 'drizzle', label: 'Drizzle' },
  { value: 'node', label: 'Node (pg)' },
  { value: 'psql', label: 'psql' },
];

interface ConnectionPanelProps {
  info: ConnectionInfo;
  /** Known password (just created). Without it, Show and Copy reveal it through an audited call. */
  password?: string;
  projectName: string;
  /** An adopted project: it is reached where it always was, and its password may not be known yet. */
  adopted?: { passwordKnown: boolean; onEnterPassword?: () => void };
}

/** Connection URL and snippets (mockup 02 §1 step 2). The password only ever lives in this component's state. */
export function ConnectionPanel({ info: infoProp, password, projectName, adopted }: ConnectionPanelProps) {
  const queryClient = useQueryClient();
  // The prop is the truth. A just-turned-on connection shows at once, but only until the prop itself changes
  // (the project query refetching on a page; a fresh `info` object clears it).
  const [override, setOverride] = useState<{ base: ConnectionInfo; value: ConnectionInfo } | null>(null);
  const info = override !== null && override.base === infoProp ? override.value : infoProp;
  const [mode, setMode] = useState<Mode>('vps');
  const [tab, setTab] = useState<keyof ConnectionSnippets>('env');
  // Every secret is tagged with its project, so a panel that is reused for another project can't use this one's.
  const [secret, setSecret] = useState<ProjectSecret | null>(password === undefined ? null : { project: projectName, password });
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [enabling, setEnabling] = useState(false);
  const revealed = passwordFor(secret, projectName);
  const shown = shownFor === projectName;
  // Two quick clicks must not reveal (and audit) twice.
  const pending = useRef<{ project: string; promise: Promise<string> } | null>(null);

  function reveal(via: Via): Promise<string> {
    if (revealed !== null) return Promise.resolve(revealed);
    if (pending.current?.project === projectName) return pending.current.promise;
    const project = projectName;
    const promise = api<PasswordResponse>(`/api/projects/${encodeURIComponent(project)}/reveal-password`, {
      method: 'POST',
      body: { via },
    })
      .then((r) => {
        setSecret({ project, password: r.password });
        return r.password;
      })
      .finally(() => {
        if (pending.current?.promise === promise) pending.current = null;
      });
    pending.current = { project, promise };
    return promise;
  }

  async function toggleShow(): Promise<void> {
    if (shown) return setShownFor(null);
    try {
      await reveal('show');
      setShownFor(projectName);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't show the password.");
    }
  }

  async function copyText(pick: (c: NonNullable<ReturnType<typeof buildConnection>>) => string): Promise<string> {
    const pw = await reveal('copy');
    const built = buildConnection(info, mode, pw);
    if (built === null) throw new Error('No connection for this mode');
    return pick(built);
  }

  async function turnOnInternet(): Promise<void> {
    setEnabling(true);
    try {
      const updated = await api<ProjectDetail>(`/api/projects/${encodeURIComponent(projectName)}`, {
        method: 'PATCH',
        body: { internetAccess: true },
      });
      setOverride({ base: infoProp, value: updated.connection });
      queryClient.setQueryData(['project', projectName], updated);
      void queryClient.invalidateQueries({ queryKey: ['project', projectName] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't turn on internet access.");
    } finally {
      setEnabling(false);
    }
  }

  const display = buildConnection(info, mode, shown ? revealed : null);
  const unknown = adopted !== undefined && !adopted.passwordKnown && revealed === null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-[550] text-text">Connection URL</span>
        {!adopted && (
          <Segmented
            aria-label="Where the app runs"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'vps', label: 'App on this VPS' },
              { value: 'elsewhere', label: 'Hosted elsewhere' },
            ]}
          />
        )}
      </div>

      {display === null ? (
        <div className="flex items-center justify-between gap-3 rounded-control border border-border bg-code px-3 py-3">
          <span className="text-md text-muted">Internet access is off for this project.</span>
          <Button variant="primary" size="sm" loading={enabling} onClick={() => void turnOnInternet()}>
            Turn on internet access
          </Button>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 rounded-control border border-border bg-code py-2 pr-2 pl-3">
            <code className="min-w-0 flex-1 overflow-x-auto font-mono text-sm whitespace-nowrap text-code-text">{display.url}</code>
            {unknown ? (
              <Button variant="primary" size="sm" onClick={adopted.onEnterPassword}>
                <KeyRound aria-hidden="true" />
                Enter password
              </Button>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={() => void toggleShow()}>
                  {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                  {shown ? 'Hide' : 'Show'}
                </Button>
                <CopyButton variant="primary" getText={() => copyText((c) => c.url)} />
              </>
            )}
          </div>
          <Tabs aria-label="Connection snippets" value={tab} onChange={setTab} tabs={SNIPPET_TABS}>
            <div className="flex items-start gap-2 rounded-control border border-border bg-code py-2 pr-2 pl-3">
              <pre className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-sm leading-5 text-code-text">
                <code>{display.snippets[tab]}</code>
              </pre>
              {!unknown && <CopyButton getText={() => copyText((c) => c.snippets[tab])} />}
            </div>
          </Tabs>
        </>
      )}

      {adopted ? (
        <p className="text-xs text-muted">
          {unknown ? 'Basaltdb doesn’t know this password yet. ' : ''}This is how Basaltdb reaches the database. Your app keeps the URL it already has.
        </p>
      ) : (
        mode === 'vps' && <p className="text-xs text-muted">Works as it is for apps in Dokploy. Any other container has to join the dokploy-network network.</p>
      )}
      {mode === 'elsewhere' && display !== null && (
        <p className="text-xs text-muted">
          The certificate is self-signed: traffic is encrypted, but apps can’t verify the server. Apps on this VPS outside Docker use
          127.0.0.1 as the host.
        </p>
      )}
    </div>
  );
}
