import type { ConnectionInfo, PasswordResponse, ProjectDetail } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff } from 'lucide-react';
import { useRef, useState } from 'react';
import { ApiError, api } from '../../api/client';
import { buildConnection, type ConnectionSnippets } from '../../lib/connection';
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
}

/** Connection URL and snippets (mockup 02 §1 step 2). The password only ever lives in this component's state. */
export function ConnectionPanel({ info: infoProp, password, projectName }: ConnectionPanelProps) {
  const queryClient = useQueryClient();
  // The prop is the truth. A just-turned-on connection shows at once, but only until the prop itself changes
  // (the project query refetching on a page; a fresh `info` object clears it).
  const [override, setOverride] = useState<{ base: ConnectionInfo; value: ConnectionInfo } | null>(null);
  const info = override !== null && override.base === infoProp ? override.value : infoProp;
  const [mode, setMode] = useState<Mode>('vps');
  const [tab, setTab] = useState<keyof ConnectionSnippets>('env');
  const [revealed, setRevealed] = useState<string | null>(password ?? null);
  const [shown, setShown] = useState(false);
  const [enabling, setEnabling] = useState(false);
  // Two quick clicks must not reveal (and audit) twice.
  const pending = useRef<Promise<string> | null>(null);
  const known = useRef<string | null>(password ?? null);

  function reveal(via: Via): Promise<string> {
    if (known.current !== null) return Promise.resolve(known.current);
    pending.current ??= api<PasswordResponse>(`/api/projects/${encodeURIComponent(projectName)}/reveal-password`, {
      method: 'POST',
      body: { via },
    })
      .then((r) => {
        known.current = r.password;
        setRevealed(r.password);
        return r.password;
      })
      .finally(() => {
        pending.current = null;
      });
    return pending.current;
  }

  async function toggleShow(): Promise<void> {
    if (shown) return setShown(false);
    try {
      await reveal('show');
      setShown(true);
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

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-[550] text-text">Connection URL</span>
        <Segmented
          aria-label="Where the app runs"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'vps', label: 'App on this VPS' },
            { value: 'elsewhere', label: 'Hosted elsewhere' },
          ]}
        />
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
            <Button variant="ghost" size="sm" onClick={() => void toggleShow()}>
              {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              {shown ? 'Hide' : 'Show'}
            </Button>
            <CopyButton variant="primary" getText={() => copyText((c) => c.url)} />
          </div>
          <Tabs aria-label="Connection snippets" value={tab} onChange={setTab} tabs={SNIPPET_TABS}>
            <div className="flex items-start gap-2 rounded-control border border-border bg-code py-2 pr-2 pl-3">
              <pre className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-sm leading-5 text-code-text">
                <code>{display.snippets[tab]}</code>
              </pre>
              <CopyButton getText={() => copyText((c) => c.snippets[tab])} />
            </div>
          </Tabs>
        </>
      )}

      {mode === 'vps' && <p className="text-xs text-muted">Your app’s container must join the basalt_net network.</p>}
      {mode === 'elsewhere' && display !== null && (
        <p className="text-xs text-muted">
          The certificate is self-signed: traffic is encrypted, but apps can’t verify the server. Apps on this VPS outside Docker use
          127.0.0.1 as the host.
        </p>
      )}
    </div>
  );
}
