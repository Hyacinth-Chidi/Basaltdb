import type { ReactNode } from 'react';
import { APP_NAME } from '../../brand';
import { BrandMark } from '../ui/BrandMark';

/** Setup and login: one card on the radial Midnight backdrop (mockup 02 §1). */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[radial-gradient(1200px_400px_at_50%_0%,#11151b_0%,#07080a_70%)] px-4 py-12">
      <div className="mb-6 flex items-center gap-[9px] text-lg font-[650] text-strong">
        <BrandMark />
        {APP_NAME}
      </div>
      <div className="w-full max-w-[440px] overflow-hidden rounded-modal border border-modal-border bg-modal shadow-[0_24px_60px_rgba(0,0,0,.55)]">
        {children}
      </div>
    </div>
  );
}

/** The card's title block. */
export function AuthCardHeader({ title, description }: { title: ReactNode; description?: ReactNode }) {
  return (
    <div className="px-5 pt-[18px] pb-1.5">
      <h1 className="text-xl font-[650] text-strong">{title}</h1>
      {description != null && <p className="mt-[3px] text-md text-muted">{description}</p>}
    </div>
  );
}

/** The card's content: fields stacked 14 px apart. */
export function AuthCardBody({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3.5 px-5 pt-3 pb-1">{children}</div>;
}

/** The card's action bar, right-aligned on a darker strip. */
export function AuthCardFooter({ children }: { children: ReactNode }) {
  return (
    <div className="mt-3 flex items-center justify-end gap-2 border-t border-border bg-modal-foot px-5 py-3.5">{children}</div>
  );
}
