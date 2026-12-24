import type { ProjectHealth } from '@basalt/shared';
import { NO_VALUE } from './format';

const DAY_MS = 24 * 60 * 60 * 1000;

/** True for the first 24 hours after a project was created. */
export function isNew(createdAt: string, now: Date = new Date()): boolean {
  return now.getTime() - new Date(createdAt).getTime() < DAY_MS;
}

/** "3 / 40"; "— / 40" while the current count is unknown; "3" where there is no limit (an adopted project's). */
export function formatProjectConnections(current: number | null, limit: number): string {
  if (limit < 0) return current === null ? NO_VALUE : String(current);
  return `${current === null ? NO_VALUE : current} / ${limit}`;
}

const HEALTH_LABELS: Record<ProjectHealth, string> = { healthy: 'Healthy', warning: 'Warning', unreachable: 'Unreachable' };

/** The word for a health state (screen readers, tooltips, the Overview pill). */
export function healthLabel(health: ProjectHealth): string {
  return HEALTH_LABELS[health];
}
