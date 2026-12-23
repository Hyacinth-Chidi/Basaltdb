import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { csvField, csvRow, jsonKeys } from '../src/sql/csv.js';

const CASES: Array<{ values: Array<string | null>; line: string }> =
  JSON.parse(readFileSync(new URL('../../shared/fixtures/csv-cases.json', import.meta.url), 'utf8'));

describe('csv', () => {
  it('every fixture case encodes as given', () => {
    for (const c of CASES) expect(csvRow(c.values), JSON.stringify(c.values)).toBe(c.line);
  });

  it('NULL is an empty field and an empty string is quoted', () => {
    expect(csvField(null)).toBe('');
    expect(csvField('')).toBe('""');
  });

  it('json keys number repeats', () => {
    expect(jsonKeys(['id', 'name', 'id', 'id', 'name'])).toEqual(['id', 'name', 'id_2', 'id_3', 'name_2']);
  });
});
