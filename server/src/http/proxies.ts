import { lookup as dnsLookup } from 'node:dns/promises';

export type ProxyLookup = (host: string) => Promise<Array<{ address: string }>>;

/** An answer is asked for again after this long: a proxy that was recreated may have left its address to another container. */
const FRESH_MS = 10_000;
/** A peer that isn't known yet may be a proxy that just started, but strangers must not cause a lookup per request. */
const RETRY_MS = 1000;
const LOOKUP_TIMEOUT_MS = 1000;

/** Node reports an IPv4 peer of a dual-stack socket as `::ffff:10.0.1.5`. */
const plain = (address: string): string => address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

/**
 * Which peers may say who the visitor is (X-Forwarded-For): the reverse proxies, by container name. The dashboard shares
 * Dokploy's network with every app on the VPS; any of them can reach its port, and believing them would let one dodge the
 * login throttle by making up a new address each time. A request from anybody else counts as its own container's.
 */
export class ProxyTrust {
  private addresses = new Set<string>();
  private askedAt = -Infinity;
  private asking: Promise<void> | null = null;
  private readonly lookup: ProxyLookup;
  private readonly now: () => number;

  constructor(private readonly hosts: readonly string[], o: { lookup?: ProxyLookup; now?: () => number } = {}) {
    this.lookup = o.lookup ?? ((h) => dnsLookup(h, { all: true }));
    this.now = o.now ?? Date.now;
  }

  /** Before `has` is asked about a request's peer: looks the proxies up again when the answer is old, or doesn't include it. */
  async check(peer: string | undefined): Promise<void> {
    const age = this.now() - this.askedAt;
    if (age >= FRESH_MS || (age >= RETRY_MS && !this.has(peer))) this.asking ??= this.ask().finally(() => { this.asking = null; });
    if (this.asking) await this.asking;
  }

  has(peer: string | undefined): boolean {
    return peer !== undefined && this.addresses.has(plain(peer));
  }

  /** A name that leads nowhere, or doesn't answer in time, vouches for nobody. */
  private async ask(): Promise<void> {
    this.askedAt = this.now();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<[]>((resolve) => { timer = setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS); });
    const found = await Promise.all(this.hosts.map((h) => Promise.race([this.lookup(h).catch(() => []), late])));
    clearTimeout(timer);
    this.addresses = new Set(found.flat().map((a) => plain(a.address)));
  }
}
