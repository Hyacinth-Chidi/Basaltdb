export interface ToastItem {
  id: number;
  message: string;
}

const DURATION_MS = 2400;
const MAX_VISIBLE = 3;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Shows a short message in the `Toaster` for a few seconds. */
export function toast(message: string): void {
  const id = nextId++;
  items = [...items, { id, message }].slice(-MAX_VISIBLE);
  emit();
  setTimeout(() => dismissToast(id), DURATION_MS);
}

export function dismissToast(id: number): void {
  if (!items.some((t) => t.id === id)) return; // already pushed out by newer toasts
  items = items.filter((t) => t.id !== id);
  emit();
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getToasts(): ToastItem[] {
  return items;
}
