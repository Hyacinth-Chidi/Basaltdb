import { expect, it } from 'vitest';
import { renderInternetRules } from '../src/hba/render.js';

const H = '# Written by Basalt: projects with "Allow connections from the internet" on. Changes here are overwritten.';

it('renders one project', () => {
  expect(renderInternetRules([{ dbName: 'invoice_app', roleName: 'invoice_app' }]))
    .toBe(`${H}\nhostssl "invoice_app" "invoice_app" all scram-sha-256\n`);
});
it('renders only the header for no projects', () => {
  expect(renderInternetRules([])).toBe(`${H}\n`);
});
it('sorts by dbName', () => {
  const out = renderInternetRules([
    { dbName: 'zeta', roleName: 'zeta' }, { dbName: 'alpha', roleName: 'alpha' }, { dbName: 'mid_1', roleName: 'mid_1' },
  ]);
  expect(out.split('\n').slice(1, 4).map(l => l.split('"')[1])).toEqual(['alpha', 'mid_1', 'zeta']);
});
it('throws for unsafe names', () => {
  expect(() => renderInternetRules([{ dbName: 'all"; host', roleName: 'x_role' }])).toThrow();
  expect(() => renderInternetRules([{ dbName: 'good_db', roleName: 'Bad' }])).toThrow();
});
