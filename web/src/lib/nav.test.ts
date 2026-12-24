import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGES, crumbsFor, sidebarState } from './nav';

describe('crumbsFor', () => {
  it('names the page for the global routes', () => {
    expect(crumbsFor('/projects')).toEqual([{ label: 'Projects' }]);
    expect(crumbsFor('/server-health')).toEqual([{ label: 'Server health' }]);
  });

  it('links every crumb but the last', () => {
    expect(crumbsFor('/projects/shop-api')).toEqual([{ label: 'Projects', to: '/projects' }, { label: 'shop-api' }]);
    expect(crumbsFor('/projects/shop-api/settings')).toEqual([
      { label: 'Projects', to: '/projects' },
      { label: 'shop-api', to: '/projects/shop-api' },
      { label: 'Settings' },
    ]);
    expect(crumbsFor('/settings/postgres')).toEqual([{ label: 'Settings', to: '/settings' }, { label: 'Postgres versions' }]);
  });

  it('names Tables and Monitoring', () => {
    expect(crumbsFor('/projects/shop-api/tables').at(-1)).toEqual({ label: 'Tables' });
    expect(crumbsFor('/projects/shop-api/monitoring').at(-1)).toEqual({ label: 'Monitoring' });
  });

  it('names the SQL Editor page', () => {
    expect(crumbsFor('/projects/shop-api/sql')).toEqual([
      { label: 'Projects', to: '/projects' }, { label: 'shop-api', to: '/projects/shop-api' }, { label: 'SQL Editor' },
    ]);
  });

  it('tolerates a trailing slash and returns nothing for an unknown path', () => {
    expect(crumbsFor('/projects/')).toEqual([{ label: 'Projects' }]);
    expect(crumbsFor('/nowhere')).toEqual([]);
    expect(crumbsFor('/settings/nowhere')).toEqual([]);
  });
});

describe('sidebarState', () => {
  it('reads the open project from the path', () => {
    expect(sidebarState('/projects/shop-api/backups').projectName).toBe('shop-api');
    expect(sidebarState('/projects/shop-api').projectName).toBe('shop-api');
    expect(sidebarState('/projects').projectName).toBeNull();
    expect(sidebarState('/server-health').projectName).toBeNull();
  });

  it('opens the Settings submenu only under /settings/', () => {
    expect(sidebarState('/settings/account').settingsOpen).toBe(true);
    expect(sidebarState('/projects/shop-api/settings').settingsOpen).toBe(false);
    expect(sidebarState('/projects').settingsOpen).toBe(false);
  });
});

describe('SETTINGS_PAGES', () => {
  it('lists the pages in menu order', () => {
    expect(SETTINGS_PAGES).toEqual([
      { to: '/settings/account', label: 'Account' },
      { to: '/settings/public-address', label: 'Public address' },
      { to: '/settings/defaults', label: 'New-project defaults' },
      { to: '/settings/postgres', label: 'Postgres versions' },
      { to: '/settings/backups', label: 'Backups' },
      { to: '/settings/activity', label: 'Activity log' },
    ]);
  });
});
