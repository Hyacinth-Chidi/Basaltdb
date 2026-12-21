import { Database } from 'lucide-react';

/** The green database tile from the mockups, shown next to APP_NAME. */
export function BrandMark() {
  return (
    <span
      aria-hidden="true"
      className="grid size-[26px] shrink-0 place-items-center rounded-[7px] bg-linear-135/srgb from-accent to-[#059669] text-on-accent"
    >
      <Database className="size-[15px]" strokeWidth={2} />
    </span>
  );
}
