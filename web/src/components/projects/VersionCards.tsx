import type { ServerStatus, VersionOption } from '@basalt/shared';
import { plural } from '../../lib/format';
import { cx } from '../ui/cx';

const OFFLINE_LABEL: Record<Exclude<ServerStatus, 'online'>, string> = {
  offline: 'Offline',
  'version-mismatch': 'Wrong version',
  disabled: 'Turned off',
};

interface VersionCardsProps {
  versions: VersionOption[];
  value: number | null;
  onChange: (majorVersion: number) => void;
}

/** The Postgres version picker (mockup 03): one card per server; offline servers are disabled. */
export function VersionCards({ versions, value, onChange }: VersionCardsProps) {
  return (
    <div role="radiogroup" aria-label="Postgres version" className="grid grid-cols-3 gap-2">
      {versions.map((v) => {
        const online = v.status === 'online';
        const selected = online && v.majorVersion === value;
        return (
          <button
            key={v.majorVersion}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={!online}
            onClick={() => onChange(v.majorVersion)}
            className={cx(
              'relative cursor-pointer rounded-[10px] border px-3 py-2.5 text-left transition-colors duration-150',
              'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
              'disabled:cursor-not-allowed disabled:opacity-55',
              selected ? 'border-accent bg-accent/6 shadow-[0_0_0_3px_rgba(52,211,153,0.12)]' : 'border-input-border bg-modal-foot',
            )}
          >
            {v.tag !== null && (
              <span
                className={cx(
                  'absolute top-[9px] right-[9px] rounded-[5px] px-1.5 py-px text-2xs font-[650]',
                  v.tag === 'recommended' ? 'bg-accent/12 text-ok' : 'bg-warn/10 text-warn',
                )}
              >
                {v.tag === 'recommended' ? 'Recommended' : 'Newest'}
              </span>
            )}
            <div className="text-[18px] font-bold text-strong">{v.majorVersion}</div>
            <div className="mt-0.5 text-xs text-muted">
              {online ? plural(v.projectCount, 'project') : OFFLINE_LABEL[v.status as Exclude<ServerStatus, 'online'>]}
            </div>
          </button>
        );
      })}
    </div>
  );
}
