import type { BackupSchedule } from '@basalt/shared';
import { useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import { useSaveBackupSchedule } from '../../api/queries';
import { Button, Field, Input, Panel, Switch, toast } from '../ui';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function wholeDays(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1 && n <= 365 ? n : null;
}

/** The nightly run for the whole server (mockup 04 §3): the on/off switch, the time and the default retention. */
export function ScheduleForm({ schedule }: { schedule: BackupSchedule }) {
  const [enabled, setEnabled] = useState(schedule.enabled);
  const [time, setTime] = useState(schedule.time);
  const [days, setDays] = useState(String(schedule.defaultRetentionDays));
  const [error, setError] = useState<string | null>(null);
  const save = useSaveBackupSchedule();

  const timeOk = TIME.test(time);
  const daysN = wholeDays(days);
  const dirty = enabled !== schedule.enabled || time !== schedule.time || daysN !== schedule.defaultRetentionDays;

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (!timeOk || daysN === null || !dirty) return;
    setError(null);
    save.mutate(
      { enabled, time, defaultRetentionDays: daysN },
      { onSuccess: () => toast('Saved'), onError: (err) => setError(err instanceof ApiError ? err.message : 'Couldn’t save. Try again.') },
    );
  }

  return (
    <Panel className="px-4 py-3.5">
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold text-strong">Schedule</h2>
        <div className="flex items-start justify-between gap-3 rounded-[8px] border border-border px-3 py-2.5">
          <div>
            <div className="text-md font-[550] text-text">Nightly backups</div>
            <p className="mt-0.5 text-xs text-muted" id="nightly-hint">
              Off stops the nightly run for every project. Back up now, and the backups before a delete or a replace, still run.
            </p>
          </div>
          <div className="mt-0.5 shrink-0">
            <Switch label={<span className="sr-only">Nightly backups</span>} checked={enabled} onChange={setEnabled} />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <Field
            label="Back up every night at"
            hint={`${schedule.timeZone}, the VPS’s time zone`}
            error={timeOk ? undefined : 'Enter a time like 03:00.'}
          >
            <Input mono inputMode="numeric" placeholder="03:00" autoComplete="off" value={time} onChange={(e) => setTime(e.target.value)} />
          </Field>
          <Field label="Keep backups for (days)" hint="For new projects. Each can change its own" error={daysN === null ? 'Enter a whole number from 1 to 365.' : undefined}>
            <Input mono inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
        </div>
        <p className="-mt-1 text-xs text-muted">The newest 3 good backups of a project are always kept, however old.</p>
        {error !== null && (
          <p role="alert" className="text-md text-danger-soft">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" size="sm" disabled={!dirty || !timeOk || daysN === null} loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Panel>
  );
}
