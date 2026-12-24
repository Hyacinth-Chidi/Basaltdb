import type { BackupStorageView, NightlySummary as Summary } from '@basalt/shared';
import { nightlyCard } from '../../lib/backups';
import { NO_VALUE, formatBytes, formatGb } from '../../lib/format';
import { StatCard } from '../ui';

const pad = (n: number): string => String(n).padStart(2, '0');
const clock = (iso: string): string => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** The three cards above the list (mockup 04 §3, §3b): last night, Basalt's own data (or the disk, on this VPS), the recovery list. */
export function NightlySummary({ summary, storage }: { summary: Summary | undefined; storage: BackupStorageView | undefined }) {
  if (!summary) {
    return (
      <div className="grid grid-cols-3 gap-3">
        <StatCard label="Last night" value={NO_VALUE} />
        <StatCard label="Basaltdb’s own data" value={NO_VALUE} />
        <StatCard label="Recovery list" value={NO_VALUE} />
      </div>
    );
  }
  const card = nightlyCard(summary);
  const counted = summary.nightlyEnabled && summary.slot !== null;
  const local = summary.storage === 'vps';
  const disk = storage?.local;
  const manifest = summary.manifestOk;

  return (
    <div className="grid grid-cols-3 gap-3">
      <StatCard
        label={summary.slot ? `Last night (${clock(summary.slot)})` : 'Last night'}
        value={counted ? `${summary.projectsOk} / ${summary.projectsTotal}` : card.value}
        unit={counted ? 'projects' : undefined}
        tone={card.tone === 'ok' ? 'ok' : card.tone === 'bad' ? 'warn' : 'default'}
        sub={card.note ?? undefined}
      />
      {local ? (
        <StatCard
          label="Disk used by backups"
          value={disk ? formatBytes(disk.backupBytes) : NO_VALUE}
          sub={disk ? `${formatGb(disk.freeBytes, { trimZero: true })} GB free · skips a backup below 15% free` : undefined}
        />
      ) : (
        <StatCard
          label="Basaltdb’s own data"
          value={summary.metaOk === null ? NO_VALUE : summary.metaOk ? '✓ Backed up' : '✕ Failed'}
          tone={summary.metaOk === true ? 'ok' : summary.metaOk === false ? 'warn' : 'default'}
          sub="Accounts, settings, encrypted passwords"
        />
      )}
      <StatCard
        label="Recovery list"
        value={manifest === null ? NO_VALUE : manifest ? `✓ Updated ${summary.manifestAt ? clock(summary.manifestAt) : ''}`.trim() : '✕ Failed'}
        tone={manifest === true ? 'ok' : manifest === false ? 'warn' : 'default'}
        sub={local ? 'On this VPS too, until R2 is set up' : 'Used to rebuild everything on a new VPS'}
      />
    </div>
  );
}
