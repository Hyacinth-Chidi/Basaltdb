import { execSync } from 'node:child_process';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { CAN_PSQL, deleteProjects, psqlOnNet, revealedPassword, setUpAndSignIn, test, watchConsole, type ConsoleWatch } from './helpers';

const RUN = Date.now().toString(36);
const NAME = `e2e-m6-${RUN}`;
const DB = NAME.replaceAll('-', '_');
const SHOTS = process.env.E2E_SHOTS;

test.use({ viewport: { width: 1440, height: 900 } });

let context: BrowserContext;
let page: Page;
let watch: ConsoleWatch;
let password = '';
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `m6-${name}.png`) }); };
const outside = (sql: string): string => psqlOnNet(`postgresql://${DB}:${encodeURIComponent(password)}@basalt-pg18:5432/${DB}`, sql);
const cell = (row: number, column: number) => page.getByRole('row').nth(row).getByRole('cell').nth(column);
/** The line under the open table's rows. */
const footer = () => page.getByRole('region', { name: 'orders' }).getByRole('status').last();

test.describe.serial('M6: tables, monitoring, Ctrl K', () => {
  test.skip(!CAN_PSQL, 'needs the Compose stack, or E2E_PSQL and E2E_PG_ENDPOINT');

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    watch = watchConsole(page);
  });
  test.afterEach(() => { watch.assertClean(); });
  test.afterAll(async () => {
    try {
      await deleteProjects(context.request, 'e2e-m6-');
    } finally {
      await context.close();
    }
  });

  test('signs in and makes a project with tables', async () => {
    test.setTimeout(120_000); // setup waits for a fresh 30 s TOTP step
    execSync(process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin', { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    await setUpAndSignIn(page, { username: 'owner', password: 'correct horse battery staple' });
    await page.getByRole('complementary').getByRole('button', { name: 'New project' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Project name').fill(NAME);
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog.getByText(`“${NAME}” is ready`)).toBeVisible();
    password = await revealedPassword(page);
    await dialog.getByRole('button', { name: 'Go to project' }).click();
    outside(`create table orders (id bigint primary key, status text, total numeric(10,2), note text);
      insert into orders select g, (array['paid','sent','open'])[1 + g % 3], g * 1.5, case when g % 5 = 0 then null else '50% off ' || g end from generate_series(1, 120) g;
      create table "Odd ""Name""" ("Col %" text); insert into "Odd ""Name""" values ('x'); analyze`);
  });

  test('looks through a table: pages, sort, Back', async () => {
    await page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Tables' }).click();
    await expect(page.getByText('Pick a table')).toBeVisible();
    await page.getByRole('complementary', { name: 'Tables' }).getByRole('button', { name: /^orders/ }).click();
    await expect(footer()).toHaveText('Rows 1–50');
    await expect(cell(1, 1)).toHaveText('1');
    await shot('tables');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(footer()).toHaveText('Rows 51–100');
    await expect(cell(1, 0)).toHaveText('51');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(footer()).toHaveText('Rows 101–120');
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled();
    await page.goBack();
    await expect(footer()).toHaveText('Rows 51–100');
    await page.getByTitle('Sort by total').click();
    await page.getByTitle('Sort by total').click();
    await expect(page.getByRole('columnheader', { name: /total/ })).toHaveAttribute('aria-sort', 'descending');
    await expect(cell(1, 1)).toHaveText('120');
    await page.reload();
    await expect(cell(1, 1)).toHaveText('120');
  });

  test('filters, says what a filter can’t do, and opens the same rows in the editor', async () => {
    await page.getByLabel('Filter column').selectOption('note');
    await page.getByLabel('Filter operator').selectOption('contains');
    await page.getByLabel('Filter value').fill('50% off 11');
    await page.getByRole('button', { name: 'Add filter' }).click();
    // 11, 111–119 without 115 (its note is NULL).
    await expect(footer()).toHaveText('Rows 1–9');
    expect(page.url()).not.toContain('off');
    await page.getByLabel('Filter column').selectOption('id');
    await page.getByLabel('Filter operator').selectOption('gt');
    await page.getByLabel('Filter value').fill('abc');
    watch.expectStatus(400);
    await page.getByRole('button', { name: 'Add filter' }).click();
    await expect(page.getByRole('alert')).toContainText('can’t use that filter value');
    await shot('tables-filter');
    await page.getByRole('button', { name: 'Remove filter: id > abc' }).click();
    await expect(footer()).toHaveText('Rows 1–9');

    await page.getByRole('button', { name: 'Open in SQL Editor' }).click();
    await expect(page).toHaveURL(/\/sql$/);
    await expect(page.getByRole('tab', { selected: true }).first()).toContainText('orders');
    await page.getByRole('textbox', { name: 'SQL', exact: true }).press('ControlOrMeta+Enter');
    await expect(page.getByRole('region', { name: 'Results' }).getByRole('status')).toHaveText(/^9 rows ·/);
  });

  test('Ctrl K goes to a table with an odd name, from inside the editor', async () => {
    await page.getByRole('textbox', { name: 'SQL', exact: true }).click();
    await page.keyboard.press('ControlOrMeta+k');
    const box = page.getByRole('combobox', { name: 'Search projects, tables and pages' });
    await expect(box).toBeFocused();
    await shot('palette');
    await box.fill('odd');
    await expect(page.getByRole('listbox', { name: 'Results' }).getByRole('option')).toHaveCount(1);
    await box.press('Enter');
    await expect(page.getByRole('heading', { level: 2, name: 'Odd "Name"' })).toBeVisible();
    await expect(cell(1, 1)).toHaveText('x');
    await page.keyboard.press('ControlOrMeta+k');
    await expect(box).toBeVisible();
    await box.press('Escape');
    await expect(box).toBeHidden();
    await page.keyboard.press('ControlOrMeta+k');
    await box.fill('monitoring');
    await box.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Monitoring' })).toBeVisible();
  });

  test('Monitoring shows figures and charts, and reads them by keyboard', async () => {
    test.setTimeout(100_000); // a new project's first sample takes up to a minute
    await expect(page.getByText('Cache hits')).toBeVisible();
    await expect(page.getByRole('slider', { name: /^Connections, last 24 hours/ })).toBeVisible();
    // The sampler runs once a minute.
    const storage = page.getByRole('slider', { name: /^Storage, last 30 days/ });
    await expect(async () => {
      await page.reload();
      await expect(storage).toHaveAttribute('aria-valuetext', /MB$/, { timeout: 2_000 });
    }).toPass({ timeout: 75_000, intervals: [5_000] });
    await storage.press('ArrowLeft');
    await shot('monitoring');
    await page.getByRole('radiogroup', { name: 'Connections: show as' }).getByRole('radio', { name: 'Table' }).click();
    await expect(page.getByRole('region', { name: 'Connections, as a table' }).getByRole('columnheader', { name: 'Highest' })).toBeVisible();
    await expect(page.getByText('Nothing is running.')).toBeVisible();
  });

  test('cancels a query that is running', async () => {
    const other = await context.newPage();
    await other.goto(`/projects/${NAME}/sql`);
    await other.getByRole('button', { name: 'New query' }).click();
    await other.getByRole('textbox', { name: 'SQL', exact: true }).fill("select pg_sleep(60), 'slow one'");
    await other.getByRole('textbox', { name: 'SQL', exact: true }).press('ControlOrMeta+Enter');
    await page.bringToFront();
    const stop = page.getByRole('button', { name: /^Cancel query: select pg_sleep\(60\)/ });
    await expect(stop).toBeVisible({ timeout: 10_000 });
    await shot('running');
    await stop.click();
    await expect(page.getByText('Query cancelled')).toBeVisible();
    await expect(other.getByRole('region', { name: 'Results' }).getByRole('status')).toHaveText(/^(Cancelled|Failed) ·/);
    await other.close();
  });
});
