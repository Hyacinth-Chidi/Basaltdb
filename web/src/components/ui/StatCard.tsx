import type { ReactNode } from 'react';
import { Panel } from './Panel';
import { cx } from './cx';

type Tone = 'default' | 'ok' | 'warn';

interface StatCardProps {
  label: string;
  value: ReactNode;
  /** Small muted text after the value, e.g. "%" or "/ 8 GB". */
  unit?: ReactNode;
  /** 0–1. Draws the usage bar; omit (or null) for no bar. */
  progress?: number | null;
  sub?: ReactNode;
  tone?: Tone;
}

const VALUE_TONES: Record<Tone, string> = { default: 'text-strong', ok: 'text-ok', warn: 'text-warn' };
const BAR_TONES: Record<Tone, string> = { default: 'bg-accent', ok: 'bg-accent', warn: 'bg-warn' };

export function StatCard({ label, value, unit, progress, sub, tone = 'default' }: StatCardProps) {
  const percent = progress == null ? null : Math.round(Math.min(1, Math.max(0, progress)) * 100);
  return (
    <Panel className="px-3.5 py-3">
      <div className="mb-[3px] text-sm text-muted">{label}</div>
      <div className={cx('text-2xl font-[650] tabular-nums', VALUE_TONES[tone])}>
        {value}
        {/* "12%" hugs the value; "2.1 / 8 GB" is spaced, as in the mockup. */}
        {unit != null && <small className={cx('text-sm font-medium text-muted', unit !== '%' && 'ml-1')}>{unit}</small>}
      </div>
      {percent !== null && (
        <div
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="mt-[9px] h-[5px] overflow-hidden rounded-full bg-track"
        >
          <div className={cx('h-full rounded-full', BAR_TONES[tone])} style={{ width: `${percent}%` }} />
        </div>
      )}
      {sub != null && <div className="mt-[7px] text-xs text-muted">{sub}</div>}
    </Panel>
  );
}
