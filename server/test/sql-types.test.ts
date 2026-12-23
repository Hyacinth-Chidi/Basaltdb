import { describe, expect, it } from 'vitest';
import { cutUtf8, typeLabel } from '../src/sql/types.js';

describe('typeLabel', () => {
  it('typeLabel maps the alias table and arrays', () => {
    expect(typeLabel('integer')).toBe('int');
    expect(typeLabel('smallint')).toBe('smallint');
    expect(typeLabel('bigint')).toBe('bigint');
    expect(typeLabel('timestamp with time zone')).toBe('timestamptz');
    expect(typeLabel('timestamp without time zone')).toBe('timestamp');
    expect(typeLabel('time with time zone')).toBe('timetz');
    expect(typeLabel('time without time zone')).toBe('time');
    expect(typeLabel('character varying')).toBe('varchar');
    expect(typeLabel('character')).toBe('char');
    expect(typeLabel('double precision')).toBe('float8');
    expect(typeLabel('boolean')).toBe('bool');
    expect(typeLabel('integer[]')).toBe('int[]');
    expect(typeLabel('timestamp with time zone[]')).toBe('timestamptz[]');
    expect(typeLabel('jsonb')).toBe('jsonb');
    expect(typeLabel('numeric')).toBe('numeric');
  });
});

describe('cutUtf8', () => {
  it("cutUtf8 cuts at 2,048 bytes without splitting 'é' or an emoji", () => {
    const e = cutUtf8('é'.repeat(2000), 2048);            // 2 bytes each
    expect(Buffer.byteLength(e)).toBe(2048);
    expect(e).toBe('é'.repeat(1024));
    const odd = cutUtf8('a' + 'é'.repeat(2000), 2048);     // 1 + 2k: the 1,024th é would end at 2,049
    expect(Buffer.byteLength(odd)).toBe(2047);
    const emoji = cutUtf8('ab' + '😀'.repeat(1000), 2048); // 4 bytes each: 2 + 511×4 = 2,046
    expect(Buffer.byteLength(emoji)).toBe(2046);
    expect(emoji.endsWith('😀')).toBe(true);
    expect(cutUtf8('short', 2048)).toBe('short');
  });
});
