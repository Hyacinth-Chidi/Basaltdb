export interface Crumb {
  label: string;
  to?: string;
}

/** The Settings submenu, in menu order. */
export const SETTINGS_PAGES: ReadonlyArray<{ to: string; label: string }> = [
  { to: '/settings/account', label: 'Account' },
  { to: '/settings/public-address', label: 'Public address' },
  { to: '/settings/defaults', label: 'New-project defaults' },
  { to: '/settings/postgres', label: 'Postgres versions' },
  { to: '/settings/backups', label: 'Backups' },
  { to: '/settings/activity', label: 'Activity log' },
];

export const PROJECT_PAGES: Readonly<Record<string, string>> = {
  sql: 'SQL Editor', tables: 'Tables', backups: 'Backups', monitoring: 'Monitoring', settings: 'Settings',
};

function segments(pathname: string): string[] {
  return pathname.split('/').filter((s) => s !== '');
}

/** The breadcrumb for a page. Every crumb but the last links to its page; an unknown path has none. */
export function crumbsFor(pathname: string): Crumb[] {
  const [first, second, third] = segments(pathname);
  if (first === 'server-health' && second === undefined) return [{ label: 'Server health' }];
  if (first === 'projects') {
    if (second === undefined) return [{ label: 'Projects' }];
    const projects = { label: 'Projects', to: '/projects' };
    if (third === undefined) return [projects, { label: second }];
    const page = PROJECT_PAGES[third];
    return page === undefined ? [] : [projects, { label: second, to: `/projects/${second}` }, { label: page }];
  }
  if (first === 'settings') {
    const page = SETTINGS_PAGES.find((p) => p.to === `/settings/${second ?? ''}`);
    return page === undefined ? [] : [{ label: 'Settings', to: '/settings' }, { label: page.label }];
  }
  return [];
}

/** What the sidebar derives from the URL: the open project, and whether the Settings submenu is forced open. */
export function sidebarState(pathname: string): { projectName: string | null; settingsOpen: boolean } {
  const [first, second] = segments(pathname);
  return { projectName: first === 'projects' && second !== undefined ? second : null, settingsOpen: first === 'settings' && second !== undefined };
}
