import type { BackupKind, BackupView } from '@basalt/shared';
import { Download, LoaderCircle } from 'lucide-react';
import { formatTook, formatWhen, kindLabel } from '../../lib/backups';
import { NO_VALUE, formatBytes } from '../../lib/format';
import { Panel } from '../ui';

const HEAD = 'py-2.5 text-left text-2xs font-semibold tracking-[0.06em] text-faint uppercase';
const CELL = 'py-2.5 align-top';
const KIND_TONES: Record<BackupKind, string> = {
  scheduled: 'border-border text-muted',
  meta: 'border-border text-muted',
  manual: 'border-[#93c5fd]/25 text-[#93c5fd]',
  'pre-restore': 'border-warn/25 text-warn',
  'pre-delete': 'border-danger-soft/25 text-danger-soft',
};
const ACTION = 'cursor-pointer text-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

function StatusCell({ b }: { b: BackupView }) {
  if (b.status === 'running') {
    return (
      <span className="inline-flex items-center gap-1.5 text-warn">
        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        Backing up…
      </span>
    );
  }
  if (b.status === 'failed') {
    return (
      <>
        <span className="font-bold text-danger-soft">✕ Failed</span>
        {b.error && <div className="mt-0.5 max-w-[420px] text-xs whitespace-normal text-danger-soft">{b.error}</div>}
      </>
    );
  }
  return (
    <span className="text-ok">
      ✓ Done
      {b.attempt > 1 && <span className="ml-1.5 text-xs text-muted">retry</span>}
    </span>
  );
}

interface BackupsTableProps {
  entries: BackupView[];
  /** Adds the Project column (the Settings → Backups list of deleted projects and Basalt's own data). */
  showProject?: boolean;
  /** Called by a row's "Restore…". Rows show no Restore link without it. */
  onRestore?: (backup: BackupView) => void;
  /** When set, Restore… is disabled and this explains why (e.g. a restore is already running). */
  restoreDisabledReason?: string;
  now?: Date;
}

/** Backups, newest first (mockup 04 §1). Shared by the project page and Settings → Backups. */
export function BackupsTable({ entries, showProject = false, onRestore, restoreDisabledReason, now = new Date() }: BackupsTableProps) {
  // A deleted project's delete date: when its "Before delete" backup was taken (the newest, if there are several).
  const deletedOn = new Map<string, string>();
  for (const b of entries) {
    if (b.kind === 'pre-delete' && b.projectName !== null && (deletedOn.get(b.projectName) ?? '') < b.startedAt) deletedOn.set(b.projectName, b.startedAt);
  }
  // The Settings list sits in a narrower column, so its cells are tighter.
  const HEAD_P = `${HEAD} ${showProject ? 'px-2.5' : 'px-3.5'}`;
  const CELL_P = `${CELL} ${showProject ? 'px-2.5' : 'px-3.5'}`;
  const day = (iso: string): string => formatWhen(iso, now).split(', ')[0]!;
  return (
    <Panel className="overflow-x-auto">
      <table className="w-full border-collapse text-md">
        <thead>
          <tr className="border-b border-border">
            <th className={HEAD_P}>When</th>
            {showProject && <th className={HEAD_P}>Project</th>}
            <th className={HEAD_P}>Kind</th>
            <th className={HEAD_P}>Size</th>
            {!showProject && <th className={HEAD_P}>Took</th>}
            <th className={HEAD_P}>Status</th>
            <th className={HEAD_P}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {entries.map((b) => (
            <tr key={b.id} className="border-b border-border-soft last:border-b-0">
              <td className={`${CELL_P} whitespace-nowrap text-strong`}>{formatWhen(b.startedAt, now)}</td>
              {showProject && (
                <td className={`${CELL_P} ${b.projectName === null ? 'text-muted' : 'font-semibold text-strong'}`}>
                  <span className="whitespace-nowrap">{b.projectName ?? 'Basaltdb’s own data'}</span>
                  {b.projectDeleted && (
                    <span className="ml-1.5 whitespace-nowrap rounded-[6px] border border-border px-[7px] py-px text-2xs font-[550] text-muted">
                      {b.projectName !== null && deletedOn.has(b.projectName) ? `deleted ${day(deletedOn.get(b.projectName)!)}` : 'deleted'}
                    </span>
                  )}
                  {b.projectDeleted && b.expiresAt !== null && <div className="mt-0.5 text-xs font-normal text-muted">Kept until {day(b.expiresAt)}</div>}
                </td>
              )}
              <td className={CELL_P}>
                <span className={`inline-flex rounded-[6px] border px-[7px] py-px text-2xs font-[550] ${KIND_TONES[b.kind]}`}>
                  {b.kind === 'meta' ? 'Nightly' : kindLabel(b.kind)}
                </span>
              </td>
              <td className={`${CELL_P} whitespace-nowrap text-muted tabular-nums`}>{b.sizeBytes === null ? NO_VALUE : formatBytes(b.sizeBytes)}</td>
              {!showProject && <td className={`${CELL_P} text-muted tabular-nums`}>{formatTook(b.startedAt, b.finishedAt, now)}</td>}
              <td className={CELL_P}>
                <StatusCell b={b} />
              </td>
              <td className={`${CELL_P} text-right whitespace-nowrap`}>
                {b.storage === 'previous' ? (
                  <span className="text-sm text-muted">In previous storage</span>
                ) : (
                  <span className="inline-flex items-center gap-3.5">
                    {b.downloadable && (
                      <a href={`/api/backups/${b.id}/download`} className={`${ACTION} inline-flex items-center gap-1 text-muted hover:text-strong`}>
                        <Download className="size-[13px]" aria-hidden="true" />
                        Download
                        <span className="sr-only"> backup from {formatWhen(b.startedAt, now)}</span>
                      </a>
                    )}
                    {b.restorable && onRestore && (
                      <button
                        type="button"
                        onClick={() => onRestore(b)}
                        disabled={restoreDisabledReason !== undefined}
                        title={restoreDisabledReason}
                        aria-description={restoreDisabledReason}
                        className={`${ACTION} text-ok disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:no-underline`}
                      >
                        {showProject && b.projectDeleted ? 'Restore as new…' : 'Restore…'}
                        <span className="sr-only"> backup from {formatWhen(b.startedAt, now)}</span>
                      </button>
                    )}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}
