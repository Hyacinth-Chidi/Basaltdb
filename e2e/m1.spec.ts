import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { SETUP_TOKEN, expectStatus, loginWithTotp, nextTotpCode, openSettingsPage, test, watchConsole, type ConsoleWatch } from './helpers';

const USERNAME = 'owner';
const PW = 'correct horse battery staple';

// The visual sign-off screenshots (Task 15) are taken as the flow passes each screen, at desktop size.
test.use({ viewport: { width: 1440, height: 900 } });
const SHOTS = path.resolve(__dirname, '../test-results/m1');
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png` });

let secret = '';
let codes: string[] = [];

test.describe.serial('M1: first-run setup and login', () => {
  test('rejects a wrong setup token', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/setup$/);
    await page.getByLabel('Setup token').fill('x'.repeat(32));
    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password', { exact: true }).fill(PW);
    await page.getByLabel('Confirm password').fill(PW);
    expectStatus(page, 403); // the deliberate wrong token
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText("That setup token doesn't match")).toBeVisible();
  });

  test('completes first-run setup', async ({ page }) => {
    await page.goto('/setup');
    await expect(page.getByLabel('Setup token')).toBeVisible();
    await shot(page, 'setup-1-account');
    await page.getByLabel('Setup token').fill(SETUP_TOKEN);
    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password', { exact: true }).fill(PW);
    await page.getByLabel('Confirm password').fill(PW);
    await page.getByRole('button', { name: 'Continue' }).click();

    secret = (await page.getByTestId('totp-secret').innerText()).replace(/\s/g, '');
    await shot(page, 'setup-2-authenticator');
    await page.getByLabel('6-digit code').fill(await nextTotpCode(secret));
    await page.getByRole('button', { name: 'Verify' }).click();

    await expect(page.getByTestId('recovery-code')).toHaveCount(10);
    codes = (await page.getByTestId('recovery-code').allInnerTexts()).map((c) => c.trim());
    expect(codes).toHaveLength(10);
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await shot(page, 'setup-3-recovery-codes');
    await page.getByLabel('I saved these codes somewhere safe').check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByTestId('secret-key')).toHaveText(/^[A-Za-z0-9+/]{43}=$/);
    await shot(page, 'setup-4-recovery-kit');
    await page.getByLabel('I saved the recovery kit').check();
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page).toHaveURL(/\/projects$/);
  });

  test('logs out and back in with TOTP, then with a recovery code', async ({ page }) => {
    // Each test gets a fresh browser context, so this one starts signed out.
    test.setTimeout(120_000); // nextTotpCode may wait for a fresh 30 s TOTP step (the server refuses reused steps)
    await page.goto('/login');
    await expect(page.getByLabel('Username')).toBeVisible();
    await shot(page, 'login');

    // The one wrong-code attempt; the successful login below resets the IP's throttle counter.
    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password').fill(PW);
    await page.getByLabel('Code').fill('000000');
    expectStatus(page, 401); // the deliberate wrong code
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Wrong username, password or code.')).toBeVisible();

    await loginWithTotp(page, { username: USERNAME, password: PW, secret });
    await page.getByRole('button', { name: /account menu/i }).click();
    await page.getByRole('menuitem', { name: 'Log out' }).click();
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password').fill(PW);
    await page.getByLabel('Code').fill(codes[0]!);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/projects$/);
  });

  // One signed-in page for the whole group: every TOTP login can wait up to 30 s for a fresh step,
  // so the group logs in once and its tests run in order against the same page (ruling R17).
  test.describe('signed-in pages', () => {
    let context: BrowserContext;
    let page: Page;
    let watch: ConsoleWatch;
    const others: BrowserContext[] = [];

    test.beforeAll(async ({ browser }) => {
      context = await browser.newContext();
      page = await context.newPage();
      watch = watchConsole(page);
    });

    // The shared page and the extra contexts are not the guarded default `page`: check them per test.
    test.afterEach(() => {
      watch.assertClean();
    });

    test.afterAll(async () => {
      for (const other of others) await other.close();
      await context.close();
    });

    test('shows the Projects empty state and server strip', async () => {
      test.setTimeout(90_000); // loginWithTotp may wait for a fresh 30 s TOTP step
      await loginWithTotp(page, { username: USERNAME, password: PW, secret });
      await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
      await expect(page.getByText('Create your first project')).toBeVisible();
      // Since M3 the Projects strip's fourth card is last night's backups (Server health keeps the servers card).
      await expect(page.getByText('Last night’s backups', { exact: true })).toBeVisible();
      await expect(page.getByText('2 Postgres servers · 2 online')).toBeVisible();
      await shot(page, 'projects');
    });

    test('lists both dev servers as online on Server health', async () => {
      await page.getByRole('link', { name: 'Server health' }).click();
      await expect(page.getByRole('heading', { name: 'Server health' })).toBeVisible();
      await expect(page.getByRole('row', { name: /basalt-pg17.*Postgres 17.*Online/ })).toBeVisible();
      await expect(page.getByRole('row', { name: /basalt-pg18.*Postgres 18.*primary.*Online/ })).toBeVisible();
      await shot(page, 'server-health');
    });

    test('logs out other sessions from Settings', async ({ browser }) => {
      test.setTimeout(90_000); // the second login may wait for a fresh 30 s TOTP step
      await openSettingsPage(page, 'Postgres versions');
      await expect(page.getByText('BASALT_PG_VERSIONS=17,18,19')).toBeVisible();
      await shot(page, 'settings');
      await openSettingsPage(page, 'Account');

      // Earlier tests left sessions behind (setup's, the recovery-code login's): clear them first,
      // so the count below is exactly the one session this test opens.
      await page.getByRole('button', { name: 'Log out other sessions' }).click();
      const cleared = page.getByText(/^Logged out \d+ other sessions?$/);
      await expect(cleared).toBeVisible();
      await expect(cleared).toBeHidden(); // so it can't be mistaken for the toast checked below

      const other = await browser.newContext();
      others.push(other);
      const p2 = await other.newPage();
      const watch2 = watchConsole(p2);
      await loginWithTotp(p2, { username: USERNAME, password: PW, secret });

      await page.getByRole('button', { name: 'Log out other sessions' }).click();
      await expect(page.getByText('Logged out 1 other session', { exact: true })).toBeVisible();
      await p2.reload();
      await expect(p2).toHaveURL(/\/login$/);
      watch2.assertClean();
    });

    test('logs out from the avatar menu', async () => {
      await page.getByRole('button', { name: /account menu/i }).click();
      await page.getByRole('menuitem', { name: 'Log out' }).click();
      await expect(page).toHaveURL(/\/login$/);
    });
  });
});
