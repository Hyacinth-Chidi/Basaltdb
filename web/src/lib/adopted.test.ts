import { describe, expect, it } from 'vitest';
import { connectionChanges, limitedText, parseLimit, parsePort } from './adopted';

describe('connectionChanges', () => {
  const before = { name: 'old-app', host: 'old-db', port: 5432 };
  it('sends nothing for an untouched form', () => {
    expect(connectionChanges(before, { name: 'old-app', host: 'old-db', port: '5432', user: '', password: '' })).toEqual({});
  });
  it('sends only what changed', () => {
    expect(connectionChanges(before, { name: 'old-app ', host: 'db2', port: '5433', user: '', password: 'x' })).toEqual({ host: 'db2', port: 5433, password: 'x' });
  });
});

describe('form numbers', () => {
  it('parsePort', () => {
    expect([parsePort('5432'), parsePort(' 1 '), parsePort('0'), parsePort('70000'), parsePort('5e3'), parsePort('')]).toEqual([5432, 1, null, null, null, null]);
  });
  it('a blank limit means no limit only where there is none', () => {
    expect(parseLimit('', -1)).toEqual({ ok: true, value: -1 });
    expect(parseLimit('', 40).ok).toBe(false);
    expect(parseLimit('25', -1)).toEqual({ ok: true, value: 25 });
    expect([parseLimit('0', 40).ok, parseLimit('501', 40).ok, parseLimit('4.5', 40).ok]).toEqual([false, false, false]);
  });
});

it('says why a login is left alone', () => {
  expect(limitedText('shared')).toBe('is used for other databases too');
});
