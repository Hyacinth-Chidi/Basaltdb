import type { LimitedReason } from '@basalt/shared';

/** Why Basalt leaves an adopted project's login alone, to follow the login's name. */
export function limitedText(reason: LimitedReason): string {
  switch (reason) {
    case 'superuser':
      return 'is a superuser on its server';
    case 'basalt_admin':
      return 'is also the login Basaltdb uses for its server';
    case 'shared':
      return 'is used for other databases too';
  }
}

/** The fields Edit connection sends: only what was changed. Blank user and password mean "keep the saved ones". */
export function connectionChanges(
  before: { name: string; host: string; port: number },
  form: { name: string; host: string; port: string; user: string; password: string },
): { name?: string; host?: string; port?: number; user?: string; password?: string } {
  const port = Number(form.port);
  return {
    ...(form.name.trim() !== before.name ? { name: form.name.trim() } : {}),
    ...(form.host.trim() !== before.host ? { host: form.host.trim() } : {}),
    ...(port !== before.port ? { port } : {}),
    ...(form.user !== '' ? { user: form.user } : {}),
    ...(form.password !== '' ? { password: form.password } : {}),
  };
}

/** A port typed in a form, or null when it isn't one. */
export function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1 && n <= 65535 ? n : null;
}

/** A connection limit typed in a form. Blank keeps "no limit", which only a project that has none can have. */
export function parseLimit(text: string, current: number): { ok: boolean; value: number } {
  if (text.trim() === '' && current < 0) return { ok: true, value: current };
  if (!/^\d+$/.test(text.trim())) return { ok: false, value: current };
  const n = Number(text);
  return n >= 1 && n <= 500 ? { ok: true, value: n } : { ok: false, value: current };
}
