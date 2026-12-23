import type { BackupStorageView, BackupView, RestoreJobView } from '@basalt/shared';
import { Link, useParams } from '@tanstack/react-router';
import { Save, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { useBackUpNow, useBackupSchedule, useBackupStorage, useProject, useProjectBackups, useRestoreJob } from '../../api/queries';
import { BackupsTable } from '../../components/backups/BackupsTable';
import { RestoreDialog } from '../../components/backups/RestoreDialog';
import { Button, PageHeader, Panel, StatCard, Switch, toast } from '../../components/ui';
import { formatNext, formatWhen, trackedJobId } from '../../lib/backups';
import { formatBytes, plural } from '../../lib/format';
import { useUpdateProject } from './ProjectSettingsPage';

/** Settings → Backups arrives with Task 13, which registers the route; the typed link target is widened until then. */
const STORAGE_SETTINGS = '/settings/backups' as '/settings';

function StorageLink({ children }: { children: ReactNode }) {
  return (
    <Link to={STORAGE_SETTINGS} className="font-medium text-ok hover:underline">
      {children}
    </Link>
  );
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

/** "Saved off the VPS to r2 · basalt-backups" or "Saved on this VPS". */
function savedLine(storage: BackupStorageView | undefined, fallback: 'vps' | 'cloud'): ReactNode {
  if (storage === undefined ? fallback === 'vps' : storage.mode === 'local') return 'Saved on this VPS';
  const remote = storage?.remote;
  const provider = storage?.mode === 'r2' ? 'r2' : remote ? hostOf(remote.endpoint) : 'cloud';
  return (
    <>
      Saved off the VPS to{' '}
      <span className="font-mono text-code-text">
        {provider}
        {remote ? ` · ${remote.bucket}` : ''}
      </span>
    </>
  );
}

function Notice({ tone, children }: { tone: 'warn' | 'danger' | 'info'; children: ReactNode }) {
  const tones = {
    warn: 'border-warn/28 bg-warn/10 text-[#f5d68a]',
    danger: 'border-danger-soft/30 bg-danger-soft/10 text-danger-soft',
    info: 'border-border bg-panel text-text',
  };
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={`flex items-center gap-2.5 rounded-[9px] border px-3 py-2.5 text-md ${tones[tone]}`}>
      {tone === 'warn' && <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** "Europe/Berlin, the VPS's time" under the next backup. */
function NextZone() {
  const zone = useBackupSchedule().data?.timeZone;
  return <>{zone ? `${zone}, the VPS’s time` : 'The VPS’s time'}</>;
}

/** A project's Backups page (mockup 04 §1, §1b): the nightly switch, Back up now, the strip, the table and the restore dialog. */
export function BackupsPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const backups = useProjectBackups(name);
  const storage = useBackupStorage().data;
  const toggle = useUpdateProject(name);
  const backUp = useBackUpNow(name);

  const [target, setTarget] = useState<BackupView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [started, setStarted] = useState<RestoreJobView | null>(null);
  // Follow the job started here, else the one the server says is running (so a reload or a visit from another page still sees it).
  const info = backups.data?.info;
  const jobQuery = useRestoreJob(trackedJobId(started, info), name);
  const job = jobQuery.data ?? started ?? info?.activeRestore ?? null;
  const toasted = useRef<number | null>(null);

  // A finished replace gets a toast even when the dialog was closed meanwhile.
  useEffect(() => {
    if (job && job.mode === 'replace' && job.status === 'succeeded' && toasted.current !== job.id) {
      toasted.current = job.id;
      toast(target ? `Restored ${name} from ${formatWhen(target.startedAt, new Date())}` : `Restored ${name}`);
    }
  }, [job, target, name]);

  if (!project) return null;
  if (backups.isError && !backups.data) {
    return (
      <p role="alert" className="text-md text-danger-soft">
        Couldn’t load the backups.
      </p>
    );
  }

  const entries = backups.data?.entries ?? [];
  const now = new Date();
  const running = entries.some((e) => e.status === 'running');
  const nightlyOn = project.backupsEnabled;
  const switchOn = toggle.isPending ? (toggle.variables?.backupsEnabled ?? nightlyOn) : nightlyOn;
  const jobRunning = job?.status === 'running';
  const restoreBlocked = jobRunning || info?.activeRestore != null;

  function backUpNow(): void {
    backUp.mutate(undefined, { onError: (e) => toast(e instanceof ApiError ? e.message : 'Couldn’t start the backup.') });
  }

  function closeDialog(): void {
    setDialogOpen(false);
    // A finished (or never started) job is done with; a running one stays, shown by the notice.
    if (!jobRunning) {
      setStarted(null);
      setTarget(null);
    }
  }

  const last = info?.last ?? null;
  const lastWhen = last ? formatWhen(last.at, now).split(', ') : null;
  const nextText = info?.nextAt ? formatNext(info.nextAt, now) : null;
  const nextSplit = nextText ? [nextText.slice(0, nextText.lastIndexOf(' ')), nextText.slice(nextText.lastIndexOf(' ') + 1)] : null;
  const lastExpiry = entries
    .map((e) => e.expiresAt)
    .filter((x): x is string => x !== null)
    .sort()
    .at(-1);

  return (
    <>
      <PageHeader
        title="Backups"
        meta={
          <>
            {savedLine(storage, info?.storage ?? 'vps')} · <StorageLink>Storage settings</StorageLink>
          </>
        }
        actions={
          <>
            <Switch
              label={switchOn ? 'Nightly backups on' : 'Nightly backups off'}
              checked={switchOn}
              disabled={toggle.isPending}
              onChange={(checked) =>
                toggle.mutate({ backupsEnabled: checked }, { onError: (e) => toast(e instanceof ApiError ? e.message : 'Couldn’t change backups.') })
              }
            />
            <Button variant="primary" onClick={backUpNow} disabled={running || backUp.isPending} loading={backUp.isPending}>
              <Save aria-hidden="true" />
              Back up now
            </Button>
          </>
        }
      />

      {info && !info.nightlyEnabled && (
        <Notice tone="warn">
          Nightly backups are off for every project. Turn them on in <StorageLink>Storage settings</StorageLink>.
        </Notice>
      )}
      {info && info.nightlyEnabled && !nightlyOn && (
        <Notice tone="warn">
          Nightly backups are off for this project.{' '}
          {info.storedCount > 0
            ? `Its ${plural(info.storedCount, 'existing backup')} ${info.storedCount === 1 ? 'is' : 'are'} kept until they expire${
                lastExpiry ? ` (the last one ${formatWhen(lastExpiry, now).split(', ')[0]})` : ''
              }. `
            : ''}
          Turn the switch on to back it up again tonight.
        </Notice>
      )}

      {job && !dialogOpen && jobRunning && (
        <Notice tone="info">
          <span className="flex items-center justify-between gap-3">
            <span>
              <b className="font-semibold text-strong">Restore running.</b>{' '}
              {job.mode === 'replace' ? `Replacing ${name} with a backup.` : `Restoring into ${job.targetName}.`} You can keep using this page.
            </span>
            <Button variant="ghost" size="sm" onClick={() => setDialogOpen(true)}>
              Show progress
            </Button>
          </span>
        </Notice>
      )}
      {job && !dialogOpen && job.status === 'failed' && (
        <Notice tone="danger">
          <span className="flex items-center justify-between gap-3">
            <span>The last restore failed.</span>
            <Button variant="ghost" size="sm" onClick={() => setDialogOpen(true)}>
              Show details
            </Button>
          </span>
        </Notice>
      )}

      <div className="grid grid-cols-4 gap-3">
        <StatCard
          label="Last backup"
          value={lastWhen ? lastWhen[0] : info ? 'None yet' : '—'}
          unit={lastWhen?.[1]}
          sub={
            last ? (
              <span className={last.status === 'failed' ? 'text-danger-soft' : last.status === 'succeeded' ? 'text-ok' : undefined}>
                {last.status === 'succeeded' ? `✓ ${formatBytes(last.sizeBytes)}, checked` : last.status === 'failed' ? '✕ Failed' : 'Running…'}
              </span>
            ) : undefined
          }
        />
        <StatCard
          label="Next backup"
          value={nextSplit ? nextSplit[0] : info ? 'Off' : '—'}
          unit={nextSplit?.[1]}
          sub={nextSplit ? <NextZone /> : info ? (info.nightlyEnabled ? 'Off for this project' : 'Off for every project') : undefined}
        />
        <StatCard label="Kept for" value={project.retentionDays} unit={project.retentionDays === 1 ? 'day' : 'days'} sub="The newest 3 are always kept" />
        <StatCard
          label="Backups stored"
          value={info ? info.storedCount : '—'}
          unit={info ? `· ${formatBytes(info.storedBytes)}` : undefined}
          sub={
            <Link to="/projects/$name/settings" params={{ name }} className="text-ok hover:underline">
              Change retention in Settings
            </Link>
          }
        />
      </div>

      {info?.storage === 'vps' && (
        <Notice tone="info">
          <span className="flex items-center justify-between gap-3">
            <span>Backups are only on this VPS.</span>
            <StorageLink>Set up Cloudflare R2</StorageLink>
          </span>
        </Notice>
      )}

      {backups.isPending ? (
        <p className="text-md text-muted">Loading backups…</p>
      ) : entries.length === 0 ? (
        <Panel className="px-4 py-6 text-center text-md text-muted">No backups yet. Back up now to make the first one.</Panel>
      ) : (
        <BackupsTable
          entries={entries}
          now={now}
          restoreDisabledReason={restoreBlocked ? 'A restore is already running' : undefined}
          onRestore={(b) => {
            if (restoreBlocked) return;
            setTarget(b);
            setStarted(null);
            setDialogOpen(true);
          }}
        />
      )}

      {dialogOpen && (target || job) && (
        <RestoreDialog
          key={target?.id ?? 'running'}
          backup={target}
          projectName={name}
          job={job}
          onStarted={setStarted}
          onClose={closeDialog}
          retentionDays={project.retentionDays}
          preBackup={job?.preBackupId != null ? entries.find((e) => e.id === job.preBackupId) : undefined}
        />
      )}
    </>
  );
}
