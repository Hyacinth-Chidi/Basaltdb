import type { SessionInfo } from '@basalt/shared';

export type GateTarget = '/setup' | '/login' | '/projects';

/** Where the router must send this session from `pathname`, or null to let it through. */
export function resolveGate(s: SessionInfo, pathname: string): GateTarget | null {
  if (s.setupState !== 'done') return pathname === '/setup' ? null : '/setup';
  if (!s.authenticated) return pathname === '/login' ? null : '/login';
  if (pathname === '/login' || pathname === '/setup' || pathname === '/') return '/projects';
  return null;
}
