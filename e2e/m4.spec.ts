import { execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import {
  deleteProjects, expectStatus, openSettingsPage, psqlOnNet, revealedPassword, setUpAndSignIn, test, watchConsole, type ConsoleWatch,
} from './helpers';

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
const openTabs = (p: Page) => p.getByRole('tablist', { name: 'Open queries' }).getByRole('tab');
const results = (p: Page) => p.getByRole('region', { name: 'Results' });

/** Replaces the active tab's text and runs it with Ctrl + Enter. */
async function runSql(p: Page, sql: string): Promise<void> {
  await sqlEditor(p).fill(sql);
  await sqlEditor(p).press('ControlOrMeta+Enter');
}

/** A new, empty Read & write tab, so each test starts from its own text. */
async function freshTab(p: Page): Promise<void> {
  await p.getByRole('button', { name: 'New query' }).click();
  await expect(sqlEditor(p)).toHaveText('');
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

  test('signs in and creates a project with a table in it', async () => {
    test.setTimeout(120_000); // setup waits for a fresh 30 s TOTP step
    execSync(process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin', { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    await setUpAndSignIn(page, { username: USERNAME, password: PW });
    await page.getByRole('complementary').getByRole('button', { name: 'New project' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Project name').fill(NAME);
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog.getByText(`“${NAME}” is ready`)).toBeVisible();
    password = await revealedPassword(page);
    await dialog.getByRole('button', { name: 'Go to project' }).click();
    outside("create table items (id bigint primary key, label text); insert into items select g, 'item ' || g from generate_series(1, 1500) g");
    outside('analyze items');
    expect(outside('select count(*) from items')).toBe('1500');
  });

  test('the sidebar link opens the editor and the breadcrumb reads Projects / <name> / SQL Editor', async () => {
    await page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'SQL Editor' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${NAME}/sql$`));
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveText(/^Projects\s*\/\s*\S+\s*\/\s*SQL Editor$/);
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(NAME);
    await expect(page.locator('header').getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('complementary', { name: 'Tables and saved queries' }).getByRole('button', { name: /^items/ })).toBeVisible();
  });

  test('run shows rows and types, as the project’s own user', async () => {
    await runSql(page, 'select id, label, current_user::text as who from items order by id limit 3');
    await expect(results(page).getByRole('status')).toHaveText(/^3 rows ·/);
    await expect(results(page).getByRole('columnheader', { name: 'id bigint' })).toBeVisible();
    await expect(results(page).getByRole('row').nth(1)).toContainText('item 1');
    await expect(results(page).getByRole('row').nth(1)).toContainText(DB);
  });

  test('a failing statement is underlined and explained', async () => {
    await runSql(page, 'select id\nfrom itms');
    await expect(results(page).getByRole('alert')).toContainText('relation "itms" does not exist');
    await expect(page.locator('.cm-sql-error')).toHaveText('itms');
  });

  test('cancel stops pg_sleep', async () => {
    await runSql(page, 'select pg_sleep(50)');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(results(page).getByRole('status')).toHaveText(/^Cancelled ·/);
    expect(outside("select count(*) from pg_stat_activity where usename = current_user and state = 'active' and query like 'select pg_sleep(50)%'")).toBe('0');
  });

  test('DELETE without WHERE asks first; Cancel keeps the rows; typing the name deletes them', async () => {
    outside('create table doomed as select g from generate_series(1, 1500) g');
    outside('analyze doomed');
    const dialog = page.getByRole('dialog', { name: 'This query deletes every row in doomed' });

    expectStatus(page, 409);
    await runSql(page, 'delete from doomed');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('1,500')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(outside('select count(*) from doomed')).toBe('1500');

    expectStatus(page, 409);
    await sqlEditor(page).press('ControlOrMeta+Enter');
    const confirm = dialog.getByRole('button', { name: 'Delete 1.5k rows' });
    await dialog.getByRole('textbox').fill(NAME.slice(0, -1));
    await expect(confirm).toBeDisabled();
    await dialog.getByRole('textbox').fill(NAME);
    await confirm.click();
    await expect(results(page).getByRole('status')).toHaveText(/^1,500 rows affected ·/);
    expect(outside('select count(*) from doomed')).toBe('0');
  });

  test('multi-statement: a failing third statement keeps nothing', async () => {
    await runSql(page, 'create table half_done (id int);\ninsert into half_done values (1);\nselect * from missing_table;');
    await expect(results(page).getByRole('alert')).toContainText('relation "missing_table" does not exist');
    await expect(results(page).getByRole('alert')).toContainText('nothing in this run was kept');
    expect(outside("select coalesce(to_regclass('public.half_done')::text, 'none')")).toBe('none');
  });

  test('a read-only tab refuses an UPDATE', async () => {
    await freshTab(page);
    await page.getByRole('radio', { name: 'Read-only' }).click();
    await runSql(page, "update items set label = 'changed' where id = 1");
    await expect(results(page).getByRole('alert')).toContainText('Not changed: this tab is read-only');
    expect(outside('select label from items where id = 1')).toBe('item 1');
  });

  test('save a query, reload, it is still there', async () => {
    await freshTab(page);
    await sqlEditor(page).fill('select count(*) as total from items');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Save query' });
    await dialog.getByLabel('Name').fill('Item count');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Item count' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Close Item count' }).click();
    await expect(page.getByRole('tab', { name: 'Item count' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Item count', exact: true }).click();
    await expect(sqlEditor(page)).toHaveText('select count(*) as total from items');
  });

  test('history lists the runs and reopens one', async () => {
    await page.getByRole('tab', { name: 'History' }).click();
    const runs = page.getByRole('list', { name: 'Past runs' }).getByRole('listitem');
    // Newest first; the DELETE that was cancelled in the dialog never ran, so it isn't here twice.
    await expect(runs.first()).toContainText('update items set label');
    await expect(runs.first()).toContainText('read-only');
    await expect(runs.filter({ hasText: 'delete from doomed' })).toHaveCount(1);
    await expect(runs.filter({ hasText: 'pg_sleep(50)' }).getByRole('img', { name: 'Cancelled' })).toBeVisible();
    await runs.filter({ hasText: 'select id, label' }).getByRole('button').click();
    await expect(sqlEditor(page)).toHaveText('select id, label, current_user::text as who from items order by id limit 3');
  });

  test('export CSV downloads the rows', async () => {
    await freshTab(page);
    await runSql(page, 'select id, label from items order by id');
    await expect(results(page).getByRole('status')).toHaveText(/^First 1,000 rows ·/);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
    expect(download.suggestedFilename()).toMatch(new RegExp(`^${NAME}-\\d{8}-\\d{4}\\.csv$`));
    const lines = (await readFile(await download.path(), 'utf8')).trimEnd().split('\r\n');
    // All 1,500, not only the 1,000 on screen.
    expect(lines).toHaveLength(1501);
    expect([lines[0], lines[1], lines[1500]]).toEqual(['id,label', '1,item 1', '1500,item 1500']);
  });

  test('the Activity log shows sql.run and sql.guard_override', async () => {
    await openSettingsPage(page, 'Activity log');
    const row = (action: string, text: string) =>
      page.getByRole('row').filter({ has: page.getByText(action, { exact: true }) }).filter({ hasText: NAME }).filter({ hasText: text });
    await expect(row('sql.guard_override', 'delete from doomed')).toHaveCount(1);
    await expect(row('sql.run', 'delete from doomed')).toHaveCount(1);
    // A read-only run changes nothing, so it isn't logged.
    await expect(row('sql.run', 'update items set label')).toHaveCount(0);
  });

  test('COPY through the browser is refused with a way out, and the dashboard stays up', async () => {
    await page.goto(`/projects/${NAME}/sql`);
    await freshTab(page);
    expectStatus(page, 400);
    await runSql(page, 'copy items to stdout');
    await expect(results(page)).toContainText('Use Export CSV, or psql');
    await runSql(page, 'select count(*) from items');
    await expect(results(page).getByRole('status')).toHaveText(/^1 row ·/);
  });

  test('two windows on one project share their tabs', async () => {
    await freshTab(page);
    await sqlEditor(page).fill('select 1 as from_the_first');
    const other = await context.newPage();
    const otherWatch = watchConsole(other);
    try {
      await other.goto(page.url());
      await expect(sqlEditor(other)).toHaveText('select 1 as from_the_first');
      const tabsBefore = await openTabs(page).count();
      await freshTab(other);
      await sqlEditor(other).fill('select 2 as from_the_second');
      await expect(openTabs(page)).toHaveCount(tabsBefore + 1);
      // The same tab, changed in the other window, shows the change here too; and the other way round.
      await sqlEditor(page).fill('select 3 as changed_here');
      await openTabs(other).nth(tabsBefore - 1).click();
      await expect(sqlEditor(other)).toHaveText('select 3 as changed_here');
      await sqlEditor(other).fill('select 4 as changed_there');
      await expect(sqlEditor(page)).toHaveText('select 4 as changed_there');
      otherWatch.assertClean();
    } finally {
      await other.close();
    }
    await page.reload();
    await expect(sqlEditor(page)).toHaveText('select 4 as changed_there');
  });
});
