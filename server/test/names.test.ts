import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { restoreProjectName, validateProjectName } from '../src/projects/names.js';

type Case = { name: string; ok: boolean; dbName?: string; message?: string };
const cases: Case[] = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../shared/fixtures/project-names.json', import.meta.url)), 'utf8'),
);
/** `startedAt` has no offset, so it reads as local time in any time zone: the name uses the backup's local start. */
type RestoreCase = { base: string; startedAt: string; expected: string };
const restoreCases: RestoreCase[] = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../shared/fixtures/restore-names.json', import.meta.url)), 'utf8'),
);

it('has fixture cases', () => expect(cases.length).toBeGreaterThan(15));
for (const c of cases) {
  it(`validates ${JSON.stringify(c.name)}`, () => {
    const expected = c.ok ? { ok: true, dbName: c.dbName } : { ok: false, message: c.message };
    expect(validateProjectName(c.name)).toEqual(expected);
  });
}
it('rejects pg_ prefixed names via their hyphen form', () => {
  expect(validateProjectName('pg-anything').ok).toBe(false);
});

describe('restoreProjectName runs every row of shared/fixtures/restore-names.json', () => {
  it('has the cases the plan names', () => {
    const bases = restoreCases.map((c) => c.base);
    expect(restoreCases).toContainEqual({ base: 'invoice-app', startedAt: '2026-12-22T03:00:00', expected: 'invoice-app-restore-20261222-0300' });
    // A 40-character base is cut to its first 18 characters, so the whole name is exactly 40.
    expect(restoreCases).toContainEqual({
      base: 'customer-relationship-management-service', startedAt: '2026-12-22T23:59:00', expected: 'customer-relations-restore-20261222-2359',
    });
    expect(bases.some((b) => b.length === 40)).toBe(true);
    // A base whose 18-character cut ends in a hyphen.
    expect(restoreCases.some((c) => c.base.length > 18 && c.base[17] === '-')).toBe(true);
  });
  for (const c of restoreCases) {
    it(`${JSON.stringify(c.base)} at ${c.startedAt} → ${c.expected}`, () => {
      expect(restoreProjectName(c.base, new Date(c.startedAt))).toBe(c.expected);
      // Always a name a project can have.
      expect(c.expected.length).toBeLessThanOrEqual(40);
      expect(validateProjectName(c.expected)).toMatchObject({ ok: true });
    });
  }
});
