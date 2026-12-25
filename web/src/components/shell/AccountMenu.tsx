import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ChevronDown, LogOut } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { setCsrfToken } from '../../api/client';
import { useSessionInfo } from '../../api/queries';
import { performLogout, resumeAfterLogout } from '../../auth/logout';
import { initials } from '../../lib/format';
import { toast } from '../ui';

/** The sidebar's account row and the menu it opens upward (ARIA menu-button pattern). */
export function AccountMenu() {
  const session = useSessionInfo().data;
  const email = session?.email ?? null;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const logout = useMutation({
    // Pauses and cancels the polls first, so none reaches the server after the session is gone.
    mutationFn: () => performLogout(queryClient),
    onSuccess: async () => {
      setCsrfToken(null);
      try {
        // The gate reads the cached session, so refresh it before navigating or it would bounce us back.
        await queryClient.invalidateQueries({ queryKey: ['session'] });
        await navigate({ to: '/login' });
        // Drop the signed-in data (servers, VPS stats) so none of it lingers after logout.
        queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
      } finally {
        resumeAfterLogout();
      }
    },
    onError: (error) => toast(`Couldn't log out. ${error.message}`),
  });

  function close({ refocus }: { refocus: boolean }): void {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }

  // Close on a press anywhere outside the button and its menu. Focus goes where the press put it.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent): void {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // Opening moves focus to the first item, as the menu-button pattern expects.
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);

  function onMenuKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (i: number): void => items[(i + items.length) % items.length]?.focus();
    if (e.key === 'Escape') close({ refocus: true });
    else if (e.key === 'Tab') close({ refocus: false });
    else if (e.key === 'ArrowDown') focusAt(at + 1);
    else if (e.key === 'ArrowUp') focusAt(at - 1);
    else if (e.key === 'Home') focusAt(0);
    else if (e.key === 'End') focusAt(items.length - 1);
    else return;
    if (e.key !== 'Tab') e.preventDefault();
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Account menu"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        className="-mx-1.5 flex w-[calc(100%+12px)] cursor-pointer items-center gap-2 rounded-[7px] px-1.5 py-[5px] text-left text-text transition-colors duration-150 hover:bg-raise hover:text-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-avatar text-[9.5px] font-bold text-white">{initials(email)}</span>
        <span className="min-w-0 flex-1 truncate" title={email ?? undefined}>{email ?? '—'}</span>
        <ChevronDown aria-hidden="true" className="size-[13px] shrink-0 rotate-180 text-muted" />
      </button>
      {open && (
        <div className="absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-panel border border-modal-border bg-modal shadow-[0_12px_32px_rgba(0,0,0,.45)]">
          <div className="border-b border-border px-3 py-2.5">
            <div className="text-xs text-muted">Signed in as</div>
            <div className="truncate font-semibold text-strong">{email}</div>
            <div className="mt-0.5 text-xs text-muted">Two-factor authentication is {session?.twoFactor ? 'on' : 'off'}</div>
          </div>
          <div ref={menuRef} id={menuId} role="menu" aria-label="Account" onKeyDown={onMenuKeyDown} className="p-1">
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              // aria-disabled, not disabled: a disabled button would drop the focus it holds to <body>.
              aria-disabled={logout.isPending || undefined}
              onClick={() => {
                if (!logout.isPending) logout.mutate();
              }}
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-[6px] px-2.5 py-[7px] text-left text-md text-text outline-hidden hover:bg-raise hover:text-strong focus:bg-raise focus:text-strong aria-disabled:cursor-wait aria-disabled:opacity-60"
            >
              <LogOut aria-hidden="true" className="text-muted" />
              Log out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
