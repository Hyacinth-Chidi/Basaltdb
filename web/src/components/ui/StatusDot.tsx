import { cx } from './cx';

type Tone = 'ok' | 'warn' | 'danger' | 'off';

const TONES: Record<Tone, string> = {
  ok: 'bg-accent ring-3 ring-accent/18',
  warn: 'bg-warn ring-3 ring-warn/18',
  danger: 'bg-danger-soft ring-3 ring-danger-soft/18',
  off: 'bg-off',
};

/** A 7 px status light. Decorative: always pair it with a text status. */
export function StatusDot({ tone }: { tone: Tone }) {
  return <span aria-hidden="true" className={cx('inline-block size-[7px] shrink-0 rounded-full', TONES[tone])} />;
}
