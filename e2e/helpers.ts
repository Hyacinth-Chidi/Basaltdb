import { expect, type Page } from '@playwright/test';
import { generate } from 'otplib';

/** The setup token the dev server is started with (see playwright.config.ts). */
export const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? 'dev-setup-token-0123456789abcdef';

const STEP_SECONDS = 30;
const currentStep = (): number => Math.floor(Date.now() / 1000 / STEP_SECONDS);

// The server refuses a TOTP code whose 30 s step was already used, so remember the last step we spent.
let lastUsedStep = -1;

/**
 * A code for the current 30 s step, waiting first (up to 30 s) until that step is newer than the last
 * one this module handed out. Use it for every TOTP entry: setup's verify and each login.
 */
export async function nextTotpCode(secret: string): Promise<string> {
  while (currentStep() <= lastUsedStep) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const step = currentStep();
  const code = await generate({ secret, epoch: Math.floor(Date.now() / 1000) });
  lastUsedStep = step;
  return code;
}

/** Signs in on /login with username, password and a fresh TOTP code, then waits for /projects. */
export async function loginWithTotp(
  page: Page,
  { username, password, secret }: { username: string; password: string; secret: string },
): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByLabel('Code').fill(await nextTotpCode(secret));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/projects$/);
}

/** Logs out through the API (the browser context's cookies are shared), then checks the gate sends us to /login. */
export async function logout(page: Page): Promise<void> {
  const session = await page.request.get('/api/auth/session');
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  const res = await page.request.post('/api/auth/logout', { headers: { 'x-csrf-token': csrfToken } });
  expect(res.status()).toBe(204);
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
}
