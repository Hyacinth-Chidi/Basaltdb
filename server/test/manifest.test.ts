import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signManifest, verifyManifest, type Manifest, type SignedManifest } from '../src/backups/manifest.js';

const KEY = randomBytes(32);

const body = (): Manifest => ({
  version: 1,
  writtenAt: '2026-12-22T03:04:05.000Z',
  primaryMajor: 18,
  meta: { key: 'basalt/2026-12-22T03-03-00Z-meta-9.dump', sha256: 'a'.repeat(64), at: '2026-12-22T03:03:00.000Z' },
  projects: [
    {
      name: 'shop', majorVersion: 18, dbName: 'shop', roleName: 'shop',
      backup: { key: 'projects/shop/2026-12-22T03-00-00Z-scheduled-7.dump', sha256: 'b'.repeat(64), at: '2026-12-22T03:00:00.000Z' },
    },
    {
      name: 'old-blog', majorVersion: 17, dbName: 'old_blog', roleName: 'old_blog',
      backup: { key: 'projects/old-blog/2026-12-22T03-01-00Z-scheduled-8.dump', sha256: 'c'.repeat(64), at: '2026-12-22T03:01:00.000Z' },
    },
  ],
});

/** Every leaf of `v` as a path of keys and indexes. */
function leaves(v: unknown, at: Array<string | number> = []): Array<Array<string | number>> {
  if (v === null || typeof v !== 'object') return [at];
  return Object.entries(v).flatMap(([k, x]) => leaves(x, [...at, Array.isArray(v) ? Number(k) : k]));
}

/** A copy of `m` with the leaf at `path` changed to a different value of the same type. */
function tampered(m: SignedManifest, path: Array<string | number>): SignedManifest {
  const copy = structuredClone(m) as unknown as Record<string | number, unknown>;
  let parent = copy.body as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
  const last = path[path.length - 1]!;
  const old = parent[last];
  parent[last] = typeof old === 'number' ? old + 1 : `${String(old)}x`;
  return copy as unknown as SignedManifest;
}

describe('signed manifest', () => {
  it('sign then verify is true', () => {
    const signed = signManifest(KEY, body());
    expect(signed.body).toEqual(body());
    expect(signed.hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyManifest(KEY, signed)).toBe(true);
    // As read back from storage.
    expect(verifyManifest(KEY, JSON.parse(JSON.stringify(signed)) as SignedManifest)).toBe(true);

    // The exact scheme, recomputed independently: HMAC-SHA256 over JSON with every object's keys sorted, under
    // HKDF-SHA256(key, salt '', info 'basalt manifest v1', 32 bytes). Disaster recovery depends on it staying put.
    const sorted = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(sorted);
      if (v === null || typeof v !== 'object') return v;
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]));
    };
    const subkey = Buffer.from(hkdfSync('sha256', KEY, Buffer.alloc(0), 'basalt manifest v1', 32));
    expect(signed.hmac).toBe(createHmac('sha256', subkey).update(JSON.stringify(sorted(body()))).digest('hex'));
  });

  it('changing any field breaks verification', () => {
    const signed = signManifest(KEY, body());
    const paths = leaves(signed.body);
    expect(paths.length).toBe(3 + 3 + 2 * (4 + 3));
    for (const path of paths) expect(verifyManifest(KEY, tampered(signed, path)), path.join('.')).toBe(false);

    const dropped = structuredClone(signed);
    dropped.body.projects.pop();
    expect(verifyManifest(KEY, dropped)).toBe(false);
    const noMeta = structuredClone(signed);
    noMeta.body.meta = null;
    expect(verifyManifest(KEY, noMeta)).toBe(false);
    const extra = structuredClone(signed);
    (extra.body as unknown as Record<string, unknown>).note = 'planted';
    expect(verifyManifest(KEY, extra)).toBe(false);
    const swapped = structuredClone(signed);
    swapped.body.projects.reverse();
    expect(verifyManifest(KEY, swapped)).toBe(false);

    // Malformed input from a bucket is false, never a throw.
    expect(verifyManifest(KEY, { ...signed, hmac: signed.hmac.toUpperCase() })).toBe(false);
    expect(verifyManifest(KEY, { ...signed, hmac: signed.hmac.slice(0, 63) })).toBe(false);
    expect(verifyManifest(KEY, { ...signed, hmac: 42 } as unknown as SignedManifest)).toBe(false);
    expect(verifyManifest(KEY, { hmac: signed.hmac } as unknown as SignedManifest)).toBe(false);
    expect(verifyManifest(KEY, null as unknown as SignedManifest)).toBe(false);
  });

  it("key order doesn't matter", () => {
    const signed = signManifest(KEY, body());
    const reorder = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(reorder);
      if (v === null || typeof v !== 'object') return v;
      return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)]));
    };
    const reordered = reorder(signed.body) as Manifest;
    expect(Object.keys(reordered)).toEqual(Object.keys(signed.body).reverse());
    expect(verifyManifest(KEY, { body: reordered, hmac: signed.hmac })).toBe(true);
    expect(signManifest(KEY, reordered).hmac).toBe(signed.hmac);
  });

  it('a different key fails', () => {
    const signed = signManifest(KEY, body());
    expect(verifyManifest(randomBytes(32), signed)).toBe(false);
    // One flipped bit is enough.
    const other = Buffer.from(KEY);
    other[0] = other[0]! ^ 1;
    expect(verifyManifest(other, signed)).toBe(false);
    expect(signManifest(other, body()).hmac).not.toBe(signed.hmac);
  });
});
