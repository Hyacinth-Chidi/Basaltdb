import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { NewProjectDialog } from './NewProjectDialog';

const OpenContext = createContext<(() => void) | null>(null);

/** Opens the New project dialog from anywhere under the global layout (top nav, empty state). */
export function useOpenNewProject(): () => void {
  const open = useContext(OpenContext);
  if (open === null) throw new Error('useOpenNewProject needs a NewProjectProvider');
  return open;
}

export function NewProjectProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const opener = useMemo(() => () => setOpen(true), []);
  return (
    <OpenContext.Provider value={opener}>
      {children}
      {open && <NewProjectDialog onClose={() => setOpen(false)} />}
    </OpenContext.Provider>
  );
}
