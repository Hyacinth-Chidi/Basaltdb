import { describe, expect, it } from 'vitest';
import { describeFailure } from '../src/servers/probe.js';

describe('describeFailure', () => {
  const hint = "can't reach basalt-pg19:5432 — is basalt-pg19 running? Check that pg19 is in COMPOSE_PROFILES.";
  const endpoint = { host: 'basalt-pg19', port: 5432 };

  // Seen on the real Compose stack: a version that isn't running ends the probe with pg's connect
  // timeout ("timeout expired", no error code), not ECONNREFUSED.
  it('gives the COMPOSE_PROFILES hint for the connect timeout of the pg client', () => {
    expect(describeFailure(new Error('timeout expired'), endpoint, 'basalt_admin', 19)).toBe(hint);
  });

  it('gives the hint for the pool-style connect timeout message', () => {
    expect(describeFailure(new Error('timeout exceeded when trying to connect'), endpoint, 'basalt_admin', 19)).toBe(hint);
  });

  it('does not give the hint for unrelated errors', () => {
    expect(describeFailure(new Error('boom'), endpoint, 'basalt_admin', 19)).not.toContain('COMPOSE_PROFILES');
  });
});
