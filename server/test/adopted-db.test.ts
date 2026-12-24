import { describe, expect, it } from 'vitest';
import { settingClause, splitList } from '../src/projects/adopted-db.js';
import { suggestProjectName, validateProjectName } from '../src/projects/names.js';

describe('copying a database setting', () => {
  it('keeps the names in a list setting apart', () => {
    expect(splitList('"$user", public')).toEqual(['$user', 'public']);
    expect(splitList('app,"Odd, ""name""",public')).toEqual(['app', 'Odd, "name"', 'public']);
    expect(splitList('')).toEqual([]);
    expect(settingClause('search_path="$user", public')).toBe(`"search_path" TO '$user', 'public'`);
    expect(settingClause('search_path=')).toBe(`"search_path" TO ''`);
    expect(settingClause('search_path=""')).toBe(`"search_path" TO ''`);
  });

  it('quotes everything else as one value', () => {
    expect(settingClause('TimeZone=Africa/Lagos')).toBe(`"TimeZone" TO 'Africa/Lagos'`);
    expect(settingClause("app.motto=it's = fine, really")).toBe(`"app.motto" TO 'it''s = fine, really'`);
    expect(settingClause('app.path=C:\\x')).toBe(`"app.path" TO  E'C:\\\\x'`);
    expect(() => settingClause('nonsense')).toThrow();
  });
});

describe('a project name for an adopted database', () => {
  it.each([
    ['shop', 'shop'], ['Weird DB', 'weird-db'], ['my_app', 'my-app'], ['Café_Orders', 'cafe-orders'], ['123', 'db-app'], ['42shop', 'shop'],
    ['ab', 'ab-app'], ['basalt_stats', 'app-basalt-stats'], ['Ünïcödé'.repeat(12), 'unicode'.repeat(12).slice(0, 40)], ['日本', 'db-app'],
  ])('%s → %s', (db, name) => {
    expect(suggestProjectName(db, new Set())).toBe(name);
    expect(validateProjectName(name).ok).toBe(true);
  });

  it('counts up when it is taken', () => {
    expect(suggestProjectName('shop', new Set(['shop', 'shop-2']))).toBe('shop-3');
    const long = 'a'.repeat(45);
    expect(suggestProjectName(long, new Set(['a'.repeat(40)]))).toBe(`${'a'.repeat(38)}-2`);
  });
});
