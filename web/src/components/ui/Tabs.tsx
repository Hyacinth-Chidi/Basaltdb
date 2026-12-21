import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';

interface TabsProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  tabs: ReadonlyArray<{ value: T; label: ReactNode }>;
  /** The panel content for the selected tab. */
  children: ReactNode;
  'aria-label': string;
}

/** WAI-ARIA tabs: arrow keys, Home and End move between tabs (automatic activation). */
export function Tabs<T extends string>({ value, onChange, tabs, children, 'aria-label': ariaLabel }: TabsProps<T>) {
  const base = useId();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabId = (v: string) => `${base}-tab-${v}`;
  const panelId = (v: string) => `${base}-panel-${v}`;

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const index = tabs.findIndex((t) => t.value === value);
    let next = -1;
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    onChange(tabs[next]!.value);
    refs.current[next]?.focus();
  }

  return (
    <div>
      <div role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown} className="mb-2 flex gap-0.5 border-b border-border">
        {tabs.map((t, i) => {
          const selected = t.value === value;
          return (
            <button
              key={t.value}
              ref={(el) => {
                refs.current[i] = el;
              }}
              id={tabId(t.value)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId(t.value)}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(t.value)}
              className={cx(
                '-mb-px cursor-pointer border-b-2 px-2.5 py-1.5 text-sm transition-colors duration-150',
                'focus-visible:outline-2 focus-visible:outline-accent',
                selected ? 'border-accent font-[550] text-strong' : 'border-transparent text-muted hover:text-text',
              )}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={panelId(value)} aria-labelledby={tabId(value)} tabIndex={0} className="outline-hidden focus-visible:outline-2 focus-visible:outline-accent">
        {children}
      </div>
    </div>
  );
}
