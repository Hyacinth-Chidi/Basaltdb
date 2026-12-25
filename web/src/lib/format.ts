/** Shown wherever a number isn't known (yet): the server is offline, a sample failed, the data is loading. */
export const NO_VALUE = '—';

/** Bytes per GB. Binary (GiB), so the numbers match what `free -h` and `df -h` show on the VPS. */
const BYTES_PER_GB = 1024 ** 3;

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A whole percent without the sign: 12.4 → "12". */
export function formatPercent(value: number | null): string {
  return value === null ? NO_VALUE : String(Math.round(value));
}

/**
 * Bytes as GB with one decimal: "2.1". `trimZero` drops a trailing ".0" ("8" instead of "8.0"),
 * for totals, which don't change while the used value next to them does.
 */
export function formatGb(bytes: number | null, { trimZero = false }: { trimZero?: boolean } = {}): string {
  if (bytes === null) return NO_VALUE;
  const text = (bytes / BYTES_PER_GB).toFixed(1);
  return trimZero ? text.replace(/\.0$/, '') : text;
}

/** used / total for a usage bar (0–1), or null when it can't be computed. */
export function usageRatio(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  return used / total;
}

/** The two largest units, rounded down: "3 d 4 h", "5 h 12 m", "4 m", "< 1 m". A zero second unit is dropped. */
export function formatUptime(seconds: number | null): string {
  if (seconds === null) return NO_VALUE;
  const days = Math.floor(seconds / DAY);
  const hours = Math.floor((seconds % DAY) / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  const pair = (big: number, bigUnit: string, small: number, smallUnit: string): string =>
    small === 0 ? `${big} ${bigUnit}` : `${big} ${bigUnit} ${small} ${smallUnit}`;
  if (days > 0) return pair(days, 'd', hours, 'h');
  if (hours > 0) return pair(hours, 'h', minutes, 'm');
  if (minutes > 0) return `${minutes} m`;
  return '< 1 m';
}

/** "6 / 100" connections, or a dash when either number is unknown. */
export function formatConnections(current: number | null, max: number | null): string {
  return current === null || max === null ? NO_VALUE : `${current} / ${max}`;
}

/** "1 other session", "2 other sessions": adds an "s" to the noun unless the count is exactly one. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Up to two capital letters for the avatar, from what is before the @: "owner@example.com" → "OW", "john.doe@example.com" → "JD". */
export function initials(email: string | null): string {
  if (!email) return '';
  const parts = email.split('@')[0]!.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters = parts.length >= 2 ? `${parts[0]![0]}${parts[1]![0]}` : (parts[0] ?? '').slice(0, 2);
  return letters.toUpperCase();
}

/** Bytes in the unit that reads best, binary like `formatGb`: "7 MB", "142 MB", "1.1 GB". */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return NO_VALUE;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  const text = value >= 10 || i === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[i]}`;
}

/** A calendar date for headers: "Nov 2, 2026". */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined) return NO_VALUE;
  if (Array.isArray(value)) return value.map(formatDetailValue).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** An audit entry's detail as compact text: `via: copy`, `fields: a, b`, several pairs split by " · ". */
export function formatAuditDetail(detail: Record<string, unknown> | null): string {
  if (detail === null) return '';
  return Object.entries(detail)
    .map(([key, value]) => `${key}: ${formatDetailValue(value)}`)
    .join(' · ');
}

/** A date and time for the audit log: "Nov 2, 2026, 2:05 PM". */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
