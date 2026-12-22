import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/** The recovery list written next to the dumps: what disaster recovery restores, from the bucket alone. */
export interface Manifest {
  version: 1; writtenAt: string; primaryMajor: number;
  meta: { key: string; sha256: string; at: string } | null;
  projects: Array<{ name: string; majorVersion: number; dbName: string; roleName: string; backup: { key: string; sha256: string; at: string } }>;
}
export interface SignedManifest { body: Manifest; hmac: string }

const HMAC_HEX = /^[0-9a-f]{64}$/;

/** HKDF-SHA256(key, salt '', info 'basalt manifest v1', 32): the HMAC never uses BASALT_SECRET_KEY itself. */
function subkey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'basalt manifest v1', 32));
}

/** JSON with every object's keys sorted, so the same manifest always has the same bytes. Array order counts. */
function canonical(v: unknown): string {
  if (v !== null && typeof v === 'object' && typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    return canonical((v as { toJSON(): unknown }).toJSON());
  }
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const entries = Object.keys(v).sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(v);
}

function mac(key: Buffer, body: unknown): string {
  return createHmac('sha256', subkey(key)).update(canonical(body)).digest('hex');
}

export function signManifest(key: Buffer, body: Manifest): SignedManifest {
  return { body, hmac: mac(key, body) };
}

/** Constant-time. Anything malformed (as read from a bucket) is false, never a throw. */
export function verifyManifest(key: Buffer, m: SignedManifest): boolean {
  if (m === null || typeof m !== 'object' || typeof m.hmac !== 'string' || !HMAC_HEX.test(m.hmac)) return false;
  if (m.body === null || typeof m.body !== 'object') return false;
  return timingSafeEqual(Buffer.from(mac(key, m.body), 'hex'), Buffer.from(m.hmac, 'hex'));
}
