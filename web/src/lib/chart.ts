/** One reading: `x` in milliseconds since 1970. */
export interface ChartPoint { x: number; y: number }

/** Splits a line where samples are missing, so a chart shows a gap instead of a guess. */
export function segments<P extends ChartPoint>(points: readonly P[], step: number): P[][] {
  const out: P[][] = [];
  for (const p of points) {
    const run = out[out.length - 1];
    if (run && p.x - run[run.length - 1]!.x <= step * 1.5) run.push(p);
    else out.push([p]);
  }
  return out;
}

/** Round steps from 0 to at least `max`, about four of them. `base` 1024 for bytes, so the steps read as whole MB or GB. */
export function yTicks(max: number, base: 10 | 1024 = 10): number[] {
  const wanted = Math.max(max, base === 10 ? 4 : 4 * 1024) / 4;
  const unit = base ** Math.floor(Math.log(wanted) / Math.log(base) + 1e-9);
  const steps = base === 10 ? [1, 2, 5, 10] : [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
  const step = unit * steps.find((s) => s * unit >= wanted * 0.999)!;
  const ticks: number[] = [];
  for (let t = 0; ; t += step) {
    ticks.push(t);
    if (t >= max && ticks.length > 1) return ticks;
  }
}

/** The index of the point nearest to `x`, or -1 without points. */
export function nearest(points: readonly ChartPoint[], x: number): number {
  let best = -1;
  for (let i = 0; i < points.length; i++) {
    if (best === -1 || Math.abs(points[i]!.x - x) < Math.abs(points[best]!.x - x)) best = i;
  }
  return best;
}

/** Whole local hours (every `every` of them) between two times. */
export function hourTicks(from: number, to: number, every: number): number[] {
  const d = new Date(from);
  d.setMinutes(0, 0, 0);
  const out: number[] = [];
  for (; d.getTime() <= to; d.setHours(d.getHours() + 1)) {
    if (d.getTime() >= from && d.getHours() % every === 0) out.push(d.getTime());
  }
  return out;
}
