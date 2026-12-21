import type { ProjectHealth } from '@basalt/shared';
import { healthLabel } from '../../lib/health';
import { StatusDot } from '../ui';
import { cx } from '../ui/cx';

const TONES: Record<ProjectHealth, 'ok' | 'warn' | 'danger'> = { healthy: 'ok', warning: 'warn', unreachable: 'danger' };
const PILL: Record<ProjectHealth, string> = {
  healthy: 'bg-accent/12 text-ok',
  warning: 'bg-warn/10 text-warn',
  unreachable: 'bg-danger-soft/10 text-danger-soft',
};

/** A project's health light. The word is for screen readers unless `labelled` (the Overview header's pill). */
export function HealthPill({ health, labelled = false }: { health: ProjectHealth; labelled?: boolean }) {
  const label = healthLabel(health);
  if (labelled) {
    return (
      <span className={cx('inline-flex items-center gap-1.5 rounded-full px-[9px] py-0.5 text-xs font-semibold', PILL[health])}>
        <StatusDot tone={TONES[health]} />
        {label}
      </span>
    );
  }
  return (
    <span title={label} className="inline-flex items-center">
      <StatusDot tone={TONES[health]} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
