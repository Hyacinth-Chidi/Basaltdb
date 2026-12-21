import type { CreateProjectRequest, CreateProjectResponse } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Check, Plus, SquareTerminal } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../../api/client';
import { useNewProjectOptions } from '../../api/queries';
import { validateProjectName } from '../../lib/project-name';
import { Button, Dialog, Field, Input, Switch } from '../ui';
import { ConnectionPanel } from './ConnectionPanel';
import { projectTarget } from './project-link';
import { VersionCards } from './VersionCards';

function OptionRow({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-[9px] border border-border bg-modal-foot px-3 py-2.5">
      <div>
        <div className="text-md font-[550] text-strong">{title}</div>
        <div className="text-xs text-muted">{description}</div>
      </div>
      <div className="mt-0.5 shrink-0">{children}</div>
    </div>
  );
}

/** The New project dialog (mockup 02 §1, mockup 03). Mount it only while open: closing resets everything. */
export function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const options = useNewProjectOptions();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<number | null>(null);
  const [backups, setBackups] = useState<boolean | null>(null);
  const [internet, setInternet] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateProjectResponse | null>(null);

  const versions = options.data?.versions ?? [];
  const defaults = options.data?.defaults;
  const firstOnline = versions.find((v) => v.status === 'online')?.majorVersion ?? null;
  const defaultVersion = versions.find((v) => v.majorVersion === defaults?.majorVersion && v.status === 'online')?.majorVersion ?? firstOnline;
  const version = picked ?? defaultVersion;
  const backupsOn = backups ?? defaults?.backupsEnabled ?? true;
  const internetOn = internet ?? defaults?.internetAccess ?? false;

  const check = validateProjectName(name);
  const liveError = name !== '' && !check.ok ? check.message : null;
  const canCreate = check.ok && version !== null && !submitting;

  function close(): void {
    if (created) void queryClient.invalidateQueries({ queryKey: ['projects'] });
    onClose();
  }

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!check.ok || version === null) return;
    setSubmitting(true);
    setNameError(null);
    setFormError(null);
    const body: CreateProjectRequest = { name, majorVersion: version, backupsEnabled: backupsOn, internetAccess: internetOn };
    try {
      setCreated(await api<CreateProjectResponse>('/api/projects', { method: 'POST', body }));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Couldn't reach the server. Try again.";
      if (err instanceof ApiError && err.code.startsWith('name_')) setNameError(message);
      else setFormError(message);
    } finally {
      setSubmitting(false);
    }
  }

  if (created) {
    const projectName = created.project.name;
    return (
      <Dialog
        open
        onClose={close}
        widthClass="max-w-[640px]"
        title={
          <span className="flex items-center gap-2.5">
            <span className="grid size-7 place-items-center rounded-[8px] bg-accent/12 text-ok">
              <Check className="size-4" aria-hidden="true" />
            </span>
            “{projectName}” is ready
          </span>
        }
        footer={
          <>
            <Button variant="ghost" disabled title="Arrives in a later update">
              <SquareTerminal aria-hidden="true" />
              Open SQL Editor
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                close();
                void navigate(projectTarget(projectName));
              }}
            >
              Go to project
            </Button>
          </>
        }
      >
        <ConnectionPanel info={created.project.connection} password={created.password} projectName={projectName} />
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={close}
      dismissable={!submitting}
      title="New project"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="new-project-form" disabled={!canCreate} loading={submitting}>
            <Plus aria-hidden="true" />
            Create project
          </Button>
        </>
      }
    >
      <form id="new-project-form" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3.5">
        <p className="-mt-1 text-sm text-muted">A fresh, empty Postgres database with its own user and password.</p>
        <Field
          label="Project name"
          error={nameError ?? liveError}
          hint={check.ok ? <>Database and user: <span className="font-mono text-code-key">{check.dbName}</span></> : undefined}
        >
          <Input
            data-autofocus
            value={name}
            autoComplete="off"
            spellCheck={false}
            placeholder="invoice-app"
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
          />
        </Field>
        <div>
          <div className="mb-1.5 text-sm font-[550] text-text">Postgres version</div>
          {options.isPending ? (
            <p className="text-sm text-muted">Loading versions…</p>
          ) : options.isError ? (
            <p role="alert" className="text-sm text-danger-soft">Couldn’t load the Postgres versions.</p>
          ) : (
            <VersionCards versions={versions} value={version} onChange={setPicked} />
          )}
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
            <Plus className="size-3" aria-hidden="true" />
            <span>
              Need another version?{' '}
              <Link to="/settings" hash="postgres-versions" onClick={close} className="text-ok hover:underline">
                Settings → Postgres versions
              </Link>{' '}
              shows the one line to add.
            </span>
          </p>
        </div>
        <OptionRow title="Nightly backups" description="Saved off the VPS every night at 03:00, kept for 14 days">
          <Switch checked={backupsOn} onChange={setBackups} label={<span className="sr-only">Nightly backups</span>} />
        </OptionRow>
        <OptionRow title="Allow connections from the internet" description="Only needed if this app is hosted outside your VPS (SSL required)">
          <Switch checked={internetOn} onChange={setInternet} label={<span className="sr-only">Allow connections from the internet</span>} />
        </OptionRow>
        {formError && (
          <p role="alert" className="text-sm text-danger-soft">
            {formError}
          </p>
        )}
      </form>
    </Dialog>
  );
}
