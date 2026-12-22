import { expect, test as base, type Page } from '@playwright/test';
import { generate } from 'otplib';

/** The setup token the dev server is started with (see playwright.config.ts). */
export const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? 'dev-setup-token-0123456789abcdef';

const STEP_SECONDS = 30;
const currentStep = (): number => Math.floor(Date.now() / 1000 / STEP_SECONDS);

// The server refuses a TOTP code whose 30 s step was already used, so remember the last step we spent.
let lastUsedStep = -1;

// The server accepts the previous, current or next step (±30 s). The margin is no longer needed for a lagging
// server clock, but it is harmless: wait until we are this many seconds into the step before generating.
const STEP_MARGIN_SECONDS = 3;
const secondsIntoStep = (): number => (Date.now() / 1000) % STEP_SECONDS;

/**
 * A code for the current 30 s step, waiting first (up to ~33 s) until that step is newer than the last
 * one this module handed out and we are past the margin. Use it for every TOTP entry: setup's verify and each login.
 */
export async function nextTotpCode(secret: string): Promise<string> {
  while (currentStep() <= lastUsedStep || secondsIntoStep() < STEP_MARGIN_SECONDS) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const step = currentStep();
  const code = await generate({ secret, epoch: Math.floor(Date.now() / 1000) });
  lastUsedStep = step;
  return code;
}

/**
 * Console guard (ruling R16): the real server sends a CSP, and a violation ("Refused to load...",
 * "violates the following Content Security Policy directive") is logged as a console error, as is any
 * uncaught page error. Every test must finish with none. The only exception is the browser's
 * "Failed to load resource: the server responded with a status of NNN" line for a response the test
 * provoked on purpose (e.g. the 401 of a wrong-code login): declare each with expectStatus(page, NNN),
 * which allows exactly that status, once per call. Anything else, or one more than declared, is fatal.
 */
export interface ConsoleWatch {
  /** Allow `count` network-status console errors with exactly this status. */
  expectStatus(status: number, count?: number): void;
  /** Fails if an unexpected error was collected since the last call, then resets. */
  assertClean(): void;
}

const STATUS_LINE = /^Failed to load resource: the server responded with a status of (\d{3})\b/;
const watches = new WeakMap<Page, ConsoleWatch>();

export function watchConsole(page: Page): ConsoleWatch {
  let errors: string[] = [];
  const allowed = new Map<number, number>();
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const status = STATUS_LINE.exec(msg.text())?.[1];
    const left = status ? (allowed.get(Number(status)) ?? 0) : 0;
    if (left > 0) allowed.set(Number(status), left - 1);
    else errors.push(`console.error: ${msg.text()} (${msg.location().url})`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  const watch: ConsoleWatch = {
    expectStatus: (status, count = 1) => void allowed.set(status, (allowed.get(status) ?? 0) + count),
    assertClean: () => {
      const found = errors;
      errors = [];
      allowed.clear();
      expect(found, 'unexpected console errors / CSP violations').toEqual([]);
    },
  };
  watches.set(page, watch);
  return watch;
}

/** Declares a deliberately provoked response status on a page that is being watched. */
export function expectStatus(page: Page, status: number, count = 1): void {
  watches.get(page)?.expectStatus(status, count);
}

/** `test` whose default `page` is console-guarded; use it instead of @playwright/test's. */
export const test = base.extend({
  page: async ({ page }, use) => {
    const watch = watchConsole(page);
    await use(page);
    watch.assertClean();
  },
});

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

export interface Credentials {
  username: string;
  password: string;
  secret: string;
}

/**
 * Runs first-run setup (the stack must be at first-run state) and leaves the page signed in on /projects.
 * Returns the credentials, including the TOTP secret, so later tests can sign in again.
 */
export async function setUpAndSignIn(
  page: Page,
  account: { username: string; password: string },
): Promise<Credentials> {
  await page.goto('/setup');
  await page.getByLabel('Setup token').fill(SETUP_TOKEN);
  await page.getByLabel('Username').fill(account.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByLabel('Confirm password').fill(account.password);
  await page.getByRole('button', { name: 'Continue' }).click();

  const secret = (await page.getByTestId('totp-secret').innerText()).replace(/\s/g, '');
  await page.getByLabel('6-digit code').fill(await nextTotpCode(secret));
  await page.getByRole('button', { name: 'Verify' }).click();

  await expect(page.getByTestId('recovery-code')).toHaveCount(10);
  await page.getByLabel('I saved these codes somewhere safe').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('I saved the recovery kit').check();
  await page.getByRole('button', { name: 'Finish setup' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  return { ...account, secret };
}

/**
 * Opens a Settings page through the sidebar: the Settings chevron if the submenu is closed, then the page's link.
 * The heading check waits for the page, so a following step never races the navigation.
 */
export async function openSettingsPage(page: Page, label: string): Promise<void> {
  const server = page.getByRole('navigation', { name: 'Server' });
  const toggle = server.getByRole('button', { name: 'Settings pages' });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await server.getByRole('link', { name: label, exact: true }).click();
  await expect(page.getByRole('heading', { name: label, level: 1 })).toBeVisible();
}
