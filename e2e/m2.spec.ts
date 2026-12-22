import { execFileSync, execSync } from 'node:child_process';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { Client } from 'pg';
import { setUpAndSignIn, test, watchConsole, type ConsoleWatch } from './helpers';

// The Compose-only tests need the real stack: Docker, the published Postgres ports and basalt_net.
const COMPOSE = process.env.E2E_COMPOSE === '1';
const PG_IMAGE = 'postgres:18.7';
const PG_PORT = 5418;
const USERNAME = 'owner';
const PW = 'correct horse battery staple';

test.use({ viewport: { width: 1440, height: 900 } });

/** `e2e-<base36 time>`: unique per run, a valid project name (3–40, lowercase, starts with a letter). */
const NAME = `e2e-${Date.now().toString(36)}`;
const DB = NAME.replaceAll('-', '_');
const ROLE = DB;

let context: BrowserContext;
let page: Page;
let watch: ConsoleWatch;
let password = '';
let newPassword = '';
let open: Client | null = null;
/** The FATAL a terminated session sends arrives as an 'error' event, possibly before the next query reports it. */
let fatal: Error | null = null;

const urlFor = (pw: string, host: string, tail = ''): string => `postgresql://${ROLE}:${encodeURIComponent(pw)}@${host}/${DB}${tail}`;
const nodeUrl = (pw: string): string => urlFor(pw, `127.0.0.1:${PG_PORT}`, '?sslmode=require&uselibpqcompat=true');

/** Runs psql in a throwaway container on basalt_net. Resolves the output, or rejects with psql's stderr. No shell: the URL holds a password. */
function psqlOnNet(url: string, sql: string): string {
  try {
    return execFileSync('docker', ['run', '--rm', '--network', 'basalt_net', PG_IMAGE, 'psql', url, '-tAc', sql], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e) {
    throw new Error(String((e as { stderr?: unknown }).stderr ?? e));
  }
}

/** The SQLSTATE a connection attempt fails with. */
async function connectError(url: string): Promise<string | undefined> {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Shows the password through the page's Show button and returns the one in the URL. */
async function revealedPassword(p: Page): Promise<string> {
  const code = p.locator('code').filter({ hasText: 'postgresql://' }).first();
  await p.getByRole('button', { name: 'Show', exact: true }).first().click();
  await expect(code).not.toContainText('••••');
  const text = (await code.innerText()).trim();
  const match = /^postgresql:\/\/[^:]+:([^@]+)@/.exec(text);
  expect(match, 'the URL has a password').not.toBeNull();
  return decodeURIComponent(match![1]!);
}

/** Opens a project page through the sidebar (Overview or Settings). */
async function openProjectPage(p: Page, link: 'Overview' | 'Settings'): Promise<void> {
  await p.goto(`/projects/${NAME}${link === 'Settings' ? '/settings' : ''}`);
  await expect(p.getByRole('heading', { name: link === 'Settings' ? 'Settings' : NAME })).toBeVisible();
}

test.describe.serial('M2: projects, access rules and audit', () => {
  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    watch = watchConsole(page);
  });

  // The shared page is not the guarded default `page`: check it per test.
  test.afterEach(() => {
    watch.assertClean();
  });

  test.afterAll(async () => {
    await open?.end().catch(() => undefined);
    // Delete whatever this run created, even when a step failed halfway.
    try {
      const session = await context.request.get('/api/auth/session');
      const { csrfToken } = (await session.json()) as { csrfToken: string | null };
      if (csrfToken) {
        const list = await context.request.get('/api/projects');
        const projects = (await list.json()) as Array<{ name: string }>;
        for (const p of projects.filter((x) => x.name.startsWith('e2e-'))) {
          await context.request.delete(`/api/projects/${p.name}`, { headers: { 'x-csrf-token': csrfToken }, data: { confirmName: p.name } });
        }
      }
    } finally {
      await context.close();
    }
  });

  test('signs in and sets the public host to 127.0.0.1', async () => {
    test.setTimeout(120_000); // setup waits for a fresh 30 s TOTP step
    // An earlier spec (M1) leaves the admin account behind; start from first-run setup again.
    execSync(process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin', { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    await setUpAndSignIn(page, { username: USERNAME, password: PW });

    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await page.getByLabel('Public host').fill('127.0.0.1');
    await page.locator('form').filter({ has: page.getByLabel('Public host') }).getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Public host saved')).toBeVisible();
  });

  test('creates a project on the default version and shows the connection', async () => {
    await page.goto('/projects');
    await page.getByRole('button', { name: 'New project' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Project name').fill(NAME);
    await expect(dialog.getByText(DB)).toBeVisible();
    await dialog.getByRole('button', { name: 'Create project' }).click();

    await expect(dialog.getByText(`“${NAME}” is ready`)).toBeVisible();
    const url = dialog.locator('code').filter({ hasText: 'postgresql://' }).first();
    await expect(url).toContainText('@basalt-pg18:5432/');

    password = await revealedPassword(page);
    expect(password).toHaveLength(32);
    expect((await url.innerText()).trim()).toBe(urlFor(password, 'basalt-pg18:5432'));

    await dialog.getByRole('button', { name: 'Copy' }).first().click();
    await expect(page.getByText('Copied', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(urlFor(password, 'basalt-pg18:5432'));
  });

  test('a password reveal from the project page is audited (Show, then Copy)', async () => {
    await page.getByRole('dialog').getByRole('button', { name: 'Go to project' }).click();
    await expect(page.getByRole('heading', { name: NAME })).toBeVisible();
    // The panel on the page does not know the password until an audited reveal.
    expect(await revealedPassword(page)).toBe(password);
    await page.getByRole('button', { name: 'Copy' }).first().click();
    await expect(page.getByText('Copied', { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(urlFor(password, 'basalt-pg18:5432'));
  });

  test('a container on basalt_net connects with the VPS URL', async () => {
    test.skip(!COMPOSE, 'needs the Compose stack');
    test.setTimeout(120_000);
    expect(psqlOnNet(urlFor(password, 'basalt-pg18:5432'), 'select current_user')).toBe(ROLE);
  });

  test('the internet gateway is rejected while internet access is off', async () => {
    test.skip(!COMPOSE, 'needs the Compose stack');
    await page.getByRole('radio', { name: 'Hosted elsewhere' }).click();
    await expect(page.getByRole('button', { name: 'Turn on internet access' })).toBeVisible();
    expect(await connectError(nodeUrl(password))).toBe('28000');
  });

  test('turning internet access on from the panel gives a working TLS URL', async () => {
    test.skip(!COMPOSE, 'needs the Compose stack');
    await page.getByRole('button', { name: 'Turn on internet access' }).click();
    const url = page.locator('code').filter({ hasText: 'postgresql://' }).first();
    await expect(url).toContainText(`@127.0.0.1:${PG_PORT}/${DB}?sslmode=require`);
    // Wait out the (masked) URL appearing, then connect the way the Node snippets do.
    open = new Client({ connectionString: nodeUrl(password) });
    open.on('error', (e) => (fatal = e));
    await open.connect();
    const { rows } = await open.query<{ ssl: boolean }>('select ssl from pg_stat_ssl where pid = pg_backend_pid()');
    expect(rows[0]!.ssl).toBe(true);
  });

  test('turning internet access off in project settings cuts the open connection and refuses new ones', async () => {
    test.skip(!COMPOSE, 'needs the Compose stack');
    await openProjectPage(page, 'Settings');
    const toggle = page.getByRole('switch', { name: /Allow connections from the internet/ });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    const patch = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/projects/${NAME}`));
    await toggle.click();
    expect((await patch).status()).toBe(200);

    // The API cuts the session before it answers, so the very next query on the open client must fail.
    // Through Docker's published port and TLS the server's FATAL (57P01) does not reach pg: the socket just ends
    // ("Connection terminated unexpectedly", then "not queryable"). So assert the session is gone, and the code when pg has it.
    const cut = open!;
    const err = await cut.query('select 1').then(() => null, (e: Error) => e);
    expect(err, 'the open session is terminated by the time the PATCH returns').not.toBeNull();
    expect((err as Error).message + ' ' + (fatal?.message ?? '')).toMatch(/terminat|not queryable/);
    const code = (err as { code?: string }).code ?? (fatal as { code?: string } | null)?.code;
    if (code !== undefined) expect(code).toBe('57P01');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    open = null;
    expect(await connectError(nodeUrl(password))).toBe('28000');
  });

  test('resetting the password replaces the old one', async () => {
    await openProjectPage(page, 'Settings');
    await page.getByRole('button', { name: 'Reset password' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('The old password stops working immediately')).toBeVisible();
    await dialog.getByRole('button', { name: 'Reset password' }).click();
    await expect(dialog.getByText('Connection URL')).toBeVisible();
    newPassword = await revealedPassword(page);
    expect(newPassword).toHaveLength(32);
    expect(newPassword).not.toBe(password);
    await dialog.getByRole('button', { name: 'Done' }).click();

    if (COMPOSE) {
      expect(() => psqlOnNet(urlFor(password, 'basalt-pg18:5432'), 'select 1')).toThrow(/password authentication failed/);
      expect(psqlOnNet(urlFor(newPassword, 'basalt-pg18:5432'), 'select current_user')).toBe(ROLE);
    }
  });

  test('the audit log lists every step for the project, and no secret', async () => {
    await page.goto('/settings');
    const heading = page.getByRole('heading', { name: 'Audit log' });
    await expect(heading).toBeVisible();
    const rows = page.getByRole('row').filter({ hasText: NAME });
    const actions = ['project.created', 'project.password_revealed', 'project.password_reset'];
    if (COMPOSE) actions.push('project.internet_on', 'project.internet_off');
    for (const action of actions) {
      await expect(rows.filter({ hasText: action }).first(), action).toBeVisible();
    }
    const text = await page.locator('main, body').first().innerText();
    expect(text).not.toContain(password);
    expect(text).not.toContain(newPassword);
  });

  test('deleting the project by typing its name removes it', async () => {
    await openProjectPage(page, 'Settings');
    await page.getByRole('button', { name: 'Delete project' }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Delete', exact: true });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(`Type ${NAME} to confirm`).fill(NAME);
    await confirm.click();

    await expect(page).toHaveURL(/\/projects$/);
    await expect(page.getByRole('link', { name: NAME, exact: true })).toHaveCount(0);
    if (COMPOSE) {
      // The role went with the database, so the login is refused.
      expect(() => psqlOnNet(urlFor(newPassword, 'basalt-pg18:5432'), 'select 1')).toThrow(/authentication failed|does not exist/);
    }
  });
});
