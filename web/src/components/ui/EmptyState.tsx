import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Panel } from './Panel';

interface EmptyStateProps {
  icon: LucideIcon;
  title: ReactNode;
  body: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, body, action }: EmptyStateProps) {
  return (
    <Panel className="flex flex-col items-center px-6 py-12 text-center">
      <div className="mb-3.5 grid size-[38px] place-items-center rounded-panel bg-accent/12 text-ok">
        <Icon className="size-[19px]" strokeWidth={2} aria-hidden="true" />
      </div>
      {/* Not a heading: page tests look up the page title by role and must not match this too. */}
      <div className="text-lg font-semibold text-strong">{title}</div>
      <div className="mt-1 max-w-[420px] text-md text-balance text-muted">{body}</div>
      {action != null && <div className="mt-[18px]">{action}</div>}
    </Panel>
  );
}
