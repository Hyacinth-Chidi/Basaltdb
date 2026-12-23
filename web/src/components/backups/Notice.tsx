import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

const TONES = {
  warn: 'border-warn/28 bg-warn/10 text-[#f5d68a]',
  danger: 'border-danger-soft/30 bg-danger-soft/10 text-danger-soft',
  ok: 'border-accent/28 bg-accent/10 text-[#a7f3d0]',
  info: 'border-border bg-panel text-text',
};

/** A boxed message: warn (amber, with an icon), danger, ok or info. Danger is announced as an alert. */
export function Notice({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={`flex items-center gap-2.5 rounded-[9px] border px-3 py-2.5 text-md ${TONES[tone]}`}>
      {tone === 'warn' && <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
