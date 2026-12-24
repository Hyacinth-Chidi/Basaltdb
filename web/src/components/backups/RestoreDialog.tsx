import type { BackupView, RestoreJobView } from '@basalt/shared';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { useBackupSchedule, useRestoreBackup, useServers } from '../../api/queries';
import { formatWhen, kindLabel, restoreChoices, restoreDiskNeed, restoreNamePreview } from '../../lib/backups';
import { formatBytes } from '../../lib/format';
import { Badge, Button, Dialog, Field, Input, Select, toast } from '../ui';
import { RestoreProgress, progressTitle } from './RestoreProgress';

type Mode = 'new' | 'replace';

function Choice({
  mode, selected, disabled, onSelect, title, description, danger, tag, name,
}: {
  mode: Mode; selected: boolean; disabled?: boolean; onSelect: () => void; title: string; description: ReactNode;
  danger?: boolean; tag?: ReactNode; name: string;
}) {
  return (
    <label
      className={[
        'flex cursor-pointer gap-3 rounded-panel border bg-input px-3.5 py-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
        selected ? (danger ? 'border-danger-soft ring-3 ring-danger-soft/12' : 'border-accent ring-3 ring-accent/12') : 'border-border',
        disabled ? 'cursor-not-allowed opacity-55' : '',
      ].join(' ')}
    >
      <input type="radio" name={name} value={mode} checked={selected} disabled={disabled} onChange={onSelect} className="sr-only" />
      <span
        aria-hidden="true"
        className={[
          'mt-0.5 size-4 shrink-0 rounded-full border',
          selected ? (danger ? 'border-danger-soft bg-danger-soft' : 'border-accent bg-accent') : 'border-input-border',
          selected ? 'shadow-[inset_0_0_0_3px_var(--color-input)]' : '',
        ].join(' ')}
      />
      <span>
        <span className="flex items-center gap-2 text-md font-semibold text-strong">
          {title}
          {tag}
        </span>
        <span className="mt-[3px] block text-sm text-muted">{description}</span>
      </span>
    </label>
  );
}

interface RestoreDialogProps {
  /** The backup to restore. */
  backup: BackupView;
  /** The restore job, once started (the page polls it, so the dialog can be closed and reopened). */
  job: RestoreJobView | null;
  onStarted: (job: RestoreJobView) => void;
  onClose: () => void;
  /** Days the project's backups are kept, for the "so you can undo this" line. */
  retentionDays?: number;
  /** The safety backup a replace takes first, once it exists (read from the project's list). */
  preBackup?: BackupView;
}

/** The progress view of a restore job; it can be closed while the job runs. `backup` is unknown after a page reload. */
function ProgressDialog({
  job, projectName, backup, preBackup, now, onClose,
}: { job: RestoreJobView; projectName: string; backup: BackupView | null; preBackup?: BackupView; now: Date; onClose: () => void }) {
  const navigate = useNavigate();
  const finished = job.status !== 'running';
  return (
    <Dialog
      key="progress"
      open
      onClose={onClose}
      title={progressTitle(job, projectName)}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {job.status === 'succeeded' && job.mode === 'new' && (
            <Button variant="primary" onClick={() => void navigate({ to: '/projects/$name', params: { name: job.targetName } })}>
              Open new project
            </Button>
          )}
        </>
      }
    >
      {!finished && <p className="mb-3 text-sm text-muted">You can close this; it keeps going.</p>}
      <RestoreProgress job={job} projectName={projectName} backup={backup} preBackup={preBackup} now={now} />
    </Dialog>
  );
}

/** How much free disk the load needs, as the server checks it (database size × 1.2 + 256 MiB, above the 15% floor). */
function diskLine(backup: BackupView): string {
  const need = restoreDiskNeed(backup);
  return need === null ? 'Basaltdb checks free disk before it starts.' : `Needs about ${formatBytes(need)} free disk, on top of the 15% Basaltdb always keeps free.`;
}

/**
 * Restore a backup (mockup 04 §2): into a new database (recommended) or over the live one.
 * With a running job and no `backup` (the page was reloaded), only the progress view is shown.
 */
export function RestoreDialog({ backup, projectName, ...rest }: Omit<RestoreDialogProps, 'backup'> & { backup: BackupView | null; projectName: string }) {
  if (backup === null) {
    return rest.job ? <ProgressDialog job={rest.job} projectName={projectName} backup={null} preBackup={rest.preBackup} now={new Date()} onClose={rest.onClose} /> : null;
  }
  return <RestoreForm backup={backup} {...rest} />;
}

function RestoreForm({ backup, job, onStarted, onClose, retentionDays, preBackup }: RestoreDialogProps) {
  const projectName = backup.projectName ?? '';
  const servers = useServers().data;
  const timeZone = useBackupSchedule().data?.timeZone;
  // A deleted project has no pages left to refresh; the hook then refreshes only the projects list.
  const restore = useRestoreBackup(projectName === '' || backup.projectDeleted ? null : projectName);
  const groupName = useId();
  const confirmRef = useRef<HTMLInputElement>(null);

  const choices = restoreChoices(backup, servers ?? []);
  const [mode, setMode] = useState<Mode>('new');
  const [picked, setPicked] = useState<number | null>(null);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode === 'replace') confirmRef.current?.focus();
  }, [mode]);

  const major = picked !== null && choices.majors.includes(picked) ? picked : choices.defaultMajor;
  const now = new Date();
  const when = formatWhen(backup.startedAt, now);
  const detail = `${when} · ${kindLabel(backup.kind)} · ${formatBytes(backup.sizeBytes)}`;
  const submitting = restore.isPending;
  const canSubmit =
    !submitting && (mode === 'new' ? major !== null && servers !== undefined : choices.replaceAllowed && confirm === projectName);

  function submit(): void {
    if (!canSubmit) return;
    setError(null);
    restore.mutate(
      { id: backup.id, request: mode === 'new' ? { mode, targetMajor: major ?? undefined } : { mode, confirmName: confirm } },
      {
        onSuccess: onStarted,
        onError: (e) => setError(e instanceof ApiError ? e.message : "Couldn't start the restore. Try again."),
      },
    );
  }

  // After starting: the progress view. It can be closed while the job runs.
  if (job) return <ProgressDialog job={job} projectName={projectName} backup={backup} preBackup={preBackup} now={now} onClose={onClose} />;

  const preview = restoreNamePreview(projectName, backup.startedAt, timeZone);

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!submitting}
      widthClass="max-w-[500px]"
      title={
        <>
          Restore backup
          <span className="mt-0.5 block text-sm font-normal text-muted">{detail}</span>
        </>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button variant={mode === 'replace' ? 'danger' : 'primary'} onClick={submit} disabled={!canSubmit} loading={submitting}>
            {mode === 'replace' ? `Replace ${projectName}` : 'Restore into new database'}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col gap-3"
      >
        <div role="radiogroup" aria-label="How to restore" className="flex flex-col gap-3">
          <Choice
            name={groupName}
            mode="new"
            selected={mode === 'new'}
            onSelect={() => setMode('new')}
            title="Into a new database"
            tag={<Badge tone="ok">Recommended</Badge>}
            description={`Nothing changes in ${projectName}.`}
          />
          <Choice
            name={groupName}
            mode="replace"
            danger
            selected={mode === 'replace'}
            disabled={!choices.replaceAllowed}
            onSelect={() => setMode('replace')}
            title="Replace the current database"
            description={choices.replaceAllowed ? `Overwrites ${projectName} with this backup.` : `${projectName} was deleted, so there's nothing to replace.`}
          />
        </div>

        {mode === 'new' ? (
          <>
            <Field label="New project" hint="Gets its own user and password. Internet access off.">
              <div className="flex h-[38px] items-center rounded-control border border-input-border bg-input px-3 font-mono text-md text-strong" data-testid="restore-name">
                {preview}
              </div>
            </Field>
            <Field
              label="Postgres version"
              hint="Pick a newer version to move the data up a version."
              error={servers !== undefined && choices.majors.length === 0 ? `No Postgres ${backup.majorVersion} or newer is online. Start one in Server health, then try again.` : undefined}
            >
              <Select value={major ?? ''} onChange={(e) => setPicked(Number(e.target.value))} disabled={choices.majors.length === 0 || submitting}>
                {major === null && <option value="">None available</option>}
                {choices.majors.map((m) => (
                  <option key={m} value={m}>
                    Postgres {m}
                    {m === backup.majorVersion ? ' · same as the backup' : ''}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        ) : (
          <>
            <div className="rounded-[9px] border border-warn/28 bg-warn/10 px-3 py-2.5 text-sm text-[#f5d68a]">
              <ol className="flex flex-col gap-2">
                {[
                  ['Load the backup into a fresh copy', `${projectName} keeps running meanwhile. ${diskLine(backup)}`],
                  [`Back up ${projectName} as it is now`, `Apps can’t connect while this runs, so no write is missed. ${retentionDays ? `Kept ${retentionDays} days` : 'Kept'}, so you can undo this.`],
                  ['Swap it in', 'Apps reconnect within seconds.'],
                ].map(([t, sub], i) => (
                  <li key={t} className="flex items-start gap-2.5">
                    <span aria-hidden="true" className="grid size-[18px] shrink-0 place-items-center rounded-full bg-track text-[10.5px] font-bold text-muted">
                      {i + 1}
                    </span>
                    <div className="text-text">
                      {t}
                      <div className="text-xs text-muted">{sub}</div>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
            <Field
              label={
                <>
                  Type <span className="font-mono text-code-key">{projectName}</span> to replace it
                </>
              }
            >
              <Input
                ref={confirmRef}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={submitting}
              />
            </Field>
          </>
        )}

        {error && (
          <p role="alert" className="rounded-[9px] border border-danger-soft/30 bg-danger-soft/10 px-3 py-2 text-sm text-danger-soft">
            {error}
          </p>
        )}
        {/* Enter in the name field submits; the visible button is in the footer. */}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}

/** The toast after a replace finishes. */
export function toastReplaced(projectName: string, when: string): void {
  toast(`Restored ${projectName} from ${when}`);
}
