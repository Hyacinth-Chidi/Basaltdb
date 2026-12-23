import { LoaderCircle } from 'lucide-react';
import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cx } from './cx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-soft';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant: ButtonVariant;
  size?: 'sm' | 'md';
  /** Shows a spinner and disables the button while a request is in flight. */
  loading?: boolean;
}

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'border-transparent bg-accent text-on-accent enabled:hover:brightness-110',
  secondary: 'border-border bg-panel text-text enabled:hover:border-input-border enabled:hover:bg-raise',
  ghost: 'border-input-border bg-transparent text-text enabled:hover:bg-white/[0.04] enabled:hover:text-strong',
  danger: 'border-transparent bg-danger text-white enabled:hover:brightness-110',
  /** Stops something, without the alarm of a destructive action. */
  'danger-soft': 'border-danger-soft/30 bg-danger/10 text-danger-soft enabled:hover:bg-danger/20',
};

const SIZES = {
  sm: 'px-2.5 py-[5px] text-sm',
  md: 'px-3 py-[7px] text-md',
};

const BASE =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-control border font-[550] select-none '
  + 'transition-[background-color,border-color,color,filter] duration-150 '
  + 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

/** A link that looks like the secondary button: for going to a page, where a button would be the wrong element. */
export const LINK_BUTTON = cx(BASE, SIZES.md, 'border-border bg-panel text-text hover:border-input-border hover:bg-raise');

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant, size = 'md', loading = false, disabled, type = 'button', className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        BASE,
        'disabled:cursor-not-allowed disabled:opacity-55',
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading && <LoaderCircle className="animate-spin" aria-hidden="true" />}
      {children}
    </button>
  );
});
