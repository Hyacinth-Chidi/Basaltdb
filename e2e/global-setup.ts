import { execSync } from 'node:child_process';
import path from 'node:path';
import type { FullConfig } from '@playwright/test';

/** Every run starts at first-run setup: remove the admin account before any test runs. */
export default function globalSetup(config: FullConfig): void {
  const command = process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin';
  // The config lives in e2e/, so the repo root is one level up.
  const repoRoot = config.configFile ? path.resolve(path.dirname(config.configFile), '..') : process.cwd();
  execSync(command, { cwd: repoRoot, stdio: 'inherit' });
}
