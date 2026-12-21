import { forwardRef, useContext, type SelectHTMLAttributes } from 'react';
import { cx } from './cx';
import { FieldContext } from './field-context';

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement>;

/** A native `<select>` styled like `Input`. */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({ className, children, ...rest }, ref) {
  const field = useContext(FieldContext);
  return (
    <select
      ref={ref}
      {...rest}
      id={rest.id ?? field?.id}
      aria-describedby={rest['aria-describedby'] ?? field?.describedBy}
      aria-invalid={rest['aria-invalid'] ?? (field?.invalid || undefined)}
      className={cx(
        'block h-[38px] w-full cursor-pointer rounded-control border border-input-border bg-input px-3 text-base text-strong outline-hidden',
        'transition-[border-color,box-shadow] duration-150 focus:border-accent focus:ring-3 focus:ring-accent/15',
        'disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    >
      {children}
    </select>
  );
});
