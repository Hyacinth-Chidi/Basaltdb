import type { ReactNode } from 'react';
import { cx } from './cx';

type Tone = 'neutral' | 'ok' | 'warn' | 'danger';

const TONES: Record<Tone, string> = {
  neutral: 'border-border text-muted',
  ok: 'border-transparent bg-accent/12 text-ok',
  warn: 'border-transparent bg-warn/10 text-warn',
  danger: 'border-transparent bg-danger-soft/10 text-danger-soft',
};

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-[5px] whitespace-nowrap rounded-[6px] border px-[7px] py-px text-2xs font-[550]',
        TONES[tone],
      )}
    >
      {children}
    </span>
  );
}
