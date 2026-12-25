import type { SessionInfo } from '@basalt/shared';
import { expect, it } from 'vitest';
import { resolveGate } from './gate';

const s = (o: Partial<SessionInfo>): SessionInfo => ({ setupState: 'done', authenticated: false, email: null, twoFactor: false, csrfToken: null, ...o });

it.each([
  [s({ setupState: 'needed' }), '/projects', '/setup'],
  [s({ setupState: 'in-progress' }), '/setup', null],
  [s({}), '/projects', '/login'],
  [s({}), '/login', null],
  [s({ authenticated: true }), '/login', '/projects'],
  [s({ authenticated: true }), '/', '/projects'],
  [s({ authenticated: true }), '/server-health', null],
])('gate %#', (sess, path, want) => expect(resolveGate(sess, path)).toBe(want));
