/**
 * The nightly slot in the VPS's local time (the process's `TZ`). Pure: every function takes the current time.
 */

const MINUTE_MS = 60_000;
/** Enough minutes to walk across any DST gap (they are an hour, or less). */
const MAX_WALK_MINUTES = 3 * 60;

/** 'HH:MM', 00:00 to 23:59, two digits each; anything else is null. */
export function parseHhmm(s: string): { h: number; m: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return match ? { h: Number(match[1]), m: Number(match[2]) } : null;
}

function mustParse(hhmm: string): { h: number; m: number } {
  const t = parseHhmm(hhmm);
  if (!t) throw new Error(`The backup time must be HH:MM between 00:00 and 23:59, not ${JSON.stringify(hhmm)}`);
  return t;
}

/** Orders local wall-clock readings: year, month, day, then minute of the day. */
function wallKey(y: number, mo: number, d: number, h: number, m: number): number {
  return ((y * 12 + mo) * 32 + d) * 1440 + h * 60 + m;
}

const wallOf = (t: number): number => {
  const d = new Date(t);
  return wallKey(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
};

/**
 * HH:MM local time on the local calendar day `dayOffset` days from `base`'s. When the clocks skip that time (a DST
 * gap), it is the first instant after the gap. When they show it twice (the clocks go back), it is the first.
 */
function slotOn(base: Date, dayOffset: number, t: { h: number; m: number }): Date {
  // Noon never falls in a DST change, so this lands on the intended calendar day.
  const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, 12);
  const y = day.getFullYear();
  const mo = day.getMonth();
  const d = day.getDate();
  const want = wallKey(y, mo, d, t.h, t.m);
  let at = new Date(y, mo, d, t.h, t.m).getTime();
  // Date resolves a skipped time to an instant just past the gap (by the offset in force before it), so walk back to
  // where the gap ends; the first loop only matters for an engine that resolves it before the gap instead.
  for (let i = 0; i < MAX_WALK_MINUTES && wallOf(at) < want; i++) at += MINUTE_MS;
  for (let i = 0; i < MAX_WALK_MINUTES && wallOf(at - MINUTE_MS) >= want; i++) at -= MINUTE_MS;
  return new Date(at);
}

/** The first local HH:MM strictly after `from`; on a DST gap, the first valid instant after it. */
export function nextRun(from: Date, hhmm: string): Date {
  const t = mustParse(hhmm);
  const today = slotOn(from, 0, t);
  return today.getTime() > from.getTime() ? today : slotOn(from, 1, t);
}

/** The most recent local HH:MM at or before `now` (the same instants nextRun gives). */
export function lastSlot(now: Date, hhmm: string): Date {
  const t = mustParse(hhmm);
  const today = slotOn(now, 0, t);
  return today.getTime() <= now.getTime() ? today : slotOn(now, -1, t);
}
