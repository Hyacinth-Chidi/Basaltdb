import { useSyncExternalStore } from 'react';
import { getToasts, subscribeToasts } from './toast';

/** Renders the messages sent with `toast()`. Mount once, at the root. */
export function Toaster() {
  const toasts = useSyncExternalStore(subscribeToasts, getToasts);
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed right-5 bottom-5 z-50 flex flex-col items-end gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className="animate-toast-in rounded-control border border-input-border bg-track px-3.5 py-2 text-md font-medium text-strong shadow-[0_12px_32px_rgba(0,0,0,.45)]"
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
