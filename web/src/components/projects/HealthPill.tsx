import type { ProjectHealth } from '@basalt/shared';
import { StatusDot } from '../ui';

const LOOK: Record<ProjectHealth, { tone: 'ok' | 'warn' | 'danger'; label: string }> = {
  healthy: { tone: 'ok', label: 'Healthy' },
  warning: { tone: 'warn', label: 'Needs attention' },
  unreachable: { tone: 'danger', label: 'Unreachable' },
};

/** A project's health light; the word is for screen readers (the dot alone is decorative). */
export function HealthPill({ health }: { health: ProjectHealth }) {
  const look = LOOK[health];
  return (
    <span title={look.label} className="inline-flex items-center">
      <StatusDot tone={look.tone} />
      <span className="sr-only">{look.label}</span>
    </span>
  );
}
