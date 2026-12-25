import { describe, expect, it } from 'vitest';
import { ProxyTrust } from '../src/http/proxies.js';

function proxies(answer: () => string[] | Error) {
  let now = 0;
  let asked = 0;
  const trust = new ProxyTrust(['dokploy-traefik'], {
    now: () => now,
    lookup: async (host) => {
      expect(host).toBe('dokploy-traefik');
      asked++;
      const a = answer();
      if (a instanceof Error) throw a;
      return a.map((address) => ({ address }));
    },
  });
  const knows = async (peer: string): Promise<boolean> => { await trust.check(peer); return trust.has(peer); };
  return { knows, asked: () => asked, wait: (ms: number) => { now += ms; } };
}

describe('ProxyTrust', () => {
  it('knows the proxy by its address, also as an IPv4-mapped one, and nobody else', async () => {
    const p = proxies(() => ['10.0.1.5']);
    expect(await p.knows('10.0.1.5')).toBe(true);
    expect(await p.knows('::ffff:10.0.1.5')).toBe(true);
    expect(await p.knows('10.0.1.6')).toBe(false);
    expect(await p.knows('10.0.1.50')).toBe(false);
  });

  it('finds a proxy that came back with another address, and forgets the old one', async () => {
    let at = '10.0.1.5';
    const p = proxies(() => [at]);
    expect(await p.knows('10.0.1.5')).toBe(true);
    at = '10.0.1.9';
    p.wait(1000);
    expect(await p.knows('10.0.1.9')).toBe(true);
    at = '10.0.1.7';
    p.wait(10_000);
    expect(await p.knows('10.0.1.9')).toBe(false); // now somebody else's
  });

  it('strangers don’t cause a lookup each', async () => {
    const p = proxies(() => ['10.0.1.5']);
    for (let i = 10; i < 60; i++) await p.knows(`10.0.1.${i}`);
    expect(p.asked()).toBe(1);
  });

  it('a name that leads nowhere vouches for nobody', async () => {
    const p = proxies(() => new Error('ENOTFOUND'));
    expect(await p.knows('10.0.1.5')).toBe(false);
  });
});
