import { execSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import {
  CAN_PSQL, compose, csrfToken, deleteProjects, openSettingsPage, psqlOnNet, revealedPassword, setUpAndSignIn, test, watchConsole,
  type ConsoleWatch,
} from './helpers';

// Every step needs the real stack with the e2e override (MinIO on `edge`, see deploy/docker-compose.e2e.yml).
// Without Docker: E2E_S3_URL, an S3 server with the same login, and E2E_BACKUP_DIR, the dashboard's backup folder.
const COMPOSE = process.env.E2E_COMPOSE === '1';
const BACKUP_DIR = process.env.E2E_BACKUP_DIR ?? '/var/lib/basalt/backups';
const CAN_RUN = COMPOSE || (CAN_PSQL && process.env.E2E_S3_URL !== undefined && process.env.E2E_BACKUP_DIR !== undefined);
const USERNAME = 'owner';
const PW = 'correct horse battery staple';
// The throwaway MinIO's dev credentials (deploy/docker-compose.e2e.yml).
const MINIO = { user: 'basalt-e2e', secret: 'basalt-e2e-secret-0123456789', hostUrl: process.env.E2E_S3_URL ?? 'http://127.0.0.1:9000', appUrl: process.env.E2E_S3_URL ?? 'http://minio:9000' };

test.use({ viewport: { width: 1440, height: 900 } });

/** Unique per run; a valid project name (3–40, lowercase, starts with a letter). */
const RUN = Date.now().toString(36);
const NAME = `e2e-m3-${RUN}`;
const DB = NAME.replaceAll('-', '_');
const BUCKET = `e2e-m3-${RUN}`;

let context: BrowserContext;
let page: Page;
let watch: ConsoleWatch;
let password = '';
let restoredName = '';

const vpsUrl = (role: string, pw: string, db: string): string => `postgresql://${role}:${encodeURIComponent(pw)}@basalt-pg18:5432/${db}`;
const rows = (): string => psqlOnNet(vpsUrl(DB, password, DB), 'select count(*) from items');
const s3 = (): S3Client =>
  new S3Client({ endpoint: MINIO.hostUrl, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: MINIO.user, secretAccessKey: MINIO.secret } });

/** Opens a project's page through the sidebar. */
async function openProjectPage(p: Page, name: string, link: 'Overview' | 'Backups' | 'Settings'): Promise<void> {
  await p.goto(`/projects/${name}`);
  await expect(p.getByRole('heading', { name })).toBeVisible();
  if (link !== 'Overview') {
    await p.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: link }).click();
    await expect(p.getByRole('heading', { name: link, level: 1 })).toBeVisible();
  }
}

/**
 * Clicks Back up now and waits until the table shows `done` finished backups. It first waits for the `done - 1`
 * already there, so a table still loading can't be mistaken for the new backup having finished.
 */
async function backUpNow(p: Page, done: number): Promise<void> {
  const rows = p.getByRole('row').filter({ hasText: '✓ Done' });
  await expect(rows).toHaveCount(done - 1);
  await p.getByRole('button', { name: 'Back up now' }).click();
  await expect(rows).toHaveCount(done, { timeout: 120_000 });
}

test.describe.serial('M3: backups, storage and restore', () => {
  test.skip(!CAN_RUN, 'needs the Compose stack with deploy/docker-compose.e2e.yml');

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
    page = await context.newPage();
    watch = watchConsole(page);
  });

  test.afterEach(() => {
    watch.assertClean();
  });

  test.afterAll(async () => {
    // Leave the stack as we found it, so the run is repeatable: no e2e projects, storage back on this VPS.
    try {
      await deleteProjects(context.request, 'e2e-m3-');
      const token = await csrfToken(context.request);
      if (token) await context.request.put('/api/backups/storage', { headers: { 'x-csrf-token': token }, data: { mode: 'local' } });
    } finally {
      await context.close();
    }
  });

  test('signs in; Settings → Backups shows This VPS with nothing to set up, and there is no top menu', async () => {
    test.setTimeout(120_000); // setup waits for a fresh 30 s TOTP step
    execSync(process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin', { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    await setUpAndSignIn(page, { username: USERNAME, password: PW });

    // No top menu: the bar above the page holds only the breadcrumb, with no other menu and no buttons.
    await expect(page.locator('header nav:not([aria-label="Breadcrumb"])')).toHaveCount(0);
    await expect(page.locator('header').getByRole('button')).toHaveCount(0);
    await openSettingsPage(page, 'Backups');
    await expect(page.getByRole('radio', { name: 'This VPS' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('This VPS only').first()).toBeVisible();
    await expect(page.getByLabel('Folder on the VPS')).toHaveValue(BACKUP_DIR);
  });

  test('creates a project and puts rows in it', async () => {
    test.setTimeout(120_000);
    await page.goto('/projects');
    await page.getByRole('complementary').getByRole('button', { name: 'New project' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Project name').fill(NAME);
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog.getByText(`“${NAME}” is ready`)).toBeVisible();
    password = await revealedPassword(page);
    await dialog.getByRole('button', { name: 'Go to project' }).click();

    psqlOnNet(vpsUrl(DB, password, DB), 'create table items (id int primary key); insert into items select generate_series(1, 3)');
    expect(rows()).toBe('3');
  });

  test('Back up now finishes, and the dump is in the backups volume', async () => {
    test.setTimeout(180_000);
    await openProjectPage(page, NAME, 'Backups');
    await backUpNow(page, 1);
    const files = COMPOSE
      ? compose(['exec', '-T', 'basalt-app', 'ls', `${BACKUP_DIR}/projects/${NAME}`]).split('\n').filter(Boolean)
      : readdirSync(path.join(BACKUP_DIR, 'projects', NAME));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.dump$/);
  });

  test('Download gives a pg_dump custom-format file', async () => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /^Download/ }).first().click()]);
    const file = await download.path();
    const head = (await readFile(file)).subarray(0, 5).toString('latin1');
    expect(head).toBe('PGDMP');
  });

  test('Restore as new creates a project with the rows', async () => {
    test.setTimeout(180_000);
    await page.getByRole('button', { name: /^Restore…/ }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('radio', { name: /Into a new database/ })).toBeChecked();
    // The new project's name is shown, not typed: the base name (cut to 18) and the backup's time in the server's TZ.
    const shownName = dialog.getByText(new RegExp(`^${NAME.slice(0, 18)}-restore-\\d{8}-\\d{4}$`));
    await expect(shownName).toBeVisible();
    restoredName = (await shownName.textContent()) ?? '';
    await dialog.getByRole('button', { name: 'Restore into new database' }).click();
    await expect(dialog.getByText(/Restored into/)).toBeVisible({ timeout: 150_000 });
    await dialog.getByRole('button', { name: 'Open new project' }).click();
    await expect(page.getByRole('heading', { name: restoredName })).toBeVisible();

    const restoredPw = await revealedPassword(page);
    const restoredDb = restoredName.replaceAll('-', '_');
    expect(psqlOnNet(vpsUrl(restoredDb, restoredPw, restoredDb), 'select count(*) from items')).toBe('3');
    // The restored tables belong to the project's own user, never to the admin.
    expect(psqlOnNet(vpsUrl(restoredDb, restoredPw, restoredDb), "select tableowner from pg_tables where tablename = 'items'")).toBe(restoredDb);
  });

  test("turning a project's nightly backups off shows the notice and Off in the Projects list, then back on", async () => {
    await openProjectPage(page, NAME, 'Backups');
    await page.getByRole('switch', { name: 'Nightly backups on' }).click();
    await expect(page.getByRole('switch', { name: 'Nightly backups off' })).toBeVisible();
    await expect(page.getByText(/nightly backups are off/i).first()).toBeVisible();
    await page.goto('/projects');
    await expect(page.getByRole('row').filter({ hasText: NAME }).filter({ hasNotText: 'restore' })).toContainText('Off');
    await openProjectPage(page, NAME, 'Backups');
    await page.getByRole('switch', { name: 'Nightly backups off' }).click();
    await expect(page.getByRole('switch', { name: 'Nightly backups on' })).toBeVisible();
  });

  test('Other S3: a wrong secret saves nothing; the right one tests ok and saves', async () => {
    const client = s3();
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
    client.destroy();

    await openSettingsPage(page, 'Backups');
    // The schedule card has a Save button too: use the storage card's.
    const storage = page.locator('#where-backups-go');
    await page.getByRole('radio', { name: 'Other S3' }).click();
    await page.getByLabel('Endpoint').fill(MINIO.appUrl);
    await page.getByLabel('Region').fill('us-east-1');
    await page.getByLabel('Bucket').fill(BUCKET);
    await page.getByLabel('Access key ID').fill(MINIO.user);
    await page.getByLabel('Secret access key').fill('wrong-secret');
    watch.expectStatus(502);
    await storage.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(storage.getByRole('alert')).toContainText('nothing was saved', { timeout: 30_000 });
    await expect(page.getByText('This VPS only').first()).toBeVisible();

    await page.getByLabel('Secret access key').fill(MINIO.secret);
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText(/^✓ /).first()).toBeVisible({ timeout: 30_000 });
    await storage.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('This VPS only')).toHaveCount(0);
  });

  test('a new backup goes to the bucket; Replace from the first (local) backup brings the old rows back', async () => {
    test.setTimeout(300_000);
    psqlOnNet(vpsUrl(DB, password, DB), 'insert into items select generate_series(4, 5)');
    expect(rows()).toBe('5');

    await openProjectPage(page, NAME, 'Backups');
    await backUpNow(page, 2);
    const client = s3();
    const listed = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `projects/${NAME}/` }));
    client.destroy();
    expect((listed.Contents ?? []).some((o) => o.Key?.endsWith('.dump'))).toBe(true);

    // The oldest row is the first backup, kept on this VPS.
    await page.getByRole('button', { name: /^Restore…/ }).last().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Replace the current database').click();
    const go = dialog.getByRole('button', { name: `Replace ${NAME}` });
    await expect(go).toBeDisabled();
    await dialog.getByLabel(new RegExp(`Type ${NAME} to replace it`)).fill(NAME);
    await go.click();
    await expect(dialog.getByText(/Restored/)).toBeVisible({ timeout: 240_000 });
    // The footer's Close (the header's ✕ is labelled Close too).
    await dialog.getByRole('button', { name: 'Close' }).last().click();

    expect(rows()).toBe('3');
    await expect(page.getByRole('row').filter({ hasText: 'Before restore' }).first()).toBeVisible();
  });

  test('deleting the project backs it up first; its backup is under Deleted projects, restorable as new', async () => {
    test.setTimeout(180_000);
    await openProjectPage(page, NAME, 'Settings');
    await page.getByRole('button', { name: 'Delete project' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(`Type ${NAME} to confirm`).fill(NAME);
    await dialog.getByRole('button', { name: 'Back up and delete', exact: true }).click();
    await expect(page).toHaveURL(/\/projects$/, { timeout: 150_000 });

    await openSettingsPage(page, 'Backups');
    const row = page.getByRole('row').filter({ hasText: NAME }).filter({ hasText: 'Before delete' }).first();
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: /^Restore as new…/ })).toBeVisible();
  });

  test('the app image carries pg_dump 19', () => {
    test.skip(!COMPOSE, 'needs the Compose stack');
    expect(compose(['exec', '-T', 'basalt-app', 'pg_dump', '--version'])).toMatch(/\(PostgreSQL\) 19\./);
  });
});
