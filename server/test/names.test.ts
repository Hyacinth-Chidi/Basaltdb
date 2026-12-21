import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { validateProjectName } from '../src/projects/names.js';

type Case = { name: string; ok: boolean; dbName?: string; message?: string };
const cases: Case[] = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../shared/fixtures/project-names.json', import.meta.url)), 'utf8'),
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
