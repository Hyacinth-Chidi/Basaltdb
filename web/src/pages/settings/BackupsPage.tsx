import type { BackupView, RestoreJobView } from '@basalt/shared';
import { useState } from 'react';
import { useBackupSchedule, useBackupStorage, useBackupSummary, useOtherBackups, useRestoreJob } from '../../api/queries';
import { BackupsTable } from '../../components/backups/BackupsTable';
import { NightlySummary } from '../../components/backups/NightlySummary';
import { Notice } from '../../components/backups/Notice';
import { RestoreDialog } from '../../components/backups/RestoreDialog';
import { ScheduleForm } from '../../components/backups/ScheduleForm';
import { StorageForm } from '../../components/backups/StorageForm';
import { Button, PageHeader, Panel } from '../../components/ui';
import { trackedJobId } from '../../lib/backups';

/** Backups of deleted projects and of Basalt's own data, with Load more (as in the activity log). */
function OtherBackups() {
  const other = useOtherBackups();
  const entries = other.data?.pages.flatMap((p) => p.entries) ?? [];
  const [target, setTarget] = useState<BackupView | null>(null);
  const [started, setStarted] = useState<RestoreJobView | null>(null);
  // The project no longer exists, so the job refreshes only the projects list (a null name).
  const jobQuery = useRestoreJob(trackedJobId(started, undefined), null);
  const job = jobQuery.data ?? started;
  const running = job?.status === 'running';
  const [open, setOpen] = useState(false);

  function close(): void {
    setOpen(false);
    // A running restore keeps going after the dialog is closed; a finished or never-started one is done with.
    if (!running) {
      setStarted(null);
      setTarget(null);
    }
  }

  return (
    <Panel className="overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-border px-3.5 py-2.5">
        <h2 className="text-lg font-semibold text-strong">Deleted projects and Basaltdb’s own data</h2>
        <p className="text-xs text-muted">A live project’s backups are on its own Backups page.</p>
      </div>
      {other.isError && !other.data ? (
        <p role="alert" className="px-4 py-3 text-md text-danger-soft">
          Couldn’t load these backups. {other.error?.message}
        </p>
      ) : other.isPending ? (
        <p className="px-4 py-3 text-md text-muted">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="px-4 py-6 text-center text-md text-muted">Nothing here yet. Backups of deleted projects and of Basaltdb’s own data show up here.</p>
      ) : (
        <>
          <div className="[&>div]:rounded-none [&>div]:border-0">
            <BackupsTable
              entries={entries}
              showProject
              restoreDisabledReason={running ? 'A restore is already running' : undefined}
              onRestore={(b) => {
                if (running) return;
                setStarted(null);
                setTarget(b);
                setOpen(true);
              }}
            />
          </div>
          {other.hasNextPage && (
            <div className="flex items-center gap-3 border-t border-border-soft px-4 py-3">
              <Button variant="secondary" loading={other.isFetchingNextPage} onClick={() => void other.fetchNextPage()}>
                Load more
              </Button>
              {other.isFetchNextPageError && (
                <p role="alert" className="text-xs text-danger-soft">
                  {other.error?.message}
                </p>
              )}
            </div>
          )}
        </>
      )}
      {job !== null && running && !open && (
        <div className="border-t border-border-soft px-3.5 py-2.5">
          <Notice tone="info">
            <span className="flex items-center justify-between gap-3">
              <span>
                <b className="font-semibold text-strong">Restore running.</b> Restoring into {job.targetName}. You can keep using this page.
              </span>
              <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
                Show progress
              </Button>
            </span>
          </Notice>
        </div>
      )}
      {open && (target !== null || job !== null) && (
        <RestoreDialog
          key={target?.id ?? 'running'}
          backup={target}
          projectName={target?.projectName ?? job?.targetName ?? ''}
          job={job}
          onStarted={setStarted}
          onClose={close}
        />
      )}
    </Panel>
  );
}

/** Settings → Backups (mockup 04 §3, §3b): where backups go, the nightly schedule, last night, and what has no project page any more. */
export function BackupsPage() {
  const storage = useBackupStorage();
  const schedule = useBackupSchedule();
  const summary = useBackupSummary();
  const local = storage.data?.mode === 'local';
  // The banner's "Set up Cloudflare R2" asks the form to switch to R2 (a counter, so asking twice works).
  const [r2Asked, setR2Asked] = useState(0);

  return (
    <>
      <PageHeader title="Backups" meta="Where every project’s backups go, and when they run" />
      {local && (
        <Notice tone="warn">
          <span className="flex items-center justify-between gap-3">
            <span>
              <b className="font-semibold text-[#fde68a]">Backups are only on this VPS.</b> They protect against mistakes, not against losing the
              server.
            </span>
            <button
              type="button"
              className="shrink-0 cursor-pointer font-medium text-ok hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              onClick={() => setR2Asked((n) => n + 1)}
            >
              Set up Cloudflare R2
            </button>
          </span>
        </Notice>
      )}
      <div className="grid grid-cols-[350px_minmax(0,1fr)] items-start gap-4">
        <div className="flex flex-col gap-3.5">
          <div id="where-backups-go" className="scroll-mt-4">
            {storage.data ? (
              <StorageForm view={storage.data} setupR2={r2Asked} />
            ) : storage.isError ? (
              <p role="alert" className="text-md text-danger-soft">
                Couldn’t load the storage settings.
              </p>
            ) : (
              <p className="text-md text-muted">Loading…</p>
            )}
          </div>
          {schedule.data ? (
            <ScheduleForm schedule={schedule.data} />
          ) : schedule.isError ? (
            <p role="alert" className="text-md text-danger-soft">
              Couldn’t load the schedule.
            </p>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-3.5">
          <NightlySummary summary={summary.data} storage={storage.data} />
          <OtherBackups />
        </div>
      </div>
    </>
  );
}
