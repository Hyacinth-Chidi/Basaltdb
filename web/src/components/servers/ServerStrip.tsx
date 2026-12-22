import { useBackupSummary, useServers, useVpsStats } from '../../api/queries';
import { NO_VALUE, formatGb, formatPercent, usageRatio } from '../../lib/format';
import { nightlyCard } from '../../lib/backups';
import { countServers } from '../../lib/servers';
import { StatCard } from '../ui';

/** "2.1 / 8 GB" as a StatCard value and unit, or a dash when the sample is missing. */
function usage(used: number | null, total: number | null): { value: string; unit?: string; progress: number | null } {
  if (used === null || total === null) return { value: NO_VALUE, progress: null };
  return { value: formatGb(used), unit: `/ ${formatGb(total, { trimZero: true })} GB`, progress: usageRatio(used, total) };
}

const NIGHTLY_TONES = { ok: 'ok', bad: 'warn', muted: 'default' } as const;

/** The Projects page's fourth card (mockup 02 §2): how last night's backups went. */
function NightlyBackupsCard() {
  const summary = useBackupSummary().data;
  if (!summary) return <StatCard label="Last night’s backups" value={NO_VALUE} />;
  const card = nightlyCard(summary);
  return <StatCard label="Last night’s backups" value={card.value} tone={NIGHTLY_TONES[card.tone]} sub={card.note ?? undefined} />;
}

/**
 * The server strip (mockup 02 §2): VPS CPU, memory and disk, then a fourth card: how many Postgres servers are
 * online (Server health), or how last night's backups went (Projects).
 */
export function ServerStrip({ fourth = 'servers' }: { fourth?: 'servers' | 'backups' }) {
  const vps = useVpsStats().data;
  const servers = useServers().data;

  const cpu = vps?.cpuPercent ?? null;
  const memory = usage(vps?.memUsedBytes ?? null, vps?.memTotalBytes ?? null);
  const disk = usage(vps?.diskUsedBytes ?? null, vps?.diskTotalBytes ?? null);
  const counts = servers ? countServers(servers) : null;

  return (
    <section aria-label="Server" className="grid grid-cols-4 gap-3">
      <StatCard
        label="CPU"
        value={formatPercent(cpu)}
        unit={cpu === null ? undefined : '%'}
        progress={cpu === null ? null : cpu / 100}
      />
      <StatCard label="Memory" {...memory} />
      <StatCard label="Disk" {...disk} />
      {fourth === 'backups' ? (
        <NightlyBackupsCard />
      ) : (
        <StatCard
          label="Postgres servers"
          value={counts ? `${counts.online} / ${counts.enabled}` : NO_VALUE}
          unit={counts ? 'online' : undefined}
          tone={counts === null ? 'default' : counts.online === counts.enabled && counts.enabled > 0 ? 'ok' : 'warn'}
        />
      )}
    </section>
  );
}
