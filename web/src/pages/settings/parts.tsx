import type { ReactNode } from 'react';
import { Panel } from '../../components/ui';

export function Section({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <Panel>
      <h2 id={id} className="scroll-mt-4 border-b border-border px-4 py-2.5 text-lg font-semibold text-strong">
        {title}
      </h2>
      {children}
    </Panel>
  );
}

/** One line of a section: what it is on the left, its value or action on the right. */
export function Row({ label, description, children }: { label: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-border-soft px-4 py-3 last:border-b-0">
      <div className="min-w-0">
        <div className="font-[550] text-strong">{label}</div>
        {description != null && <div className="mt-0.5 text-md text-muted">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Inline code in running text: mono, in the code-key green of the mockups' hints. */
export function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[0.95em] text-code-key">{children}</code>;
}

/** The message of a failed request, for showing inline. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}
