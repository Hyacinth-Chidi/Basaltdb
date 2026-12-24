import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against a running stack: by default the dev servers
 * (`npm run dev:db`, `npm run dev:server`, `npm run dev:web`), or the Compose stack via E2E_BASE_URL.
 * Tests read the setup token from `process.env.E2E_SETUP_TOKEN ?? 'dev-setup-token-0123456789abcdef'`.
 */
export default defineConfig({
  testDir: '.',
  globalSetup: './global-setup.ts',
  outputDir: '../test-results/e2e',
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { outputFolder: '../playwright-report', open: 'never' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
  },
  // E2E_CHANNEL=chrome (or msedge) uses the browser already installed instead of Playwright's own.
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], ...(process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {}) } }],
});
