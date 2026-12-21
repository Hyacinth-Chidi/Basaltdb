import { forwardRef, useContext, type InputHTMLAttributes } from 'react';
import { cx } from './cx';
import { FieldContext } from './field-context';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** JetBrains Mono, for tokens, codes and other values people copy. */
  mono?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ mono = false, className, ...rest }, ref) {
  const field = useContext(FieldContext);
  return (
    <input
      ref={ref}
      {...rest}
      id={rest.id ?? field?.id}
      aria-describedby={rest['aria-describedby'] ?? field?.describedBy}
      aria-invalid={rest['aria-invalid'] ?? (field?.invalid || undefined)}
      className={cx(
        'block h-[38px] w-full rounded-control border border-input-border bg-input px-3 text-strong outline-hidden',
        'placeholder:text-faint transition-[border-color,box-shadow] duration-150',
        'focus:border-accent focus:ring-3 focus:ring-accent/15',
        'aria-[invalid=true]:border-danger-soft aria-[invalid=true]:focus:ring-danger-soft/15',
        'disabled:cursor-not-allowed disabled:opacity-60',
        mono ? 'font-mono text-md' : 'text-base',
        className,
      )}
    />
  );
});
