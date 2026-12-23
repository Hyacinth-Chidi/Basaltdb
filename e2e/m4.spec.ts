import { execSync } from 'node:child_process';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { deleteProjects, psqlOnNet, revealedPassword, setUpAndSignIn, test, watchConsole, type ConsoleWatch } from './helpers';

// Every step needs the real stack: the editor logs in to Postgres as the project's own role.
const COMPOSE = process.env.E2E_COMPOSE === '1';
const USERNAME = 'owner';
const PW = 'correct horse battery staple';

test.use({ viewport: { width: 1440, height: 900 } });

/** Unique per run; a valid project name (3–40, lowercase, starts with a letter). */
const RUN = Date.now().toString(36);
const NAME = `e2e-m4-${RUN}`;
const DB = NAME.replaceAll('-', '_');

let context: BrowserContext;
let page: Page;
let watch: ConsoleWatch;
let password = '';

const sqlEditor = (p: Page) => p.getByRole('textbox', { name: 'SQL', exact: true });
const results = (p: Page) => p.getByRole('region', { name: 'Results' });

/** Replaces the active tab's text and runs it with Ctrl + Enter. */
async function runSql(p: Page, sql: string): Promise<void> {
  await sqlEditor(p).fill(sql);
  await sqlEditor(p).press('ControlOrMeta+Enter');
}

/** What the project's own role sees from outside Basalt. */
const outside = (sql: string): string =>
  psqlOnNet(`postgresql://${DB}:${encodeURIComponent(password)}@basalt-pg18:5432/${DB}`, sql).trim();

test.describe.serial('M4: the SQL editor', () => {
  test.skip(!COMPOSE, 'needs the Compose stack');

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
    page = await context.newPage();
    watch = watchConsole(page);
  });

  test.afterEach(() => {
    watch.assertClean();
  });

  test.afterAll(async () => {
    try {
      await deleteProjects(context.request, 'e2e-m4-');
    } finally {
      await context.close();
    }
  });

  test.fixme('the sidebar link opens the editor and the breadcrumb reads Projects / <name> / SQL Editor', async () => {});
  test.fixme('run shows rows and types', async () => {});
  test.fixme('a failing statement is underlined and explained', async () => {});
  test.fixme('cancel stops pg_sleep', async () => {});
  test.fixme('DELETE without WHERE asks first; Cancel keeps the rows; typing the name deletes them', async () => {});
  test.fixme('a read-only tab refuses an UPDATE', async () => {});
  test.fixme('save a query, reload, it is still there', async () => {});
  test.fixme('history lists the runs and reopens one', async () => {});
  test.fixme('export CSV downloads the rows', async () => {});
});
