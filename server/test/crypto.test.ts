import { describe, it, expect } from 'vitest';
import { seal, open } from '../src/crypto/secretbox.js';
import { randomToken, sha256Hex, safeEqual } from '../src/crypto/tokens.js';

const key = Buffer.alloc(32, 1);

describe('secretbox', () => {
  it('round-trips', () => expect(open(key, seal(key, 'JBSWY3DPEHPK3PXP'))).toBe('JBSWY3DPEHPK3PXP'));
  it('uses a fresh IV each time', () => expect(seal(key, 'x').equals(seal(key, 'x'))).toBe(false));
  it('rejects tampering', () => {
    const s = seal(key, 'x');
    s[s.length - 1] ^= 1;
    expect(() => open(key, s)).toThrow();
  });
  it('rejects the wrong key', () => expect(() => open(Buffer.alloc(32, 2), seal(key, 'x'))).toThrow());
});

describe('tokens', () => {
  it('makes 43-char base64url tokens', () => expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/));
  it('compares safely', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
  it('hashes', () => expect(sha256Hex('a')).toBe('ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'));
});
