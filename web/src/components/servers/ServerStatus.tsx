import type { ServerStatus as Status, ServerView } from '@basalt/shared';
import { StatusDot } from '../ui';
import { cx } from '../ui/cx';

const LOOK: Record<Status, { tone: 'ok' | 'warn' | 'danger' | 'off'; label: string; text: string }> = {
  online: { tone: 'ok', label: 'Online', text: 'text-text' },
  offline: { tone: 'danger', label: 'Offline', text: 'text-danger-soft' },
  'version-mismatch': { tone: 'warn', label: 'Wrong version', text: 'text-warn' },
  disabled: { tone: 'off', label: 'Turned off', text: 'text-muted' },
};

/** A server's status light and word, with the probe's explanation below when it isn't online. */
export function ServerStatus({ server }: { server: Pick<ServerView, 'status' | 'statusDetail'> }) {
  const look = LOOK[server.status];
  const showDetail = (server.status === 'offline' || server.status === 'version-mismatch') && server.statusDetail;
  return (
    <div className="min-w-0">
      <span className={cx('inline-flex items-center gap-2', look.text)}>
        <StatusDot tone={look.tone} />
        {look.label}
      </span>
      {showDetail && <div className="mt-0.5 max-w-[340px] text-xs whitespace-normal text-muted">{server.statusDetail}</div>}
    </div>
  );
}
