import { expect, test } from '@playwright/test';
import { SETUP_TOKEN, loginWithTotp, logout, nextTotpCode } from './helpers';

const USERNAME = 'owner';
const PW = 'correct horse battery staple';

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
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText("That setup token doesn't match")).toBeVisible();
  });

  test('completes first-run setup', async ({ page }) => {
    await page.goto('/setup');
    await page.getByLabel('Setup token').fill(SETUP_TOKEN);
    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password', { exact: true }).fill(PW);
    await page.getByLabel('Confirm password').fill(PW);
    await page.getByRole('button', { name: 'Continue' }).click();

    secret = (await page.getByTestId('totp-secret').innerText()).replace(/\s/g, '');
    await page.getByLabel('6-digit code').fill(await nextTotpCode(secret));
    await page.getByRole('button', { name: 'Verify' }).click();

    await expect(page.getByTestId('recovery-code')).toHaveCount(10);
    codes = (await page.getByTestId('recovery-code').allInnerTexts()).map((c) => c.trim());
    expect(codes).toHaveLength(10);
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await page.getByLabel('I saved these codes somewhere safe').check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByTestId('secret-key')).toHaveText(/^[A-Za-z0-9+/]{43}=$/);
    await page.getByLabel('I saved the recovery kit').check();
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page).toHaveURL(/\/projects$/);
  });

  test('logs out and back in with TOTP, then with a recovery code', async ({ page }) => {
    // Each test gets a fresh browser context, so this one starts signed out.
    test.setTimeout(120_000); // nextTotpCode may wait for a fresh 30 s TOTP step (the server refuses reused steps)
    await page.goto('/login');

    // The one wrong-code attempt; the successful login below resets the IP's throttle counter.
    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password').fill(PW);
    await page.getByLabel('Code').fill('000000');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Wrong username, password or code.')).toBeVisible();

    await loginWithTotp(page, { username: USERNAME, password: PW, secret });
    // Task 13 adds the user menu; until then log out through the API.
    await logout(page);

    await page.getByLabel('Username').fill(USERNAME);
    await page.getByLabel('Password').fill(PW);
    await page.getByLabel('Code').fill(codes[0]!);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/projects$/);
  });
});
