import type { ComponentProps } from 'react';
import { cx } from './cx';

/** The basic surface: panel colour, 1 px border, 10 px radius. Padding is the caller's. */
export function Panel({ className, children, ...rest }: ComponentProps<'div'>) {
  return (
    <div className={cx('rounded-panel border border-border bg-panel', className)} {...rest}>
      {children}
    </div>
  );
}
