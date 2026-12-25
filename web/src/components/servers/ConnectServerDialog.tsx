import type { ConnectServerResponse, ServerTestResult, ServerView } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { connectionChanges, parsePort } from '../../lib/adopted';
import { Notice } from '../backups/Notice';
import { Button, Dialog, Field, Input, toast } from '../ui';

interface ConnectServerDialogProps {
  /** The server whose connection is edited; without one, a new server is connected. */
  server?: ServerView;
  onClose: () => void;
  /** A new server was connected. */
  onConnected?: (id: number, name: string) => void;
}

const FALLBACK = 'Couldn’t reach Basaltdb. Check your connection, then try again.';

/** Connect a Postgres the owner already runs, or change how Basalt reaches one. The login goes to the server only, sealed there. */
export function ConnectServerDialog({ server, onClose, onConnected }: ConnectServerDialogProps) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: server?.name ?? '', host: server?.host ?? '', port: String(server?.port ?? 5432), user: '', password: '' });
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState<ServerTestResult | null>(null);
  /** The address leads to another server: the owner can say its databases moved there. */
  const [elsewhere, setElsewhere] = useState(false);
  const port = parsePort(form.port);
  const changes = server ? connectionChanges(server, form) : null;
  const reachable = form.host.trim() !== '' && port !== null;
  const complete = changes ? reachable && form.name.trim() !== '' && Object.keys(changes).length > 0
    : reachable && form.name.trim() !== '' && form.user !== '' && form.password !== '';
  const needsPassword = changes !== null && (changes.host !== undefined || changes.port !== undefined) && form.password === '';

  const set = (patch: Partial<typeof form>): void => {
    setForm((f) => ({ ...f, ...patch }));
    setTested(null);
    setError(null);
    setElsewhere(false);
  };

  async function run(what: 'test' | 'save', fn: () => Promise<void>): Promise<void> {
    if (busy !== null) return;
    setBusy(what);
    setError(null);
    setTested(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : FALLBACK);
      setElsewhere(e instanceof ApiError && e.code === 'different_server');
    } finally {
      setBusy(null);
    }
  }

  const test = () => run('test', async () => {
    const body = { host: form.host, port, user: form.user, password: form.password };
    setTested(await api<ServerTestResult>('/api/servers/test', { method: 'POST', body }));
  });

  const save = (moved = false) => run('save', async () => {
    if (server) {
      await api<void>(`/api/servers/${server.id}`, { method: 'PATCH', body: moved ? { ...changes, moved } : changes });
      toast('Saved');
    } else {
      const { id } = await api<ConnectServerResponse>('/api/servers', { method: 'POST', body: { ...form, port } });
      onConnected?.(id, form.name.trim());
    }
    void queryClient.invalidateQueries({ queryKey: ['servers'] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    onClose();
  });

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={busy === null}
      title={server ? 'Edit connection' : 'Connect existing server'}
      widthClass="max-w-[520px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Cancel
          </Button>
          {!server && (
            <Button variant="secondary" onClick={() => void test()} loading={busy === 'test'} disabled={!reachable || form.user === '' || form.password === '' || busy !== null}>
              Test connection
            </Button>
          )}
          <Button variant="primary" onClick={() => void save()} loading={busy === 'save'} disabled={!complete || needsPassword || busy !== null}>
            {server ? 'Save' : 'Connect'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (complete && !needsPassword) void save();
        }}
      >
        {!server && (
          <p className="text-md text-muted">
            For a database made in Dokploy, copy what its page shows under Internal connection. Any other container first has to join the{' '}
            <span className="font-mono text-code-text">dokploy-network</span> network; the install guide shows how. Nothing on the server changes when you connect it.
          </p>
        )}
        <Field label="Name" hint="What Basaltdb calls this server.">
          <Input data-autofocus value={form.name} maxLength={40} placeholder="old-app" onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <div className="grid grid-cols-[1fr_110px] gap-3">
          <Field label="Host" hint="The Host in Dokploy, or the container’s own name.">
            <Input mono autoComplete="off" spellCheck={false} value={form.host} onChange={(e) => set({ host: e.target.value })} />
          </Field>
          <Field label="Port" error={port === null && form.port !== '' ? '1–65535' : undefined}>
            <Input mono inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value })} />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Superuser" hint={server ? 'Leave blank to keep the saved one.' : 'POSTGRES_USER, or postgres.'}>
            <Input mono autoComplete="off" spellCheck={false} value={form.user} onChange={(e) => set({ user: e.target.value })} />
          </Field>
          <Field label="Password" hint={needsPassword ? 'Enter it again to change the host or port.' : server ? 'Leave blank to keep the saved one.' : 'Kept encrypted.'}>
            <Input type="password" autoComplete="off" value={form.password} onChange={(e) => set({ password: e.target.value })} />
          </Field>
        </div>
        {error !== null && (
          <Notice tone="danger">
            {error}
            {elsewhere && (
              <div className="mt-2.5">
                <Button variant="secondary" onClick={() => void save(true)} disabled={busy !== null}>
                  My databases moved there
                </Button>
              </div>
            )}
          </Notice>
        )}
        {tested !== null && <Notice tone={tested.ok ? 'ok' : 'danger'}>{tested.message}</Notice>}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
