import type { PasswordResponse, ProjectDetail, UpdateProjectRequest } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api } from '../../api/client';
import { useBackupSchedule, useBackupStorage, useProject } from '../../api/queries';
import { ConnectionPanel } from '../../components/projects/ConnectionPanel';
import { EnterPasswordDialog } from '../../components/projects/EnterPasswordDialog';
import { LimitedNotice } from '../../components/projects/LimitedNotice';
import { Notice } from '../../components/backups/Notice';
import { Button, Checkbox, Dialog, Field, Input, PageHeader, Panel, Switch, toast } from '../../components/ui';
import { parseLimit } from '../../lib/adopted';
import { deleteDialogMode } from '../../lib/backups';
import { plural } from '../../lib/format';

const FALLBACK = "Couldn't save. Try again.";
const messageOf = (e: unknown, fallback: string): string => (e instanceof ApiError ? e.message : fallback);

/** One PATCH for a settings section; on success the project and the projects list refresh. */
export function useUpdateProject(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateProjectRequest) => api<ProjectDetail>(`/api/projects/${encodeURIComponent(name)}`, { method: 'PATCH', body }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['project', name], updated);
      void queryClient.invalidateQueries({ queryKey: ['project', name] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <Panel>
      <div className="border-b border-border px-4 py-2.5">
        <h2 className="text-lg font-semibold text-strong">{title}</h2>
        {description != null && <p className="mt-0.5 text-md text-muted">{description}</p>}
      </div>
      <div className="flex flex-col gap-3.5 px-4 py-3.5">{children}</div>
    </Panel>
  );
}

/** Parses a whole number in range; null when it isn't one. */
function wholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

function DisplayNameSection({ project }: { project: ProjectDetail }) {
  const update = useUpdateProject(project.name);
  const [value, setValue] = useState(project.displayName);
  const [error, setError] = useState<string | null>(null);
  const trimmed = value.trim();
  const dirty = trimmed !== project.displayName;

  function save(e: FormEvent): void {
    e.preventDefault();
    setError(null);
    update.mutate({ displayName: trimmed }, { onSuccess: () => toast('Saved'), onError: (err) => setError(messageOf(err, FALLBACK)) });
  }

  return (
    <Section title="Display name" description="The name shown in the dashboard. The database name never changes.">
      <form onSubmit={save} className="flex flex-col gap-3.5">
        <Field label="Display name" hint="1–60 characters." error={error}>
          <Input value={value} maxLength={60} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Field label="Database name">
          <Input mono readOnly value={project.dbName} />
        </Field>
        <div>
          <Button type="submit" variant="primary" disabled={!dirty || trimmed === ''} loading={update.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function PasswordSection({ project }: { project: ProjectDetail }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  // The new password lives here only while the dialog is open; closing drops it.
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [entering, setEntering] = useState(false);
  const adopted = project.source === 'adopted';

  // Not a mutation: TanStack's MutationCache would keep the response (the password) for its gcTime.
  async function reset(): Promise<void> {
    setError(null);
    setResetting(true);
    try {
      const r = await api<PasswordResponse>(`/api/projects/${encodeURIComponent(project.name)}/reset-password`, { method: 'POST' });
      setPassword(r.password);
      if (adopted) void queryClient.invalidateQueries({ queryKey: ['project', project.name] });
    } catch (e) {
      setError(messageOf(e, "Couldn't reset the password."));
    } finally {
      setResetting(false);
    }
  }

  function close(): void {
    setOpen(false);
    setPassword(null);
    setError(null);
  }

  return (
    <Section
      title="Password"
      description={
        !adopted ? 'Make a new password for this project’s user.'
          : project.passwordKnown ? 'Basaltdb knows the password your app uses.' : 'Basaltdb doesn’t know the password your app uses. The SQL editor needs it; backups don’t.'
      }
    >
      <div className="flex gap-2">
        {adopted && (
          <Button variant={project.passwordKnown ? 'secondary' : 'primary'} onClick={() => setEntering(true)}>
            {project.passwordKnown ? 'Enter it again' : 'Enter password'}
          </Button>
        )}
        {project.limitedReason === null && (
          <Button variant="secondary" onClick={() => setOpen(true)}>
            Reset password
          </Button>
        )}
      </div>
      {entering && <EnterPasswordDialog project={project} onClose={() => setEntering(false)} />}
      <Dialog
        open={open}
        onClose={close}
        dismissable={!resetting}
        title={password === null ? 'Reset password' : 'New password'}
        widthClass={password === null ? 'max-w-[460px]' : 'max-w-[640px]'}
        footer={
          password === null ? (
            <>
              <Button variant="ghost" onClick={close} disabled={resetting}>
                Cancel
              </Button>
              <Button
                variant="danger"
                loading={resetting}
                onClick={() => void reset()}
              >
                Reset password
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          )
        }
      >
        {password === null ? (
          <>
            <p>The old password stops working immediately. Update DATABASE_URL in every app that uses this project.</p>
            {error !== null && (
              <p role="alert" className="mt-3 text-md text-danger-soft">
                {error}
              </p>
            )}
          </>
        ) : (
          <ConnectionPanel
            info={project.connection}
            password={password}
            projectName={project.name}
            {...(adopted ? { adopted: { passwordKnown: true } } : {})}
          />
        )}
      </Dialog>
    </Section>
  );
}

function LimitsSection({ project }: { project: ProjectDetail }) {
  const update = useUpdateProject(project.name);
  const locked = project.limitedReason !== null;
  const [limit, setLimit] = useState(project.connectionLimit < 0 ? '' : String(project.connectionLimit));
  const [timeout, setTimeoutText] = useState(String(project.editorTimeoutSeconds));
  const [error, setError] = useState<string | null>(null);
  const parsed = locked ? { ok: true, value: project.connectionLimit } : parseLimit(limit, project.connectionLimit);
  const limitChanged = parsed.ok && parsed.value !== project.connectionLimit;
  const timeoutN = wholeNumber(timeout, 1, 600);
  const dirty = limitChanged || timeoutN !== project.editorTimeoutSeconds;

  function save(e: FormEvent): void {
    e.preventDefault();
    if (!parsed.ok || timeoutN === null) return;
    setError(null);
    update.mutate(
      { ...(limitChanged ? { connectionLimit: parsed.value } : {}), editorTimeoutSeconds: timeoutN },
      { onSuccess: () => toast('Saved'), onError: (err) => setError(messageOf(err, FALLBACK)) },
    );
  }

  return (
    <Section title="Limits">
      <form onSubmit={save} className="flex flex-col gap-3.5">
        <div className="grid grid-cols-2 gap-3.5">
          <Field
            label="Connection limit"
            hint={locked ? 'Set on the server: its login is shared.' : '1–500 connections at once.'}
            error={parsed.ok ? undefined : 'Enter a whole number from 1 to 500.'}
          >
            <Input inputMode="numeric" disabled={locked} placeholder="No limit" value={limit} onChange={(e) => setLimit(e.target.value)} />
          </Field>
          <Field
            label="Editor query timeout (seconds)"
            hint="1–600 seconds."
            error={timeoutN === null ? 'Enter a whole number from 1 to 600.' : undefined}
          >
            <Input inputMode="numeric" value={timeout} onChange={(e) => setTimeoutText(e.target.value)} />
          </Field>
        </div>
        {error !== null && (
          <p role="alert" className="text-md text-danger-soft">
            {error}
          </p>
        )}
        <div>
          <Button type="submit" variant="primary" disabled={!dirty || !parsed.ok || timeoutN === null} loading={update.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function InternetSection({ project }: { project: ProjectDetail }) {
  const update = useUpdateProject(project.name);
  return (
    <Section title="Internet access">
      <Switch
        label="Allow connections from the internet (TLS and password required)."
        checked={update.isPending ? (update.variables?.internetAccess ?? project.internetAccess) : project.internetAccess}
        disabled={update.isPending}
        onChange={(checked) =>
          update.mutate({ internetAccess: checked }, { onError: (e) => toast(messageOf(e, "Couldn't change internet access.")) })
        }
      />
    </Section>
  );
}

function BackupsSection({ project }: { project: ProjectDetail }) {
  const toggle = useUpdateProject(project.name);
  const save = useUpdateProject(project.name);
  const [days, setDays] = useState(String(project.retentionDays));
  const [error, setError] = useState<string | null>(null);
  const daysN = wholeNumber(days, 1, 365);
  const time = useBackupSchedule().data?.time;

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (daysN === null) return;
    setError(null);
    save.mutate({ retentionDays: daysN }, { onSuccess: () => toast('Saved'), onError: (err) => setError(messageOf(err, FALLBACK)) });
  }

  return (
    <Section
      title="Backups"
      description={
        project.backupsEnabled
          ? `${time ? `Nightly at ${time}, kept` : 'Kept'} ${plural(project.retentionDays, 'day')}`
          : `Nightly backups are off. Existing backups are kept ${plural(project.retentionDays, 'day')}`
      }
    >
      <Switch
        label="Back up this project"
        checked={toggle.isPending ? (toggle.variables?.backupsEnabled ?? project.backupsEnabled) : project.backupsEnabled}
        disabled={toggle.isPending}
        onChange={(checked) =>
          toggle.mutate({ backupsEnabled: checked }, { onError: (e) => toast(messageOf(e, "Couldn't change backups.")) })
        }
      />
      <form onSubmit={submit} className="flex flex-col gap-3.5">
        <div className="max-w-[260px]">
          <Field label="Retention (days)" hint="1–365 days." error={error ?? (daysN === null ? 'Enter a whole number from 1 to 365.' : undefined)}>
            <Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
        </div>
        <div>
          <Button type="submit" variant="primary" disabled={daysN === null || daysN === project.retentionDays} loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function DangerSection({ project }: { project: ProjectDetail }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const storage = useBackupStorage().data;
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [skip, setSkip] = useState(false);
  const mode = deleteDialogMode(error?.code ?? null, skip);
  const skipping = mode === 'skip-backup';
  const toVps = storage?.mode === 'local';

  const remove = useMutation({
    mutationFn: () =>
      api<void>(`/api/projects/${encodeURIComponent(project.name)}`, {
        method: 'DELETE',
        body: skipping ? { confirmName: typed, skipBackup: true } : { confirmName: typed },
      }),
    onSuccess: async () => {
      // Leave first: removing the queries under a mounted project page would refetch a project that is gone.
      await navigate({ to: '/projects' });
      queryClient.removeQueries({ queryKey: ['project', project.name] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      // The backup it took (and its older ones) now belong to the deleted-projects list.
      void queryClient.invalidateQueries({ queryKey: ['backups', 'other'] });
      void queryClient.invalidateQueries({ queryKey: ['backups', 'summary'] });
      toast(`Deleted ${project.name}`);
    },
    onError: (e) => setError({ code: e instanceof ApiError ? e.code : '', message: messageOf(e, "Couldn't delete the project.") }),
  });

  function close(): void {
    setOpen(false);
    setTyped('');
    setError(null);
    setSkip(false);
  }

  const failed = mode !== 'backup-then-delete';
  const label = skipping ? 'Delete without backup' : 'Back up and delete';
  const where = toVps ? ' to this VPS' : '';

  return (
    <Panel className="border-danger/40">
      <div className="border-b border-danger/40 px-4 py-2.5">
        <h2 className="text-lg font-semibold text-danger-soft">Danger zone</h2>
      </div>
      <div className="flex items-center justify-between gap-6 px-4 py-3.5">
        <p className="text-md text-muted">Delete this project’s database and user for good.</p>
        <Button variant="danger" onClick={() => setOpen(true)}>
          Delete project
        </Button>
      </div>
      <Dialog
        open={open}
        onClose={close}
        dismissable={!remove.isPending}
        title="Delete project"
        footer={
          <>
            <Button variant="ghost" onClick={close} disabled={remove.isPending}>
              Cancel
            </Button>
            <Button variant="danger" disabled={typed !== project.name} loading={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending && !skipping ? 'Backing up…' : label}
            </Button>
          </>
        }
      >
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === project.name && !remove.isPending) remove.mutate();
          }}
        >
          {failed ? (
            <>
              {error !== null && <Notice tone="danger">{error.message}</Notice>}
              <Checkbox
                checked={skip}
                onChange={setSkip}
                label={
                  <span>
                    Delete without a backup
                    <span className="mt-0.5 block text-xs text-muted">This can’t be undone.</span>
                  </span>
                }
              />
            </>
          ) : (
            <>
              <p>
                Basaltdb first backs up <code className="font-mono text-code-key">{project.dbName}</code>
                {where} (kept for {plural(project.retentionDays, 'day')}), then deletes the database and its user.
                {toVps ? '' : ' Apps using it stop working.'}
              </p>
              {toVps && (
                <p className="-mt-1.5 text-xs text-muted">
                  The backup stays on this VPS only.{' '}
                  <Link to="/settings/backups" className="font-medium text-ok hover:underline">
                    Set up Cloudflare R2
                  </Link>
                </p>
              )}
            </>
          )}
          <Field label={<>Type <span className="font-mono text-code-key">{project.name}</span> to confirm</>} error={failed ? undefined : error?.message}>
            <Input
              data-autofocus
              mono
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </Field>
        </form>
      </Dialog>
    </Panel>
  );
}

/** An adopted project's way out: Basalt forgets it, and everything on its server stays. */
function RemoveSection({ project }: { project: ProjectDetail }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = useMutation({
    mutationFn: () => api<void>(`/api/projects/${encodeURIComponent(project.name)}`, { method: 'DELETE', body: { confirmName: project.name } }),
    onSuccess: async () => {
      // Leave first, as for a delete: the project is gone.
      await navigate({ to: '/projects' });
      queryClient.removeQueries({ queryKey: ['project', project.name] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['servers'] });
      void queryClient.invalidateQueries({ queryKey: ['backups', 'other'] });
      toast(`Removed ${project.name} from Basaltdb`);
    },
    onError: (e) => setError(messageOf(e, 'Couldn’t remove the project.')),
  });
  const close = (): void => {
    setOpen(false);
    setError(null);
  };

  return (
    <Section title="Remove from Basaltdb">
      <div className="flex items-center justify-between gap-6">
        <p className="text-md text-muted">Stop managing this database here. It stays on {project.serverName}, and your app keeps working.</p>
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Remove from Basaltdb
        </Button>
      </div>
      <Dialog
        open={open}
        onClose={close}
        dismissable={!remove.isPending}
        title={`Remove ${project.name} from Basaltdb?`}
        footer={
          <>
            <Button variant="ghost" onClick={close} disabled={remove.isPending}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
              Remove
            </Button>
          </>
        }
      >
        <p>
          The database <code className="font-mono text-code-key">{project.dbName}</code>, its users and its data are left as they are. Nightly backups stop, and
          the ones Basaltdb has are deleted after {plural(project.retentionDays, 'day')}. Saved queries go now.
        </p>
        {error !== null && (
          <p role="alert" className="mt-3 text-md text-danger-soft">
            {error}
          </p>
        )}
      </Dialog>
    </Section>
  );
}

/** A project's settings: each section saves on its own. */
export function ProjectSettingsPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  if (!project) return null;
  return (
    <>
      <PageHeader title="Settings" meta={project.displayName} />
      <LimitedNotice project={project} />
      <DisplayNameSection project={project} />
      <PasswordSection project={project} />
      <LimitsSection project={project} />
      {project.source === 'created' && <InternetSection project={project} />}
      <BackupsSection project={project} />
      {project.source === 'created' ? <DangerSection project={project} /> : <RemoveSection project={project} />}
    </>
  );
}
