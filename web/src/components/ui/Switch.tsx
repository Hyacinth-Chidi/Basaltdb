import type { ReactNode } from 'react';
import { cx } from './cx';

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
  id?: string;
}

/** A toggle button with `role="switch"`. Space and Enter toggle it (native button behaviour). */
export function Switch({ checked, onChange, label, disabled, id }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="inline-flex cursor-pointer items-center gap-2.5 text-base text-text select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-55"
    >
      <span
        aria-hidden="true"
        className={cx(
          'relative h-[18px] w-8 shrink-0 rounded-full border transition-colors duration-150',
          checked ? 'border-accent bg-accent' : 'border-input-border bg-track',
        )}
      >
        <span
          className={cx(
            'absolute top-[1px] size-3.5 rounded-full transition-[left,background-color] duration-150',
            checked ? 'left-[15px] bg-on-accent' : 'left-[1px] bg-muted',
          )}
        />
      </span>
      <span>{label}</span>
    </button>
  );
}
