import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { nearest, segments, type ChartPoint } from '../../lib/chart';

const HEIGHT = 190;
const TOP = 12;
const BOTTOM = 24;
const LEFT = 52;
const RIGHT = 14;

interface AreaChartProps {
  /** What is drawn, for screen readers: "Connections, last 24 hours". */
  label: string;
  points: ChartPoint[];
  from: number;
  to: number;
  /** The time between two samples; a longer pause is a gap in the line. */
  step: number;
  yTicks: number[];
  xTicks: Array<{ at: number; label: string }>;
  formatY(value: number): string;
  /** The reading under the pointer, in words: when, and what. */
  reading(index: number): { when: string; value: string; note?: string };
  /** A line the values shouldn't reach. */
  limit?: { value: number; label: string };
}

/** One measure over time, as plain SVG. The pointer or the arrow keys read a value; the numbers are also in the page's table view. */
export function AreaChart({ label, points, from, to, step, yTicks, xTicks, formatY, reading, limit }: AreaChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [at, setAt] = useState<number | null>(null);
  const clip = useId();

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const watch = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const yMax = yTicks[yTicks.length - 1]!;
  const right = Math.max(LEFT + 1, width - RIGHT);
  const floor = HEIGHT - BOTTOM;
  const px = (x: number) => LEFT + ((x - from) / (to - from)) * (right - LEFT);
  const py = (y: number) => floor - (y / yMax) * (floor - TOP);

  const index = at === null ? null : Math.min(at, points.length - 1);
  const read = index === null || index < 0 ? null : { point: points[index]!, ...reading(index) };
  const last = points.length - 1;

  function onPointer(e: PointerEvent<HTMLDivElement>): void {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const i = nearest(points, from + ((x - LEFT) / (right - LEFT)) * (to - from));
    setAt(i === -1 ? null : i);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (last < 0) return;
    const now = index ?? last;
    const next = e.key === 'ArrowLeft' ? now - 1 : e.key === 'ArrowRight' ? now + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? last : null;
    if (e.key === 'Escape') setAt(null);
    if (next === null) return;
    e.preventDefault();
    setAt(Math.min(last, Math.max(0, next)));
  }

  return (
    <div
      ref={box}
      role="slider"
      tabIndex={0}
      aria-label={`${label}. Use the arrow keys to read the values.`}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, last)}
      aria-valuenow={Math.max(0, index ?? last)}
      aria-valuetext={((r) => (r === null ? 'No samples yet' : `${r.when}: ${r.value}`))(last < 0 ? null : reading(Math.max(0, index ?? last)))}
      onPointerMove={onPointer}
      onPointerLeave={() => setAt(null)}
      onFocus={(e) => { if (last >= 0 && e.currentTarget.matches(':focus-visible')) setAt((i) => i ?? last); }}
      onBlur={() => setAt(null)}
      onKeyDown={onKeyDown}
      className="relative w-full rounded-[6px] focus-visible:outline-2 focus-visible:outline-accent"
      style={{ height: HEIGHT }}
    >
      {width > 0 && (
        <svg width={width} height={HEIGHT} aria-hidden="true" className="block">
          <clipPath id={clip}>
            <rect x={LEFT} y={0} width={right - LEFT} height={HEIGHT} />
          </clipPath>
          {yTicks.map((t) => (
            <g key={t}>
              <line x1={LEFT} x2={right} y1={py(t)} y2={py(t)} className={t === 0 ? 'stroke-border' : 'stroke-border-soft'} strokeWidth={1} shapeRendering="crispEdges" />
              <text x={LEFT - 8} y={py(t) + 3.5} textAnchor="end" className="fill-muted text-2xs tabular-nums">
                {formatY(t)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t.at} x={px(t.at)} y={HEIGHT - 7} textAnchor={px(t.at) > right - 18 ? 'end' : px(t.at) < LEFT + 18 ? 'start' : 'middle'} className="fill-muted text-2xs tabular-nums">
              {t.label}
            </text>
          ))}
          <g clipPath={`url(#${clip})`}>
            {segments(points, step).map((run) => {
              const line = run.map((p, i) => `${i === 0 ? 'M' : 'L'}${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join('');
              return run.length === 1 ? (
                <circle key={run[0]!.x} cx={px(run[0]!.x)} cy={py(run[0]!.y)} r={2} className="fill-chart" />
              ) : (
                <g key={run[0]!.x}>
                  <path d={`${line}L${px(run[run.length - 1]!.x).toFixed(1)},${floor}L${px(run[0]!.x).toFixed(1)},${floor}Z`} className="fill-chart/10" />
                  <path d={line} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className="stroke-chart" />
                </g>
              );
            })}
          </g>
          {limit && limit.value <= yMax && (
            <g>
              <line x1={LEFT} x2={right} y1={py(limit.value)} y2={py(limit.value)} strokeWidth={1.5} strokeDasharray="5 4" className="stroke-muted" />
              <text x={LEFT + 6} y={py(limit.value) + 13} className="fill-muted text-2xs">
                {limit.label}
              </text>
            </g>
          )}
          {read === null && last >= 0 && <circle cx={px(points[last]!.x)} cy={py(points[last]!.y)} r={4} strokeWidth={2} className="fill-chart stroke-panel" />}
          {read !== null && (
            <g>
              <line x1={px(read.point.x)} x2={px(read.point.x)} y1={TOP} y2={floor} strokeWidth={1} className="stroke-muted" />
              <circle cx={px(read.point.x)} cy={py(read.point.y)} r={4.5} strokeWidth={2} className="fill-chart stroke-panel" />
            </g>
          )}
        </svg>
      )}
      {width > 0 && last < 0 && (
        <p className="absolute inset-0 grid place-items-center text-md text-muted" style={{ paddingLeft: LEFT, paddingBottom: BOTTOM }}>
          No samples yet. The first arrives within a minute.
        </p>
      )}
      {read !== null && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-control border border-input-border bg-raise px-2.5 py-1.5 text-sm whitespace-nowrap shadow-lg"
          style={px(read.point.x) > (LEFT + right) / 2 ? { right: width - px(read.point.x) + 10 } : { left: px(read.point.x) + 10 }}
        >
          <div className="font-semibold text-strong tabular-nums">{read.value}</div>
          {read.note !== undefined && <div className="text-xs text-text tabular-nums">{read.note}</div>}
          <div className="text-xs text-muted tabular-nums">{read.when}</div>
        </div>
      )}
    </div>
  );
}
