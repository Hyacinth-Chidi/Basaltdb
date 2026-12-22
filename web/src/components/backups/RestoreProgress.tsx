import type { BackupView, RestoreJobView } from '@basalt/shared';
import { formatTook, formatWhen, restoreSteps, type StepState } from '../../lib/backups';
import { formatBytes } from '../../lib/format';

const MARK_TONES: Record<StepState, string> = {
  done: 'bg-accent/12 text-ok',
  running: 'bg-warn/10 text-warn',
  failed: 'bg-danger-soft/10 text-danger-soft',
  pending: 'bg-track text-muted',
};

interface RestoreProgressProps {
  job: RestoreJobView;
  /** The source project's name. */
  projectName: string;
  /** The backup being restored (its time is shown in the result). */
  backup: BackupView;
  /** The safety backup a replace took first, once it is known. */
  preBackup?: BackupView;
  now?: Date;
}

/** Whether a failed replace stopped before the swap, so the live database was never touched. */
export function untouched(job: RestoreJobView): boolean {
  return job.mode === 'replace' && job.status === 'failed' && job.step !== 'swapping' && job.step !== 'done';
}

/** The dialog title while a job exists. */
export function progressTitle(job: RestoreJobView, projectName: string): string {
  if (job.status === 'failed') return 'Restore failed';
  if (job.status === 'succeeded') return 'Restore finished';
  return job.mode === 'replace' ? `Replacing ${projectName}` : 'Restoring into a new database';
}

/** The job's steps (✓, running, pending) and its result. */
export function RestoreProgress({ job, projectName, backup, preBackup, now = new Date() }: RestoreProgressProps) {
  const steps = restoreSteps(job.mode, job.step, job.status);
  const when = formatWhen(backup.startedAt, now);
  const subs: Array<string | null> =
    job.mode === 'replace'
      ? [
          preBackup && preBackup.status === 'succeeded' ? `${formatWhen(preBackup.startedAt, now)} · ${formatBytes(preBackup.sizeBytes)}` : null,
          job.status === 'running' && steps[1]?.state === 'running' ? `${formatTook(job.startedAt, null, now)}` : null,
          null,
        ]
      : [null, job.status === 'running' && steps[1]?.state === 'running' ? `${formatTook(job.startedAt, null, now)}` : null];

  return (
    <div className="flex flex-col gap-3.5">
      <ul className="flex flex-col gap-2">
        {steps.map((s, i) => (
          <li key={s.label} className="flex items-start gap-2.5 text-md text-text">
            <span
              aria-hidden="true"
              className={`grid size-[18px] shrink-0 place-items-center rounded-full text-[10.5px] font-bold ${MARK_TONES[s.state]}`}
            >
              {s.state === 'done' ? '✓' : s.state === 'failed' ? '✕' : i + 1}
            </span>
            <div className={s.state === 'pending' ? 'text-muted' : undefined}>
              {s.label}
              {s.state === 'running' && '…'}
              <span className="sr-only">
                {' '}
                ({s.state === 'done' ? 'done' : s.state === 'running' ? 'running' : s.state === 'failed' ? 'failed' : 'waiting'})
              </span>
              {subs[i] && <div className="text-xs text-muted">{subs[i]}</div>}
            </div>
          </li>
        ))}
      </ul>

      {job.status === 'succeeded' && (
        <div role="status" className="rounded-[9px] border border-accent/28 bg-accent/10 px-3 py-2.5 text-sm text-[#a7f3d0]">
          {job.mode === 'new' ? (
            <>
              ✓ Restored into <b className="font-semibold">{job.targetName}</b>. Your apps on {projectName} weren’t touched.
            </>
          ) : (
            <>
              ✓ Restored <b className="font-semibold">{projectName}</b> from {when}. The state from before is kept as a backup.
            </>
          )}
        </div>
      )}
      {job.status === 'failed' && (
        <div role="alert" className="rounded-[9px] border border-danger-soft/30 bg-danger-soft/10 px-3 py-2.5 text-sm text-danger-soft">
          <div>{job.error ?? 'The restore failed.'}</div>
          {untouched(job) && <div className="mt-1 font-semibold">Your database wasn’t changed.</div>}
        </div>
      )}
    </div>
  );
}
