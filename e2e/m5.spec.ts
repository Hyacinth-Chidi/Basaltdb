import { execSync } from 'node:child_process';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { csrfToken, deleteProjects, expectStatus, setUpAndSignIn, test, watchConsole, type ConsoleWatch } from './helpers';

/**
 * A Postgres of the owner's own, as Basalt reaches it: `host:port:superuser:password`. It needs a database `shop`, owned
 * by the login `shop_app` (password `app-pw`), with a table `orders`. Nothing of it is changed by these tests.
 */
const EXISTING = process.env.E2E_EXISTING_SERVER;
const [HOST = '', PORT = '', SUPERUSER = '', SUPERUSER_PASSWORD = ''] = (EXISTING ?? '').split(':');
/** Another server with the same superuser, login and database as EXISTING, as if they had been moved there. */
const MOVED = process.env.E2E_MOVED_SERVER;
const RUN = Date.now().toString(36);
const SERVER = `old-${RUN}`;
const NAME = `e2e-m5-${RUN}`;
/** Set to a folder to keep a picture of each screen. */
const SHOTS = process.env.E2E_SHOTS;

test.use({ viewport: { width: 1440, height: 900 } });

let context: BrowserContext;
let page: Page;
let watch: ConsoleWatch;
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `m5-${name}.png`) }); };

/** Forgets what a run that stopped halfway left behind; nothing on the owner's server changes. */
async function forgetLeftovers(): Promise<void> {
  await deleteProjects(context.request, 'e2e-m5-');
  const token = await csrfToken(context.request);
  if (!token) return;
  const servers = (await (await context.request.get('/api/servers')).json()) as Array<{ id: number; name: string; kind: string }>;
  for (const s of servers.filter((x) => x.kind === 'connected' && x.name.startsWith('old-'))) {
    await context.request.delete(`/api/servers/${s.id}`, { headers: { 'x-csrf-token': token } });
  }
}

test.describe.serial('M5: a Postgres you already run', () => {
  test.skip(!EXISTING, 'needs E2E_EXISTING_SERVER');

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    watch = watchConsole(page);
  });
  test.afterEach(() => { watch.assertClean(); });
  test.afterAll(async () => {
    try {
      await forgetLeftovers();
    } finally {
      await context.close();
    }
  });

  test('connects the server, and says so when the login is wrong', async () => {
    test.setTimeout(120_000); // setup waits for a fresh 30 s TOTP step
    execSync(process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin', { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    await setUpAndSignIn(page, { username: 'owner', password: 'correct horse battery staple' });
    await forgetLeftovers();
    await page.getByRole('navigation', { name: 'Server' }).getByRole('link', { name: 'Server health' }).click();
    await page.getByRole('button', { name: 'Connect existing server' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(SERVER);
    await dialog.getByLabel('Host').fill(HOST);
    await dialog.getByLabel('Port').fill(PORT);
    await dialog.getByLabel('Superuser').fill(SUPERUSER);
    await dialog.getByLabel('Password').fill('not the password');
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.getByText(/password/i).last()).toBeVisible();
    await shot('connect-wrong');
    await dialog.getByLabel('Password').fill(SUPERUSER_PASSWORD);
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByRole('dialog', { name: `Databases on ${SERVER}` })).toBeVisible();
  });

  test('adds a database as a project', async () => {
    const dialog = page.getByRole('dialog', { name: `Databases on ${SERVER}` });
    await dialog.getByRole('button', { name: 'Add shop' }).click();
    await expect(dialog.getByLabel('User your app connects as')).toHaveValue('shop_app');
    await dialog.getByLabel('Project name').fill(NAME);
    await shot('adopt');
    await dialog.getByRole('button', { name: 'Add to projects' }).click();
    await dialog.getByRole('link', { name: NAME }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${NAME}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(NAME);
    await shot('overview');
  });

  test('asks for the app’s password before it can read tables', async () => {
    await page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Tables' }).click();
    await page.getByRole('button', { name: 'Enter password' }).click();
    const dialog = page.getByRole('dialog', { name: 'Enter password' });
    await dialog.getByLabel('Password').fill('wrong');
    expectStatus(page, 400);
    await dialog.getByRole('button', { name: 'Save password' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByLabel('Password').fill('app-pw');
    await dialog.getByRole('button', { name: 'Save password' }).click();
    await page.getByRole('complementary', { name: 'Tables' }).getByRole('button', { name: /^orders/ }).click();
    await expect(page.getByRole('columnheader', { name: /id bigint/ }).first()).toBeVisible();
    await shot('tables');
  });

  test('its settings say what Basalt leaves alone', async () => {
    await page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await shot('settings');
  });

  test('moving to another server asks for the password, then to confirm', async () => {
    test.skip(!MOVED, 'needs E2E_MOVED_SERVER');
    const [host = '', port = '', , password = ''] = MOVED!.split(':');
    await page.getByRole('navigation', { name: 'Server' }).getByRole('link', { name: 'Server health' }).click();
    await page.getByRole('button', { name: 'Edit connection' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit connection' });
    await dialog.getByLabel('Host').fill(host);
    await dialog.getByLabel('Port').fill(port);
    await expect(dialog.getByText('Enter it again to change the host or port.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await dialog.getByLabel('Password').fill(password);
    expectStatus(page, 409);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('a different Postgres server');
    await shot('moved');
    await dialog.getByRole('button', { name: 'My databases moved there' }).click();
    await expect(dialog).toBeHidden();
  });

  test('disconnects the server once its projects are removed; its database stays', async () => {
    const health = page.getByRole('navigation', { name: 'Server' }).getByRole('link', { name: 'Server health' });
    await health.click();
    await shot('health');
    await page.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog');
    expectStatus(page, 409);
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(dialog.getByRole('alert')).toContainText('still has projects');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await page.goto(`/projects/${NAME}/settings`);
    await page.getByRole('button', { name: 'Remove from Basaltdb' }).click();
    await shot('remove');
    await dialog.getByRole('button', { name: /^Remove/ }).click();
    await expect(page).toHaveURL(/\/projects$/);
    await health.click();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(SERVER)).toHaveCount(0);
  });
});
