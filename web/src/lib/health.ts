import { NO_VALUE } from './format';

const DAY_MS = 24 * 60 * 60 * 1000;

/** True for the first 24 hours after a project was created. */
export function isNew(createdAt: string, now: Date = new Date()): boolean {
  return now.getTime() - new Date(createdAt).getTime() < DAY_MS;
}

/** "3 / 40"; "— / 40" while the current count is unknown. */
export function formatConnections(current: number | null, limit: number): string {
  return `${current === null ? NO_VALUE : current} / ${limit}`;
}
