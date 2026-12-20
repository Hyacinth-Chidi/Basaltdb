# Basalt M1 (Foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a running, installable Basalt that does the following.
- **Install:** one Compose stack, with one Postgres server per enabled version, the dashboard, and Caddy.
- **Metadata:** a `basalt` database with migrations.
- **First-run setup:** a setup token, the admin account, mandatory TOTP 2FA, 10 recovery codes and the recovery kit.
- **Login:** password plus code, with throttling, sessions, logout, "log out other sessions" and a `basalt reset-admin` CLI.
- **The Midnight UI shell:** Projects (empty state), Server health and Settings pages.

**Architecture:**
- An npm-workspaces monorepo with four parts:
  - `server/`: Fastify, TypeScript, ESM.
  - `web/`: React, Vite, Tailwind v4.
  - `shared/`: types-only package for the JSON shapes both sides use.
  - `deploy/`: Compose, Caddy and the init script.
- The server talks SQL only, never Docker:
  - It connects as `basalt_admin` to each `basalt-pg<major>` server.
  - It keeps its own data in the `basalt` database on the primary server.
- Postgres is **not** published on the host in M1. Port publishing, `pg_hba` and TLS arrive in M2.

**Tech Stack:**
- **Runtime:** Node (current LTS, `node:26-bookworm-slim` in Docker; the local machine has Node 26).
- **Server:** Fastify v5 with `@fastify/cookie`, `@fastify/helmet`, `@fastify/static`. Also `pg`, `zod`, `argon2` (argon2id), `otplib` (functional API: `generateSecret`, `generate`, `verify`, `generateURI`, where `verify` returns `{ valid, timeStep }` and supports `afterTimeStep`), and `qrcode`.
- **Testing:** Vitest, `@testcontainers/postgresql`, Playwright.
- **Web:** React, Vite, `@tailwindcss/vite`, TanStack Router (code-based routes), TanStack Query, `lucide-react`, `@fontsource-variable/inter`, `@fontsource-variable/jetbrains-mono`.
- **Infrastructure:** Caddy 2. Postgres images pinned per major.

**Spec:** [docs/superpowers/specs/2026-12-19-basalt-postgres-dashboard-design.md](../specs/2026-12-19-basalt-postgres-dashboard-design.md). Mockups are in `docs/superpowers/specs/mockups/`. Read §6, §7, §8.1, §8.2, §8.10, §8.11, §10, §11 and §13 before starting.

**Not in this plan (later milestone plans):**
- **M2:** project creation and the project sidebar, the audit-log viewer, the default-version setting UI, Postgres port publishing, `pg_hba` generation and TLS.
- **M3:** backups, `postgresql-client` in the image, and the storage details in the recovery kit.
- **M4:** the SQL editor.
- **M5:** connected servers.
- **M6:** IP allowlist, PgBouncer, Monitoring, the Ctrl K palette.

## Global Constraints

- **Name:** the product name "Basalt" lives in exactly two constants, so a rename is one edit each:
  - `APP_NAME` in `server/src/brand.ts`
  - `APP_NAME` in `web/src/brand.ts`
- **No Docker control:** never mount `/var/run/docker.sock`, and never call the Docker API from Basalt.
- **Admin account:** one admin only. 2FA (TOTP) is mandatory. The password is at least **12** characters. There are **10** one-time recovery codes.
- **Login throttle:** **5 failed attempts per 15 minutes per IP**, with generic error messages.
- **Sessions:**
  - Server-side, with the token stored hashed (SHA-256).
  - Cookie `basalt_session`: httpOnly, `Secure` (configurable for local dev only), `SameSite=Lax`, `Path=/`.
  - Expiry: **12 h idle** or **7 days absolute**.
- **Recovery kit:** setup cannot finish until the owner confirms they saved the kit (`BASALT_SECRET_KEY`).
- **Secrets at rest:** TOTP secrets are encrypted with AES-256-GCM using `BASALT_SECRET_KEY` (32 bytes, base64).
- **Containers and resources:**
  - Dashboard container idle memory target: under ~150 MB.
  - Postgres containers: one per enabled major, named `basalt-pg<major>` (17, 18, 19 defined).
  - Postgres data layout for every major: the volume is mounted at `/var/lib/postgresql`, and `PGDATA=/var/lib/postgresql/<major>/docker` is set explicitly (the postgres:18+ image changed its default layout).
- **Postgres settings on every server:** `shared_preload_libraries=pg_stat_statements` and `password_encryption=scram-sha-256`.
- **Midnight tokens:**
  - `bg #0b0c10` · `panel #121419` · `border #23272f` · `border-soft #1b1e25`
  - `text #d9dde5` · `strong #f3f5f8` · `muted #8a93a5` · `faint #5d6676`
  - `accent #34d399` · `on-accent #03140c`
  - `danger #ef4444/#f87171` · `warn #fbbf24`
  - `sidebar #0e1014` · `input #0f1116` · `input-border #2a2f39`
  - Fonts: Inter (UI), JetBrains Mono (code). Both are **bundled, with no CDN**.
  - Base text size 13 px. Control radius 8 px. Panel radius 10–12 px.
- **Layout:** desktop-first (at least 1280 px, usable at 1024). Dark theme only.
- **Mockups as reference:**
  - Layout and density follow `mockups/02-core-screens.html` §2 (top nav and Projects page) and `mockups/01-visual-style.html` option A.
  - The auth screens reuse the modal style from `mockups/02-core-screens.html` §1.
- **Package manager:** npm, not pnpm. Dependencies are installed at their latest stable versions when the task runs. Commit the lockfile.
- **Integration tests:**
  - Real Postgres via Testcontainers. Docker Desktop is available.
  - Image tags live in `server/test/helpers/images.ts` and must equal the tags in `deploy/docker-compose.yml`.
- **API errors:** always JSON `{ "error": "<code>", "message": "<human text>" }`.

## Review Focus

1. **Login throttle behind Caddy.** Every request reaches the app from Caddy's address. If the throttle keys on that address, 5 typos by anyone lock out everyone, owner included. With `trustProxy`, the throttle must key on the real client IP from `X-Forwarded-For`. Covered by Task 8 test `throttle keys on forwarded client IP`.
2. **Someone reaches the domain before the owner finishes setup.** Setup must require `BASALT_SETUP_TOKEN`. Restarting an incomplete setup needs the token again. After setup is done, every `/api/setup/*` call returns 409. Covered by Task 7 tests.
3. **Phone clock a little off, or a code used twice.** A code from the previous 30-second step is accepted. The same code is never accepted twice, which needs the last time step to be stored. Covered by Task 4 and Task 8 tests.
4. **A listed version isn't running, or runs the wrong major.** For example, `BASALT_PG_VERSIONS=17,18,19` with `pg19` missing from `COMPOSE_PROFILES`. The app must still start. Server health shows that server as `offline`, with a hint naming `COMPOSE_PROFILES`, or `version-mismatch` with "expected 19, found 18". Covered by Task 9 tests.
5. **A secure cookie over plain http.** If cookies are secure but the site is plain `http://`, login "succeeds" but the browser drops the cookie, so the owner bounces back to login forever. Startup must refuse that config with a clear message. Covered by Task 1 test `rejects secure cookies on an http origin`.

---

## File map

```
package.json                     workspaces + root scripts
tsconfig.base.json
.gitignore                       node_modules, dist, .superpowers/, deploy/.env, server/.env.dev, test-results, playwright-report
shared/package.json              "@basalt/shared", types-only ("types": "src/index.ts")
shared/src/index.ts              API JSON types shared by server and web
server/package.json, tsconfig.json, vitest.config.ts, .env.dev.example
server/src/brand.ts              APP_NAME
server/src/config.ts             loadConfig
server/src/crypto/secretbox.ts   seal/open (AES-256-GCM)
server/src/crypto/tokens.ts      randomToken, sha256Hex, safeEqual
server/src/db/meta.ts            createPool, ensureMetaDatabase, waitForPostgres, runMigrations
server/src/db/migrations/001_init.sql
server/src/auth/passwords.ts     validateUsername, validateNewPassword, hashPassword, verifyPassword
server/src/auth/totp.ts          newTotpSecret, totpUri, verifyTotp
server/src/auth/recovery-codes.ts
server/src/auth/throttle.ts      LoginThrottle
server/src/auth/admin-repo.ts    AdminRepo
server/src/auth/sessions.ts      SessionStore
server/src/audit/audit.ts        audit()
server/src/http/app.ts           buildApp
server/src/http/security.ts      cookie/CSRF/origin hooks, requireAdmin, requireSetupSession
server/src/http/setup-routes.ts
server/src/http/auth-routes.ts
server/src/http/server-routes.ts
server/src/servers/probe.ts      probeServer
server/src/servers/registry.ts   ServerRegistry
server/src/health/proc.ts        parseProcStat, cpuPercent, parseMeminfo
server/src/health/vps.ts         VpsSampler
server/src/cli/index.ts          `basalt <command>`; reset-admin
server/src/main.ts               startServer + process entry
server/scripts/copy-assets.mjs   copies src/db/migrations → dist/db/migrations
server/test/helpers/{images.ts,pg.ts,app.ts}
web/package.json, vite.config.ts, index.html, tsconfig.json, vitest.config.ts
web/src/brand.ts, main.tsx, router.tsx, styles/app.css
web/src/api/{client.ts,queries.ts}
web/src/auth/gate.ts             resolveGate
web/src/components/ui/*.tsx      Button, Input, Field, Panel, StatCard, Badge, StatusDot, Checkbox, EmptyState, CopyButton, PageHeader, Toaster
web/src/components/shell/{AuthLayout.tsx,GlobalLayout.tsx,TopNav.tsx}
web/src/pages/{SetupPage,LoginPage,ProjectsPage,ServerHealthPage,SettingsPage}.tsx
e2e/playwright.config.ts, e2e/global-setup.ts, e2e/m1.spec.ts
Dockerfile
deploy/docker-compose.yml, deploy/docker-compose.dev.yml, deploy/Caddyfile, deploy/.env.example, deploy/init.sh
docs/install.md
```

## Shared interfaces (`shared/src/index.ts`)

Every task that sends or reads these JSON shapes imports them from `@basalt/shared` with `import type`.

```ts
export type SetupState = 'needed' | 'in-progress' | 'done';
export interface SessionInfo { setupState: SetupState; authenticated: boolean; username: string | null; csrfToken: string | null }
export interface SetupStartRequest { setupToken: string; username: string; password: string }
export interface SetupStartResponse { totpUri: string; totpSecret: string; qrSvg: string }
export interface SetupVerifyResponse { recoveryCodes: string[] }
export interface RecoveryKit { secretKey: string; generatedFor: string }
export interface LoginRequest { username: string; password: string; code: string }
export interface CsrfResponse { csrfToken: string }
export type ServerStatus = 'online' | 'offline' | 'version-mismatch' | 'disabled';
export interface ServerView {
  id: number; name: string; kind: 'managed' | 'connected'; majorVersion: number; isPrimary: boolean;
  host: string; port: number; status: ServerStatus; statusDetail: string | null;
  versionString: string | null; uptimeSeconds: number | null; connections: number | null;
  maxConnections: number | null; sharedBuffers: string | null; lastCheckedAt: string | null;
}
export interface VpsStats { cpuPercent: number | null; memTotalBytes: number | null; memUsedBytes: number | null; diskTotalBytes: number | null; diskUsedBytes: number | null; sampledAt: string }
export interface ApiErrorBody { error: string; message: string }
```

---

### Task 1: Repo, workspaces and `loadConfig`

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore`, `shared/package.json`, `shared/src/index.ts` (content above), `server/package.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/src/brand.ts`, `server/src/config.ts`
- Test: `server/test/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PgEndpoint { host: string; port: number }
  export interface Config {
    httpPort: number; publicOrigin: string; cookieSecure: boolean; trustProxy: boolean;
    secretKey: Buffer; setupToken: string; pgAdminUser: string; pgAdminPassword: string;
    pgVersions: number[]; pgPrimaryVersion: number; pgEndpoints: Record<number, PgEndpoint>;
    metaDatabase: string; staticDir: string | null; diskPath: string; procRoot: string;
  }
  export class ConfigError extends Error {}
  export function loadConfig(env: Record<string, string | undefined>, readFile?: (path: string) => string): Config
  ```
- **Environment variables and their defaults:**

  | Field | Variable | Default / rule |
  |---|---|---|
  | `httpPort` | `BASALT_HTTP_PORT` | 8080 |
  | `publicOrigin` | `BASALT_PUBLIC_ORIGIN` | required, no trailing slash |
  | `cookieSecure` | `BASALT_COOKIE_SECURE` | `true` |
  | `trustProxy` | `BASALT_TRUST_PROXY` | `false` |
  | `secretKey` | `BASALT_SECRET_KEY` / `_FILE` | base64, must decode to exactly 32 bytes |
  | `setupToken` | `BASALT_SETUP_TOKEN` / `_FILE` | at least 16 characters |
  | `pgAdminUser` | `BASALT_PG_ADMIN_USER` | `basalt_admin` |
  | `pgAdminPassword` | `BASALT_PG_ADMIN_PASSWORD` / `_FILE` | required |
  | `pgVersions` | `BASALT_PG_VERSIONS` | comma list, unique, sorted ascending, each an integer 13–99 |
  | `pgPrimaryVersion` | `BASALT_PG_PRIMARY_VERSION` | must be in the versions |
  | `pgEndpoints[m]` | `BASALT_PG_ENDPOINT_<m>` = `host:port` | `basalt-pg<m>:5432` |
  | `metaDatabase` | `BASALT_META_DB` | `basalt` |
  | `staticDir` | `BASALT_STATIC_DIR` | null |
  | `diskPath` | `BASALT_DISK_PATH` | `/` |
  | `procRoot` | `BASALT_PROC_ROOT` | `/proc` |

  `*_FILE` values are read with `readFile` and trimmed. `readFile` defaults to `fs.readFileSync(p, 'utf8')`.

- [ ] **Step 1: Initialise the repo**

Run `git init -b main` in the workspace. Create:
- the root `package.json`: `"private": true`, `"workspaces": ["shared","server","web"]`, `"engines": {"node": ">=24"}`, and scripts `test` (`npm test -w server && npm test -w web`), `build` (`npm run build -w server && npm run build -w web`) and `typecheck`
- `tsconfig.base.json`: `strict`, `module`/`moduleResolution` `NodeNext` for the server, `target ES2023`
- `.gitignore` from the file map
- the `shared` package

The server package is `"type": "module"`, with scripts:
- `test` (`vitest run`)
- `build` (`tsc -p tsconfig.json && node scripts/copy-assets.mjs`; the script is added in Task 3)
- `dev` (`tsx watch --env-file=.env.dev src/main.ts`)
- `cli` (`tsx --env-file=.env.dev src/cli/index.ts`)

`server/src/brand.ts` exports `APP_NAME = 'Basalt'`.

- [ ] **Step 2: Write the failing tests** in `server/test/config.test.ts`

```ts
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  BASALT_PUBLIC_ORIGIN: 'https://db.example.com',
  BASALT_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
  BASALT_SETUP_TOKEN: 'a'.repeat(32),
  BASALT_PG_ADMIN_PASSWORD: 'pw',
  BASALT_PG_VERSIONS: '18,17',
  BASALT_PG_PRIMARY_VERSION: '18',
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.httpPort).toBe(8080);
    expect(c.pgVersions).toEqual([17, 18]);
    expect(c.pgEndpoints[17]).toEqual({ host: 'basalt-pg17', port: 5432 });
    expect(c.pgAdminUser).toBe('basalt_admin');
    expect(c.metaDatabase).toBe('basalt');
    expect(c.cookieSecure).toBe(true);
    expect(c.trustProxy).toBe(false);
    expect(c.secretKey.length).toBe(32);
    expect(c.staticDir).toBeNull();
  });
  it('reads endpoint overrides', () => {
    expect(loadConfig({ ...base, BASALT_PG_ENDPOINT_18: 'localhost:55418' }).pgEndpoints[18]).toEqual({ host: 'localhost', port: 55418 });
  });
  it('reads *_FILE secrets, trimmed', () => {
    const c = loadConfig({ ...base, BASALT_PG_ADMIN_PASSWORD: undefined, BASALT_PG_ADMIN_PASSWORD_FILE: '/run/secrets/pg' },
      (p) => (p === '/run/secrets/pg' ? 's3cret\n' : ''));
    expect(c.pgAdminPassword).toBe('s3cret');
  });
  it.each([
    [{ BASALT_SECRET_KEY: Buffer.alloc(16).toString('base64') }, /32 bytes/],
    [{ BASALT_PG_PRIMARY_VERSION: '19' }, /BASALT_PG_PRIMARY_VERSION/],
    [{ BASALT_PG_VERSIONS: '18,abc' }, /BASALT_PG_VERSIONS/],
    [{ BASALT_SETUP_TOKEN: 'short' }, /16 characters/],
    [{ BASALT_PG_ADMIN_PASSWORD: undefined }, /BASALT_PG_ADMIN_PASSWORD/],
  ])('rejects bad config %#', (over, msg) => {
    expect(() => loadConfig({ ...base, ...over })).toThrow(msg);
  });
  it('rejects secure cookies on an http origin', () => {
    expect(() => loadConfig({ ...base, BASALT_PUBLIC_ORIGIN: 'http://localhost:5173' })).toThrow(/BASALT_COOKIE_SECURE/);
  });
  it('allows an http origin when cookies are not secure', () => {
    expect(loadConfig({ ...base, BASALT_PUBLIC_ORIGIN: 'http://localhost:5173', BASALT_COOKIE_SECURE: 'false' }).cookieSecure).toBe(false);
  });
});
```

- [ ] **Step 3: Run the tests and confirm they fail**

Run: `npm install` then `npm test -w server -- config`
Expected: FAIL, because `../src/config.js` can't be resolved.

- [ ] **Step 4: Implement `loadConfig`** in `server/src/config.ts`

Throw `ConfigError` with messages that name the variable. The http-origin error says: `BASALT_COOKIE_SECURE=true needs an https:// BASALT_PUBLIC_ORIGIN (set BASALT_COOKIE_SECURE=false only for local development)`.

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `npm test -w server -- config`
Expected: PASS (all 11).

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "chore: scaffold monorepo and add server config loading"
```

This first commit also includes the design spec, the mockups and this plan, which already sit under `docs/`.

---

### Task 2: Crypto helpers

**Files:**
- Create: `server/src/crypto/secretbox.ts`, `server/src/crypto/tokens.ts`
- Test: `server/test/crypto.test.ts`

**Interfaces:**
- Produces:
  - `seal(key: Buffer, plaintext: string): Buffer`. The layout is `[12-byte IV][16-byte GCM tag][ciphertext]`, with a fresh random IV per call.
  - `open(key: Buffer, sealed: Buffer): string`. Throws on a wrong key or tampering.
  - `randomToken(bytes = 32): string`. Returns base64url.
  - `sha256Hex(s: string): string`
  - `safeEqual(a: string, b: string): boolean`. Constant-time, and false on a length mismatch.

- [ ] **Step 1: Write the failing tests**

```ts
const key = Buffer.alloc(32, 1);
it('round-trips', () => expect(open(key, seal(key, 'JBSWY3DPEHPK3PXP'))).toBe('JBSWY3DPEHPK3PXP'));
it('uses a fresh IV each time', () => expect(seal(key, 'x').equals(seal(key, 'x'))).toBe(false));
it('rejects tampering', () => { const s = seal(key, 'x'); s[s.length - 1] ^= 1; expect(() => open(key, s)).toThrow(); });
it('rejects the wrong key', () => expect(() => open(Buffer.alloc(32, 2), seal(key, 'x'))).toThrow());
it('makes 43-char base64url tokens', () => expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/));
it('compares safely', () => { expect(safeEqual('abc', 'abc')).toBe(true); expect(safeEqual('abc', 'abd')).toBe(false); expect(safeEqual('abc', 'abcd')).toBe(false); });
it('hashes', () => expect(sha256Hex('a')).toBe('ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'));
```

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- crypto`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** with `node:crypto` (`aes-256-gcm`, `randomBytes`, `createHash`, `timingSafeEqual`).
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- crypto`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -am "feat(server): add AES-GCM secretbox and token helpers"`. Use `git add` first for the new files.

---

### Task 3: Metadata database, migrations and test Postgres helper

**Files:**
- Create: `server/src/db/meta.ts`, `server/src/db/migrations/001_init.sql`, `server/scripts/copy-assets.mjs`, `server/test/helpers/images.ts`, `server/test/helpers/pg.ts`
- Test: `server/test/meta.int.test.ts`

**Interfaces:**
- Produces:
  - `createPool(endpoint: PgEndpoint, user: string, password: string, database: string, max = 5): pg.Pool`
  - `waitForPostgres(endpoint, user, password, timeoutMs = 60000): Promise<void>`. Retries `SELECT 1` on database `postgres` every 1 s. On timeout it throws `Postgres at host:port not reachable after 60s`.
  - `ensureMetaDatabase(endpoint, user, password, dbName): Promise<void>`. Runs `CREATE DATABASE` with the identifier quoted only if `pg_database` has no such row.
  - `runMigrations(pool: pg.Pool, dir: string): Promise<string[]>`. Returns the filenames applied this run.
    - Files are `NNN_name.sql`, applied in name order.
    - Each runs in its own transaction and is recorded in `basalt_migration(name text primary key, applied_at timestamptz not null default now())`.
    - The whole run holds `pg_advisory_lock(hashtext('basalt_migrations'))`.
  - Test helper `startPg(major: 17 | 18 | 19): Promise<{ endpoint: PgEndpoint; user: 'basalt_admin'; password: string; stop(): Promise<void> }>`. It uses `new PostgreSqlContainer(PG_IMAGES[major]).withUsername('basalt_admin').withPassword(...).start()`.
  - `PG_IMAGES` in `images.ts`: `{17: 'postgres:17.<latest>', 18: 'postgres:18.<latest>', 19: 'postgres:19.<latest>'}`. Check Docker Hub for the current minor tags, Debian-based (not alpine).
- `001_init.sql` creates these tables:
  ```sql
  admin_user(id int primary key default 1 check (id = 1), username text not null, password_hash text not null,
             totp_secret_enc bytea not null, totp_last_step bigint, setup_completed_at timestamptz,
             created_at timestamptz not null default now())
  recovery_code(id bigserial primary key, code_hash text not null unique, used_at timestamptz)
  session(id_hash text primary key, kind text not null check (kind in ('setup','admin')), csrf_token text not null,
          created_at timestamptz not null, last_seen_at timestamptz not null, expires_at timestamptz not null,
          ip text, user_agent text)
  server(id serial primary key, name text not null unique, kind text not null check (kind in ('managed','connected')),
         major_version int not null, host text not null, port int not null, is_primary boolean not null default false,
         admin_credentials_enc bytea, status text not null default 'unknown', status_detail text,
         last_checked_at timestamptz, created_at timestamptz not null default now())
  setting(key text primary key, value jsonb not null)
  audit_log(id bigserial primary key, at timestamptz not null default now(), action text not null,
            target text, ip text, detail jsonb)
  ```

- [ ] **Step 1: Write the failing integration tests**

```ts
let pg: Awaited<ReturnType<typeof startPg>>;
beforeAll(async () => { pg = await startPg(18); }, 120_000);
afterAll(() => pg.stop());

it('creates the meta database idempotently', async () => {
  await ensureMetaDatabase(pg.endpoint, pg.user, pg.password, 'basalt');
  await ensureMetaDatabase(pg.endpoint, pg.user, pg.password, 'basalt');
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'postgres');
  const r = await pool.query("select count(*)::int as n from pg_database where datname = 'basalt'");
  expect(r.rows[0].n).toBe(1); await pool.end();
});
it('applies migrations once, even when run concurrently', async () => {
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'basalt');
  const [a, b] = await Promise.all([runMigrations(pool, MIGRATIONS_DIR), runMigrations(pool, MIGRATIONS_DIR)]);
  expect([...a, ...b]).toEqual(['001_init.sql']);
  expect(await runMigrations(pool, MIGRATIONS_DIR)).toEqual([]);
  const t = await pool.query("select table_name from information_schema.tables where table_schema='public' order by 1");
  expect(t.rows.map(r => r.table_name)).toEqual(['admin_user','audit_log','basalt_migration','recovery_code','server','session','setting']);
  await pool.end();
});
```

`MIGRATIONS_DIR` = `fileURLToPath(new URL('../src/db/migrations', import.meta.url))`. Name integration test files `*.int.test.ts`, and set Vitest's `testTimeout` to 60 s for them in `vitest.config.ts`.

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- meta`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `meta.ts`, `001_init.sql` and `copy-assets.mjs`.** The copy script uses `fs.cpSync('src/db/migrations', 'dist/db/migrations', { recursive: true })`.
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- meta`. Expected: PASS. Docker must be running.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): meta database bootstrap and migrations"`

---

### Task 4: Auth primitives (passwords, TOTP, recovery codes, throttle)

**Files:**
- Create: `server/src/auth/passwords.ts`, `server/src/auth/totp.ts`, `server/src/auth/recovery-codes.ts`, `server/src/auth/throttle.ts`
- Test: `server/test/auth-primitives.test.ts`

**Interfaces:**
- Produces:
  - **Usernames:** `validateUsername(u: string): string | null` returns the error text or null. A valid username is 3–32 characters from `[A-Za-z0-9._-]`.
  - **Passwords:**
    - `MIN_PASSWORD_LENGTH = 12`
    - `validateNewPassword(pw: string): string | null`. Counts Unicode code points, minimum 12, maximum 256.
    - `hashPassword(pw): Promise<string>`, using argon2id.
    - `verifyPassword(hash, pw): Promise<boolean>`. False, not an exception, on a malformed hash.
  - **TOTP:**
    - `newTotpSecret(): string`, Base32.
    - `totpUri(secret, username): string`. The issuer is `APP_NAME`, the label is `username`.
    - `verifyTotp(secret: string, code: string, afterTimeStep: number | null, epochSec?: number): Promise<{ ok: true; timeStep: number } | { ok: false }>`
      - The code must match `/^\d{6}$/`.
      - `epochTolerance: [30, 0]` accepts the current or previous step.
      - `afterTimeStep` is passed through to reject replays.
  - **Recovery codes:**
    - `RECOVERY_CODE_COUNT = 10`
    - `generateRecoveryCodes(): string[]`. Format `xxxxx-xxxxx`, from the alphabet `abcdefghjkmnpqrstuvwxyz23456789`, all unique.
    - `normalizeRecoveryCode(input): string`. Lowercases, strips whitespace and dashes, then re-inserts the dash after 5 characters.
    - `hashRecoveryCode(code): string`, which is `sha256Hex(normalizeRecoveryCode(code))`.
  - **Throttle:** `class LoginThrottle { constructor(opts?: { maxFailures?: number; windowMs?: number; now?: () => number }); isBlocked(ip): boolean; recordFailure(ip): void; reset(ip): void }`. Defaults: 5 failures, 15 min. It's a sliding window of failure timestamps per IP. Prune entries older than the window on every call.

- [ ] **Step 1: Write the failing tests**

```ts
import { generate } from 'otplib';
it('validates passwords by code points', () => {
  expect(validateNewPassword('short')).toMatch(/12/);
  expect(validateNewPassword('é'.repeat(11))).toMatch(/12/);
  expect(validateNewPassword('correct horse')).toBeNull();
});
it('validates usernames', () => { expect(validateUsername('ab')).not.toBeNull(); expect(validateUsername('owner.1')).toBeNull(); expect(validateUsername('a b c')).not.toBeNull(); });
it('hashes and verifies', async () => { const h = await hashPassword('correct horse'); expect(h).toMatch(/^\$argon2id\$/); expect(await verifyPassword(h, 'correct horse')).toBe(true); expect(await verifyPassword(h, 'wrong horse!!')).toBe(false); expect(await verifyPassword('garbage', 'x')).toBe(false); });
it('accepts current and previous step, rejects older and replays', async () => {
  const secret = newTotpSecret(); const t = 1_800_000_000;
  const now = await generate({ secret, epoch: t }); const prev = await generate({ secret, epoch: t - 30 }); const old = await generate({ secret, epoch: t - 90 });
  const r = await verifyTotp(secret, now, null, t); expect(r.ok).toBe(true);
  expect((await verifyTotp(secret, prev, null, t)).ok).toBe(true);
  expect((await verifyTotp(secret, old, null, t)).ok).toBe(false);
  expect((await verifyTotp(secret, now, (r as { timeStep: number }).timeStep, t)).ok).toBe(false); // replay
  expect((await verifyTotp(secret, '12345', null, t)).ok).toBe(false);
});
it('builds an otpauth URI with the issuer', () => expect(totpUri(newTotpSecret(), 'owner')).toMatch(/^otpauth:\/\/totp\/.*issuer=Basalt/));
it('makes 10 unique well-formed recovery codes', () => { const c = generateRecoveryCodes(); expect(c).toHaveLength(10); expect(new Set(c).size).toBe(10); c.forEach(x => expect(x).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/)); });
it('normalizes typed codes', () => { expect(normalizeRecoveryCode(' ABCDE FGHJK ')).toBe('abcde-fghjk'); expect(hashRecoveryCode('ABCDEFGHJK')).toBe(hashRecoveryCode('abcde-fghjk')); });
it('throttles per IP in a sliding window', () => {
  let t = 0; const th = new LoginThrottle({ now: () => t });
  for (let i = 0; i < 5; i++) th.recordFailure('1.1.1.1');
  expect(th.isBlocked('1.1.1.1')).toBe(true); expect(th.isBlocked('2.2.2.2')).toBe(false);
  t = 15 * 60_000 + 1; expect(th.isBlocked('1.1.1.1')).toBe(false);
  th.recordFailure('3.3.3.3'); th.reset('3.3.3.3'); expect(th.isBlocked('3.3.3.3')).toBe(false);
});
```

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- auth-primitives`. Expected: FAIL.
- [ ] **Step 3: Implement the four modules.** Use the otplib functional API. Check its README for the exact `verify` options (`epoch`, `epochTolerance`, `afterTimeStep`) before writing.
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- auth-primitives`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): password, TOTP, recovery-code and throttle primitives"`

---

### Task 5: AdminRepo, SessionStore and audit

**Files:**
- Create: `server/src/auth/admin-repo.ts`, `server/src/auth/sessions.ts`, `server/src/audit/audit.ts`
- Test: `server/test/repos.int.test.ts`

**Interfaces:**
- Consumes: `seal/open`, `randomToken`, `sha256Hex` (Task 2). The meta pool and migrations (Task 3).
- Produces:
  ```ts
  export interface AdminRow { username: string; passwordHash: string; totpSecret: string; totpLastStep: number | null; setupCompletedAt: Date | null }
  export class AdminRepo {
    constructor(pool: pg.Pool, key: Buffer)
    get(): Promise<AdminRow | null>                       // decrypts totp_secret_enc
    setupState(): Promise<SetupState>                      // no row → 'needed'; row without setup_completed_at → 'in-progress'; else 'done'
    startSetup(username: string, passwordHash: string, totpSecret: string): Promise<void> // replaces an incomplete row (and its recovery codes); throws SetupAlreadyDoneError if done
    setRecoveryCodes(hashes: string[]): Promise<void>     // replaces all codes
    completeSetup(): Promise<void>
    setTotpLastStep(step: number): Promise<void>
    consumeRecoveryCode(hash: string): Promise<boolean>   // single UPDATE … WHERE code_hash=$1 AND used_at IS NULL RETURNING id
    deleteAll(): Promise<void>                            // admin_user, recovery_code, session — one transaction
  }
  export class SetupAlreadyDoneError extends Error {}
  export const SESSION_IDLE_MS = 12 * 3600_000, SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;
  export interface Session { idHash: string; kind: 'setup' | 'admin'; csrfToken: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date }
  export class SessionStore {
    constructor(pool: pg.Pool, now?: () => Date)
    create(kind: Session['kind'], meta: { ip: string; userAgent: string }): Promise<{ token: string; session: Session }>
    get(token: string): Promise<Session | null>   // null + delete row if idle > 12h or past expires_at; bumps last_seen_at when > 60s old
    promote(token: string): Promise<void>          // setup → admin; created_at=now, expires_at=now+7d
    revoke(token: string): Promise<void>
    revokeAllExcept(token: string): Promise<number>
  }
  export function audit(pool: pg.Pool, e: { action: string; target?: string; ip?: string; detail?: Record<string, unknown> }): Promise<void>
  ```
  The session token is `randomToken()`. Only `sha256Hex(token)` is stored. `expires_at` is `created_at + 7 d`.

- [ ] **Step 1: Write the failing tests.** They use `startPg(18)`, `ensureMetaDatabase`, `runMigrations` and a mutable clock `let now = new Date('2026-12-19T10:00:00Z')`.

```ts
it('moves through setup states and refuses a second setup', async () => {
  expect(await admins.setupState()).toBe('needed');
  await admins.startSetup('owner', 'h', 'JBSWY3DPEHPK3PXP');
  expect(await admins.setupState()).toBe('in-progress');
  await admins.startSetup('owner2', 'h2', 'JBSWY3DPEHPK3PXQ');          // restart allowed while incomplete
  expect((await admins.get())!.username).toBe('owner2');
  await admins.completeSetup();
  expect(await admins.setupState()).toBe('done');
  await expect(admins.startSetup('x', 'h', 's')).rejects.toThrow(SetupAlreadyDoneError);
});
it('stores the TOTP secret encrypted', async () => {
  const raw = await pool.query('select totp_secret_enc from admin_user');
  expect(raw.rows[0].totp_secret_enc.toString('latin1')).not.toContain('JBSWY3DPEHPK3PXQ');
});
it('consumes a recovery code exactly once', async () => {
  await admins.setRecoveryCodes(['h1', 'h2']);
  expect(await admins.consumeRecoveryCode('h1')).toBe(true);
  expect(await admins.consumeRecoveryCode('h1')).toBe(false);
});
it('expires sessions after 12h idle', async () => {
  const { token } = await sessions.create('admin', { ip: '1.1.1.1', userAgent: 'ua' });
  now = new Date(now.getTime() + SESSION_IDLE_MS + 1);
  expect(await sessions.get(token)).toBeNull();
});
it('expires sessions after 7 days even when active', async () => {
  const { token } = await sessions.create('admin', { ip: '1.1.1.1', userAgent: 'ua' });
  for (let h = 11; h < 7 * 24; h += 11) { now = new Date(now.getTime() + 11 * 3600_000); expect(await sessions.get(token)).not.toBeNull(); }
  now = new Date(now.getTime() + 11 * 3600_000);
  expect(await sessions.get(token)).toBeNull();
});
it('stores only token hashes and can revoke others', async () => {
  const a = await sessions.create('admin', { ip: 'a', userAgent: 'ua' }); const b = await sessions.create('admin', { ip: 'b', userAgent: 'ua' });
  const ids = (await pool.query('select id_hash from session')).rows.map(r => r.id_hash);
  expect(ids).not.toContain(a.token);
  expect(await sessions.revokeAllExcept(a.token)).toBeGreaterThanOrEqual(1);
  expect(await sessions.get(b.token)).toBeNull(); expect(await sessions.get(a.token)).not.toBeNull();
});
it('promotes a setup session', async () => { const s = await sessions.create('setup', { ip: 'a', userAgent: 'ua' }); await sessions.promote(s.token); expect((await sessions.get(s.token))!.kind).toBe('admin'); });
it('writes audit rows', async () => { await audit(pool, { action: 'test.action', ip: '1.1.1.1' }); expect((await pool.query("select count(*)::int n from audit_log where action='test.action'")).rows[0].n).toBe(1); });
it('deleteAll clears admin, codes and sessions', async () => { await admins.deleteAll(); expect(await admins.setupState()).toBe('needed'); expect((await pool.query('select count(*)::int n from session')).rows[0].n).toBe(0); });
```

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- repos`. Expected: FAIL.
- [ ] **Step 3: Implement the three modules.**
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- repos`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): admin repository, session store and audit log"`

---

### Task 6: HTTP app skeleton and security hooks

**Files:**
- Create: `server/src/http/app.ts`, `server/src/http/security.ts`, `server/test/helpers/app.ts`
- Test: `server/test/http.int.test.ts`

**Interfaces:**
- Consumes: `Config`, `AdminRepo`, `SessionStore`, `LoginThrottle`, `Session`.
- Produces:
  ```ts
  export interface ServerSource { probeAll(): Promise<ServerView[]> }   // implemented by ServerRegistry (Task 9)
  export interface VpsSource { latest(): VpsStats }                       // implemented by VpsSampler (Task 9)
  export interface AppDeps { config: Config; meta: pg.Pool; admins: AdminRepo; sessions: SessionStore; throttle: LoginThrottle;
                             servers: ServerSource; vps: VpsSource }
  export async function buildApp(deps: AppDeps): Promise<FastifyInstance>  // does not call listen/ready; callers may add routes before ready()
  // security.ts
  export const SESSION_COOKIE = 'basalt_session';
  export function isSameOrigin(origin: string | undefined, publicOrigin: string): boolean   // undefined → true (non-browser clients)
  export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void // httpOnly, SameSite=Lax, Path=/, Secure=secure, Max-Age 7d
  export function clearSessionCookie(reply: FastifyReply, secure: boolean): void
  export const requireAdmin: preHandlerHookHandler       // 401 {error:'unauthenticated'} unless req.session?.kind === 'admin'
  export const requireSetupSession: preHandlerHookHandler // 401 unless req.session?.kind === 'setup'
  // Fastify request decoration: req.session: Session | null; req.sessionToken: string | null  (resolved in an onRequest hook for /api/*)
  ```
- **Rules buildApp must enforce:**
  - Fastify `trustProxy: config.trustProxy`.
  - `@fastify/helmet` with this CSP: `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  - **For POST/PUT/PATCH/DELETE on `/api/*`:**
    - When `isSameOrigin` is false, return 403 `{error:'bad_origin'}`.
    - When a session is present, the `x-csrf-token` header must equal `session.csrfToken`, or return 403 `{error:'csrf'}`.
  - `GET /api/healthz` returns `{ ok: true }` with no auth.
  - Unknown `/api/*` routes return 404 `{error:'not_found', message}`.
  - When `staticDir` is set, serve it, and fall back to `index.html` for non-`/api` GETs.
  - Unhandled errors return 500 `{error:'internal', message:'Something went wrong'}` and are logged without request bodies.
  - zod validation failures return 400 `{error:'invalid_input', message: <first issue>}`.
- **Test helpers in `test/helpers/app.ts`:**
  - `testConfig(pg, overrides?: Partial<Config>): Config`. Points at the container, with `pgVersions [18]`, primary 18, `publicOrigin: 'https://db.test'`, `cookieSecure: true`, setup token `'t'.repeat(32)`, and a fixed 32-byte key.
  - `makeTestApp(opts?: { staticDir?: string; trustProxy?: boolean }): Promise<{ app, deps, pg, close }>`. Starts a Postgres 18 container, runs the migrations and builds the app from `testConfig`. `servers` and `vps` are stubs returning `[]` and an all-null `VpsStats`, until Task 9 swaps in the real classes.

- [ ] **Step 1: Write the failing tests**

```ts
it('answers healthz', async () => expect((await app.inject({ method: 'GET', url: '/api/healthz' })).json()).toEqual({ ok: true }));
it('sends security headers', async () => {
  const r = await app.inject({ method: 'GET', url: '/api/healthz' });
  expect(r.headers['content-security-policy']).toContain("default-src 'self'");
  expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
});
it('rejects cross-origin writes', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/_t', headers: { origin: 'https://evil.example' } });
  expect(r.statusCode).toBe(403); expect(r.json().error).toBe('bad_origin');
});
it('requires the CSRF header on authenticated writes', async () => {
  const { token, session } = await deps.sessions.create('admin', { ip: 'x', userAgent: 'ua' });
  const cookie = `basalt_session=${token}`;
  expect((await app.inject({ method: 'POST', url: '/api/_t', headers: { cookie } })).json().error).toBe('csrf');
  expect((await app.inject({ method: 'POST', url: '/api/_t', headers: { cookie, 'x-csrf-token': session.csrfToken } })).statusCode).toBe(200);
});
it('requires an admin session', async () => expect((await app.inject({ method: 'POST', url: '/api/_t' })).statusCode).toBe(401));
it('returns JSON 404 for unknown api routes', async () => { const r = await app.inject({ method: 'GET', url: '/api/nope' }); expect(r.statusCode).toBe(404); expect(r.json().error).toBe('not_found'); });
it('serves the SPA fallback when staticDir is set', async () => {
  // separate app built with staticDir = temp dir containing index.html "<!doctype html><title>Basalt</title>"
  expect((await spa.inject({ method: 'GET', url: '/server-health' })).body).toContain('<title>Basalt</title>');
  expect((await spa.inject({ method: 'GET', url: '/api/nope' })).statusCode).toBe(404);
});
```

Before calling `ready()`, the test adds `app.post('/api/_t', { preHandler: requireAdmin }, async () => ({ ok: true }))`.

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- http`. Expected: FAIL.
- [ ] **Step 3: Implement `app.ts` and `security.ts`.**
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- http`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): http app skeleton with CSP, origin and CSRF checks"`

---

### Task 7: First-run setup routes

**Files:**
- Create: `server/src/http/setup-routes.ts`, and `server/src/http/auth-routes.ts` with only `GET /api/auth/session` for now (Task 8 adds the rest). Both are registered by `buildApp`.
- Test: `server/test/setup.int.test.ts`

**Interfaces:**
- Consumes: `AdminRepo`, `SessionStore`, `hashPassword`, `validateUsername`, `validateNewPassword`, `newTotpSecret`, `totpUri`, `verifyTotp`, `generateRecoveryCodes`, `hashRecoveryCode`, `safeEqual`, `setSessionCookie`, `requireSetupSession`, `audit`.
- **Produces these routes** (bodies typed by `@basalt/shared`):
  - **`GET /api/auth/session` → `SessionInfo`.** Used by setup and login alike. `csrfToken` is set when any session is present. `username` is set only for admin sessions.
  - **`POST /api/setup/start` (`SetupStartRequest`) → `SetupStartResponse`, plus a setup-session cookie.**
    - Returns 409 `{error:'setup_done'}` when the setup state is done.
    - Returns 403 `{error:'setup_token'}` when `!safeEqual(setupToken, config.setupToken)`.
    - Returns 400 on a bad username or password.
    - `qrSvg` comes from `QRCode.toString(totpUri, { type: 'svg', margin: 1 })`.
    - Replaces an incomplete setup, and revokes all existing sessions.
  - **`POST /api/setup/verify-totp` `{ code }`, with a setup session → `SetupVerifyResponse`.**
    - Returns 400 `{error:'invalid_code'}` on a wrong code.
    - On success, stores the time step, generates and stores the 10 recovery codes, and returns them once.
  - **`GET /api/setup/recovery-kit`, with a setup session → `RecoveryKit`.**
    - Returns 409 `{error:'codes_first'}` until the recovery codes exist.
    - `secretKey` is `config.secretKey` in base64.
    - `generatedFor` is `config.publicOrigin`.
  - **`POST /api/setup/finish` `{ savedRecoveryKit: true }`, with a setup session → `CsrfResponse`.**
    - Returns 400 `{error:'confirm_kit'}` unless the value is literally `true`, and 409 `{error:'codes_first'}` without codes.
    - On success: `completeSetup`, promote the session, and audit `setup.completed`.
  - Every `/api/setup/*` route returns 409 `{error:'setup_done'}` once setup is done. All setup routes check the origin (Task 6). The CSRF header is required on `verify-totp` and `finish`.

- [ ] **Step 1: Write the failing tests**

```ts
const start = (body: object, headers: object = {}) => app.inject({ method: 'POST', url: '/api/setup/start', payload: body, headers });
it('reports setup needed', async () => expect((await app.inject({ method: 'GET', url: '/api/auth/session' })).json()).toMatchObject({ setupState: 'needed', authenticated: false }));
it('requires the setup token', async () => { const r = await start({ setupToken: 'nope'.repeat(8), username: 'owner', password: 'correct horse battery' }); expect(r.statusCode).toBe(403); expect(r.json().error).toBe('setup_token'); });
it('validates the password', async () => expect((await start({ setupToken: TOKEN, username: 'owner', password: 'short' })).statusCode).toBe(400));
it('runs the full setup flow', async () => {
  const s = await start({ setupToken: TOKEN, username: 'owner', password: 'correct horse battery' });
  expect(s.statusCode).toBe(200); const { totpSecret, qrSvg } = s.json(); expect(qrSvg).toContain('<svg');
  const cookie = cookieFrom(s); const { csrfToken } = (await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } })).json();
  const h = { cookie, 'x-csrf-token': csrfToken };
  expect((await app.inject({ method: 'GET', url: '/api/setup/recovery-kit', headers: h })).json().error).toBe('codes_first');
  expect((await app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code: '000000' } })).json().error).toBe('invalid_code');
  const v = await app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code: await generate({ secret: totpSecret }) } });
  expect(v.json().recoveryCodes).toHaveLength(10);
  expect((await app.inject({ method: 'GET', url: '/api/setup/recovery-kit', headers: h })).json().secretKey).toBe(deps.config.secretKey.toString('base64'));
  expect((await app.inject({ method: 'POST', url: '/api/setup/finish', headers: h, payload: { savedRecoveryKit: false } })).json().error).toBe('confirm_kit');
  expect((await app.inject({ method: 'POST', url: '/api/setup/finish', headers: h, payload: { savedRecoveryKit: true } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } })).json()).toMatchObject({ setupState: 'done', authenticated: true, username: 'owner' });
});
it('locks every setup route once done', async () => {
  expect((await start({ setupToken: TOKEN, username: 'x', password: 'correct horse battery' })).json().error).toBe('setup_done');
  expect((await app.inject({ method: 'GET', url: '/api/setup/recovery-kit' })).json().error).toBe('setup_done');
});
it('restarting an incomplete setup needs the token and kills the old setup session', async () => { /* fresh app: start → start again with token → first cookie gets 401 on verify-totp */ });
```

`cookieFrom(res)` is a helper in `test/helpers/app.ts`. It extracts the `basalt_session=…` pair from `set-cookie`.

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- setup`. Expected: FAIL.
- [ ] **Step 3: Implement `setup-routes.ts`** with zod schemas per body.
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- setup`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): first-run setup with setup token, TOTP, recovery codes and kit"`

---

### Task 8: Login, logout and sessions routes

**Files:**
- Modify: `server/src/http/auth-routes.ts` (created in Task 7)
- Test: `server/test/login.int.test.ts`

**Interfaces:**
- Consumes: Tasks 4–7.
- **Produces these routes:**
  - **`POST /api/auth/login` (`LoginRequest`) → `CsrfResponse`, plus an admin-session cookie.**
    - **Order of checks:**
      1. Return 409 `{error:'setup_needed'}` unless setup is done.
      2. Return 429 `{error:'too_many_attempts', message:'Too many attempts. Try again in a few minutes.'}` if `throttle.isBlocked(req.ip)`.
      3. Verify the username, the password, and then the code. A 6-digit code goes through `verifyTotp` with `afterTimeStep = totpLastStep`. Anything else is tried as a recovery code via `consumeRecoveryCode(hashRecoveryCode(code))`.
    - **Any failure:** `recordFailure(ip)`, audit `auth.login_failed` (with the username, never the password or code), and return 401 `{error:'invalid_credentials', message:'Wrong username, password or code.'}`.
    - **Success:** `throttle.reset(ip)`, store the TOTP step, create the admin session, and audit `auth.login` (detail `{ method: 'totp' | 'recovery_code' }`).
    - The password is verified even when the username is wrong (against a fixed dummy argon2id hash), so the timing doesn't reveal valid usernames.
  - **`POST /api/auth/logout`, with an admin session → 204.** Revokes the session and clears the cookie.
  - **`POST /api/auth/logout-others`, with an admin session → `{ revoked: number }`.** Audits `auth.logout_others`.

- [ ] **Step 1: Write the failing tests.** In `beforeAll`, complete setup through the API with the Task 7 flow, and keep `totpSecret` and the 10 recovery codes.

```ts
const login = (code: string, ip = '9.9.9.9', password = PW) => app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: ip, payload: { username: 'owner', password, code } });
it('logs in with a TOTP code and rejects its replay', async () => {
  const code = await generate({ secret });
  const ok = await login(code); expect(ok.statusCode).toBe(200); expect(ok.headers['set-cookie']).toMatch(/basalt_session=.*HttpOnly.*SameSite=Lax/i);
  expect((await login(code)).json().error).toBe('invalid_credentials');
});
it('gives one generic error for every wrong part', async () => {
  for (const r of [await login('000000'), await login(await generate({ secret }), '9.9.9.8', 'wrong password!!')])
    expect(r.json()).toEqual({ error: 'invalid_credentials', message: 'Wrong username, password or code.' });
});
it('accepts each recovery code once', async () => { expect((await login(codes[0].toUpperCase(), '7.7.7.7')).statusCode).toBe(200); expect((await login(codes[0], '7.7.7.6')).statusCode).toBe(401); });
it('blocks an IP after 5 failures', async () => {
  for (let i = 0; i < 5; i++) await login('000000', '6.6.6.6');
  expect((await login(await generate({ secret }), '6.6.6.6')).statusCode).toBe(429);
});
it('throttle keys on forwarded client IP', async () => {
  // app built with trustProxy: true; requests come from remoteAddress 172.18.0.5 (Caddy) with x-forwarded-for A or B
  for (let i = 0; i < 5; i++) await proxied.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '172.18.0.5', headers: { 'x-forwarded-for': '203.0.113.1' }, payload: bad });
  const r = await proxied.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '172.18.0.5', headers: { 'x-forwarded-for': '203.0.113.2' }, payload: good });
  expect(r.statusCode).toBe(200);
});
it('logs out and logs out others', async () => { /* two logins → logout-others from A returns {revoked:1}; B's session 401 on logout; A logout → 204 then A session 401 */ });
it('writes audit rows without secrets', async () => {
  const rows = (await deps.meta.query("select action, detail::text d from audit_log where action like 'auth.%'")).rows;
  expect(rows.some(r => r.action === 'auth.login_failed')).toBe(true);
  expect(rows.map(r => r.d ?? '').join()).not.toContain(PW);
});
```

The `throttle keys on forwarded client IP` test uses a second app built with `makeTestApp({ trustProxy: true })`, with setup completed the same way.

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- login`. Expected: FAIL.
- [ ] **Step 3: Implement `auth-routes.ts`.**
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- login`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(server): login with TOTP or recovery code, throttling, logout"`

---

### Task 9: Server registry, probes and VPS stats

**Files:**
- Create: `server/src/servers/probe.ts`, `server/src/servers/registry.ts`, `server/src/health/proc.ts`, `server/src/health/vps.ts`, `server/src/http/server-routes.ts`
- Test: `server/test/proc.test.ts`, `server/test/servers.int.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ProbeResult =
    | { status: 'online'; versionString: string; versionNum: number; uptimeSeconds: number; connections: number; maxConnections: number; sharedBuffers: string }
    | { status: 'offline' | 'version-mismatch'; detail: string };
  export function probeServer(endpoint: PgEndpoint, user: string, password: string, expectedMajor: number): Promise<ProbeResult>
  // connects to db 'postgres' with connectionTimeoutMillis 3000, query_timeout 3000;
  // major = Math.floor(server_version_num / 10000); mismatch detail: `expected ${expected}, found ${major}`;
  // offline detail: `can't reach ${host}:${port} — is basalt-pg${expected} running? Check that pg${expected} is in COMPOSE_PROFILES.`
  export class ServerRegistry {
    constructor(meta: pg.Pool, config: Config)
    syncManaged(): Promise<void>   // upsert managed rows named `basalt-pg<major>` for config.pgVersions (host/port/is_primary from config);
                                   // managed rows whose major is not in config → status 'disabled'
    probeAll(): Promise<ServerView[]>  // probes non-disabled servers in parallel, writes status/status_detail/last_checked_at, returns ServerView[] sorted by majorVersion
  }
  export interface CpuTimes { idle: number; total: number }
  export function parseProcStat(text: string): CpuTimes          // first line starting "cpu "; idle = idle + iowait; total = sum of first 8 fields
  export function cpuPercent(prev: CpuTimes, cur: CpuTimes): number // 0–100 rounded to 1 decimal; 0 when total delta ≤ 0
  export function parseMeminfo(text: string): { totalBytes: number; availableBytes: number } // kB × 1024
  export class VpsSampler {
    constructor(opts: { procRoot: string; diskPath: string; intervalMs?: number /* 10000 */ })
    sampleOnce(): Promise<VpsStats>  // missing /proc files (e.g. on Windows) → those fields null, never throws
    start(): void; stop(): void; latest(): VpsStats
  }
  ```
  - **Routes**, both behind `requireAdmin`:
    - `GET /api/servers` → `ServerView[]`, via `probeAll()`
    - `GET /api/health/vps` → `VpsStats`, via `vps.latest()`
  - **Disk** uses `fs.promises.statfs(diskPath)`: total `blocks*bsize`, used `(blocks-bfree)*bsize`.
  - **Memory used** is `total - available`.

- [ ] **Step 1: Write the failing unit tests** in `proc.test.ts`

```ts
const stat1 = 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 ...';
const stat2 = 'cpu  150 0 150 750 150 0 0 0 0 0\n';
it('parses /proc/stat', () => expect(parseProcStat(stat1)).toEqual({ idle: 800, total: 1000 }));
it('computes CPU %', () => expect(cpuPercent(parseProcStat(stat1), parseProcStat(stat2))).toBe(50));
it('returns 0 without a delta', () => expect(cpuPercent(parseProcStat(stat1), parseProcStat(stat1))).toBe(0));
it('parses meminfo', () => expect(parseMeminfo('MemTotal:       8000000 kB\nMemFree: 1 kB\nMemAvailable:   6000000 kB\n')).toEqual({ totalBytes: 8_192_000_000, availableBytes: 6_144_000_000 }));
it('degrades to nulls without /proc', async () => {
  const s = await new VpsSampler({ procRoot: '/definitely/missing', diskPath: os.tmpdir() }).sampleOnce();
  expect(s.cpuPercent).toBeNull(); expect(s.memTotalBytes).toBeNull(); expect(s.diskTotalBytes).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Write the failing integration tests** in `servers.int.test.ts`. They start `startPg(17)` and `startPg(18)`. The config has `pgVersions: [17, 18, 19]`, endpoints 17→pg17 and 18→pg18, and 19 pointing at pg18's endpoint (the mismatch case).

```ts
it('reports online servers with live stats', async () => {
  await registry.syncManaged(); const v = await registry.probeAll();
  expect(v.map(s => [s.name, s.status])).toEqual([['basalt-pg17', 'online'], ['basalt-pg18', 'online'], ['basalt-pg19', 'version-mismatch']]);
  expect(v[1]).toMatchObject({ isPrimary: true, majorVersion: 18 }); expect(v[1].maxConnections).toBeGreaterThan(0);
  expect(v[2].statusDetail).toBe('expected 19, found 18');
});
it('reports an unreachable server as offline with a COMPOSE_PROFILES hint', async () => {
  const r = await probeServer({ host: '127.0.0.1', port: 1 }, 'basalt_admin', 'x', 19);
  expect(r).toMatchObject({ status: 'offline' }); expect((r as { detail: string }).detail).toContain('COMPOSE_PROFILES');
});
it('disables versions removed from config', async () => {
  const reg2 = new ServerRegistry(meta, { ...config, pgVersions: [17, 18] }); await reg2.syncManaged();
  expect((await reg2.probeAll()).find(s => s.majorVersion === 19)!.status).toBe('disabled');
});
it('requires login for the routes', async () => expect((await app.inject({ method: 'GET', url: '/api/servers' })).statusCode).toBe(401));
```

- [ ] **Step 3: Run and confirm they fail.** Run: `npm test -w server -- proc servers`. Expected: FAIL.
- [ ] **Step 4: Implement the five modules,** and register `server-routes` in `buildApp`.
- [ ] **Step 5: Run and confirm they pass.** Run: `npm test -w server`. Expected: everything so far PASSES.
- [ ] **Step 6: Commit:** `git commit -m "feat(server): managed server registry, probes and VPS stats"`

---

### Task 10: `startServer`, process entry, CLI and dev database

**Files:**
- Create: `server/src/main.ts`, `server/src/cli/index.ts`, `server/.env.dev.example`, `deploy/docker-compose.dev.yml`
- Test: `server/test/main.int.test.ts`

**Interfaces:**
- Produces:
  - `startServer(config: Config): Promise<{ app: FastifyInstance; url: string; close(): Promise<void> }>`. **Startup sequence:**
    1. `waitForPostgres` on the primary endpoint
    2. `ensureMetaDatabase`
    3. create the meta pool
    4. `runMigrations` from the compiled `db/migrations` directory next to the module
    5. `registry.syncManaged()`
    6. `vps.start()`
    7. `buildApp`
    8. `listen({ host: '0.0.0.0', port: config.httpPort })`
  - **When run as the process entry,** `main.ts` calls `startServer(loadConfig(process.env))`. It prints `ConfigError` messages without a stack and exits 1. It closes gracefully on SIGTERM and SIGINT.
  - **CLI:** `basalt reset-admin` runs `resetAdmin(admins, meta)`: `admins.deleteAll()`, then audit `admin.reset`. It prints:
    > Admin account removed. Open the dashboard and complete first-run setup again (you'll need BASALT_SETUP_TOKEN). Projects are untouched.
    
    Unknown commands print usage and exit 2.
  - **`.env.dev.example`:**
    - Origin and cookies: `BASALT_PUBLIC_ORIGIN=http://localhost:5173`, `BASALT_COOKIE_SECURE=false`.
    - Postgres: `BASALT_PG_VERSIONS=17,18`, `BASALT_PG_PRIMARY_VERSION=18`, `BASALT_PG_ENDPOINT_17=localhost:55417`, `BASALT_PG_ENDPOINT_18=localhost:55418`, `BASALT_PG_ADMIN_PASSWORD=dev-admin-password`.
    - Setup token: `BASALT_SETUP_TOKEN=dev-setup-token-0123456789abcdef`.
    - Secret key: a comment explaining how to generate `BASALT_SECRET_KEY` (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
  - **`docker-compose.dev.yml`** has two services, `dev-pg17` and `dev-pg18`:
    - images from `PG_IMAGES`
    - `POSTGRES_USER=basalt_admin`, `POSTGRES_PASSWORD=dev-admin-password`
    - `PGDATA=/var/lib/postgresql/<major>/docker`, with a named volume mounted at `/var/lib/postgresql`
    - the `-c shared_preload_libraries=pg_stat_statements -c password_encryption=scram-sha-256` flags
    - ports `127.0.0.1:55417:5432` and `127.0.0.1:55418:5432`
  - **Root scripts:** `dev:db` (`docker compose -f deploy/docker-compose.dev.yml up -d`), `dev:server` (`npm run dev -w server`), `dev:web` (`npm run dev -w web`).

- [ ] **Step 1: Write the failing tests**

```ts
it('boots end to end and serves healthz', async () => {
  const s = await startServer({ ...testConfig(pg), httpPort: 0 });
  expect(await (await fetch(`${s.url}/api/healthz`)).json()).toEqual({ ok: true });
  await s.close();
});
it('reset-admin returns the app to first-run setup', async () => {
  // complete setup via API as in Task 7, then:
  await resetAdmin(admins, meta);
  expect(await admins.setupState()).toBe('needed');
  expect((await meta.query("select count(*)::int n from audit_log where action='admin.reset'")).rows[0].n).toBe(1);
});
```

`testConfig(pg)` comes from `test/helpers/app.ts` (Task 6).

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w server -- main`. Expected: FAIL.
- [ ] **Step 3: Implement `main.ts`, `cli/index.ts`, the dev env example and the dev compose file.**
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w server -- main`. Expected: PASS.
- [ ] **Step 5: Manual check.** Copy `.env.dev.example` to `.env.dev` and fill in the key. Run `npm run dev:db`, then `npm run dev:server`, then `curl http://localhost:8080/api/healthz`. Expected: `{"ok":true}`. The server log shows two servers synced.
- [ ] **Step 6: Commit:** `git commit -m "feat(server): process entry, reset-admin CLI and dev database"`

---

### Task 11: Web scaffold: tokens, UI kit, API client, routing gate, e2e harness

**Files:**
- Create: `web/package.json`, `web/vite.config.ts`, `web/index.html`, `web/tsconfig.json`, `web/vitest.config.ts`, `web/src/brand.ts`, `web/src/main.tsx`, `web/src/router.tsx`, `web/src/styles/app.css`, `web/src/api/client.ts`, `web/src/api/queries.ts`, `web/src/auth/gate.ts`, `web/src/components/ui/*.tsx`, `web/src/components/shell/AuthLayout.tsx`, `e2e/playwright.config.ts`, `e2e/global-setup.ts`
- Test: `web/src/api/client.test.ts`, `web/src/auth/gate.test.ts`

**Interfaces:**
- Consumes: the `@basalt/shared` types.
- Produces:
  ```ts
  // brand.ts
  export const APP_NAME = 'Basalt';
  // api/client.ts
  export class ApiError extends Error { constructor(public status: number, public code: string, message: string) }
  export function setCsrfToken(token: string | null): void
  export function api<T>(path: string, init?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown }): Promise<T>
  //   same-origin credentials; JSON body; adds x-csrf-token on non-GET when set; 204 → undefined; non-2xx → ApiError(status, body.error ?? 'http_error', body.message ?? statusText)
  // api/queries.ts (TanStack Query)
  export const sessionQuery: { queryKey: ['session']; queryFn: () => Promise<SessionInfo> }  // also calls setCsrfToken(result.csrfToken)
  export function useSessionInfo(): UseQueryResult<SessionInfo>
  export function useServers(): UseQueryResult<ServerView[]>   // refetchInterval 15_000
  export function useVpsStats(): UseQueryResult<VpsStats>      // refetchInterval 10_000
  // auth/gate.ts
  export function resolveGate(s: SessionInfo, pathname: string): string | null  // returns redirect target or null
  ```
- **The gate rules:**
  1. If `setupState !== 'done'`, redirect to `/setup` unless already there.
  2. Otherwise, if not authenticated, redirect to `/login` unless already there.
  3. Otherwise, if authenticated and on `/login`, `/setup` or `/`, redirect to `/projects`.
  4. Otherwise, no redirect.
- **Routes** (in `router.tsx`, code-based TanStack Router):
  - The root `beforeLoad` uses `queryClient.ensureQueryData(sessionQuery)` and `resolveGate`, throwing `redirect`.
  - Paths: `/setup`, `/login`, `/projects`, `/server-health`, `/settings`. Pages arrive in Tasks 12–13. Use placeholder components here.
- **`app.css`:**
  - `@import "tailwindcss";` plus the font imports (`@fontsource-variable/inter`, `@fontsource-variable/jetbrains-mono`).
  - `@theme` defines `--color-bg`, `--color-panel`, `--color-border`, `--color-border-soft`, `--color-text`, `--color-strong`, `--color-muted`, `--color-faint`, `--color-accent`, `--color-on-accent`, `--color-danger`, `--color-danger-soft`, `--color-warn`, `--color-sidebar`, `--color-input`, `--color-input-border`, `--font-sans: "Inter Variable", "Segoe UI", system-ui, sans-serif` and `--font-mono: "JetBrains Mono Variable", Consolas, monospace`. Values come from Global Constraints.
  - The body is 13 px, `bg-bg`, `text-text`.
- **UI kit** (props named here are the contract; styling follows the mockups):
  - `Button({ variant: 'primary'|'secondary'|'ghost'|'danger', size?: 'sm'|'md', loading?, ...button props })`
  - `Input` (forwardRef, `mono?: boolean`)
  - `Field({ label, hint?, error?, children })`
  - `Panel({ className?, children })`
  - `StatCard({ label, value, unit?, progress?: number /*0–1*/, sub?, tone?: 'default'|'ok'|'warn' })`
  - `Badge({ tone: 'neutral'|'ok'|'warn'|'danger', children })`
  - `StatusDot({ tone: 'ok'|'warn'|'danger'|'off' })`
  - `Checkbox({ checked, onChange, label })`
  - `EmptyState({ icon, title, body, action? })`
  - `CopyButton({ text, label? })`, which shows the toast "Copied"
  - `PageHeader({ title, meta?, actions? })`
  - `Toaster` and `toast(message)`
  - `AuthLayout({ children })`: a centered card on the radial Midnight backdrop from mockup 02 §1, with the brand mark and `APP_NAME`
- **Vite:** dev server port 5173, proxy `/api` → `http://localhost:8080`, build output `web/dist`.
- **Playwright:**
  - `baseURL` is `process.env.E2E_BASE_URL ?? 'http://localhost:5173'`, with `ignoreHTTPSErrors: true`, Chromium only, `workers: 1`.
  - `globalSetup` runs `process.env.E2E_RESET_CMD ?? 'npm run cli -w server -- reset-admin'` with `execSync`, to start every run at first-run setup.
  - Tests read `process.env.E2E_SETUP_TOKEN ?? 'dev-setup-token-0123456789abcdef'`.
  - Root script: `"e2e": "playwright test -c e2e/playwright.config.ts"`.

- [ ] **Step 1: Write the failing tests**

```ts
// client.test.ts (vitest, mocked global fetch)
it('adds the CSRF header to writes only', async () => {
  setCsrfToken('tok'); await api('/api/x', { method: 'POST', body: { a: 1 } }); await api('/api/y');
  expect(fetchMock.mock.calls[0][1].headers['x-csrf-token']).toBe('tok');
  expect(fetchMock.mock.calls[0][1].body).toBe('{"a":1}');
  expect(fetchMock.mock.calls[1][1].headers['x-csrf-token']).toBeUndefined();
});
it('throws ApiError with the server code', async () => { fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_credentials', message: 'Wrong username, password or code.' }), { status: 401 })); await expect(api('/api/auth/login', { method: 'POST' })).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' }); });
it('returns undefined for 204', async () => { fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 })); expect(await api('/api/auth/logout', { method: 'POST' })).toBeUndefined(); });
// gate.test.ts
const s = (o: Partial<SessionInfo>): SessionInfo => ({ setupState: 'done', authenticated: false, username: null, csrfToken: null, ...o });
it.each([
  [s({ setupState: 'needed' }), '/projects', '/setup'],
  [s({ setupState: 'in-progress' }), '/setup', null],
  [s({}), '/projects', '/login'],
  [s({}), '/login', null],
  [s({ authenticated: true }), '/login', '/projects'],
  [s({ authenticated: true }), '/', '/projects'],
  [s({ authenticated: true }), '/server-health', null],
])('gate %#', (sess, path, want) => expect(resolveGate(sess, path)).toBe(want));
```

- [ ] **Step 2: Run and confirm they fail.** Run: `npm test -w web`. Expected: FAIL.
- [ ] **Step 3: Implement the scaffold, client, gate, UI kit, AuthLayout, router with placeholders, and the Playwright config.**
- [ ] **Step 4: Run and confirm they pass.** Run: `npm test -w web` (PASS), then `npm run build -w web` (it builds `web/dist` with no type errors).
- [ ] **Step 5: Visual check.**
  - Temporarily render a `/dev/kit` route showing every UI kit component.
  - Screenshot it with Playwright, `page.screenshot({ path: 'test-results/kit.png', fullPage: true })`.
  - Compare it with `docs/superpowers/specs/mockups/02-core-screens.png` for colors, radius, density and fonts.
  - Remove the route afterwards.
- [ ] **Step 6: Commit:** `git commit -m "feat(web): Midnight tokens, UI kit, API client, routing gate, e2e harness"`

---

### Task 12: Setup and login pages

**Files:**
- Create: `web/src/pages/SetupPage.tsx`, `web/src/pages/LoginPage.tsx`, `e2e/m1.spec.ts` (setup and login part)
- Modify: `web/src/router.tsx` (replace the placeholders)

**Interfaces:**
- Consumes: the Task 7 and Task 8 endpoints, the UI kit, `api`, `sessionQuery`.
- **The page contract.** These visible texts and `data-testid`s are what e2e relies on.
  - **`SetupPage`** is a 4-step wizard inside `AuthLayout`, with a step indicator showing "1 Account · 2 Authenticator · 3 Recovery codes · 4 Recovery kit".
    - **Step 1, Account:** fields "Setup token", "Username", "Password", "Confirm password", and the button "Continue".
      - Errors: `setup_token` shows "That setup token doesn't match. Find BASALT_SETUP_TOKEN in deploy/.env on your server." A confirm mismatch is caught on the client: "Passwords don't match".
    - **Step 2, Authenticator:** the QR image (`<img alt="QR code for your authenticator app">` from the `qrSvg` data URL) and the secret in mono (`data-testid="totp-secret"`).
      - The field is "6-digit code", with the button "Verify".
      - Error `invalid_code`: "That code didn't work. Check your phone's time and try the newest code."
    - **Step 3, Recovery codes:** the 10 codes in a 2-column mono grid (`data-testid="recovery-code"` each), with "Copy all" and "Download .txt" (file `basalt-recovery-codes.txt`).
      - The checkbox "I saved these codes somewhere safe" enables "Continue".
    - **Step 4, Recovery kit:**
      - Explanation: "Save this key off this server (e.g. in your password manager). If the VPS is ever lost, it lets you restore every project with the same passwords."
      - The key in mono (`data-testid="secret-key"`), with a `CopyButton`.
      - The checkbox "I saved the recovery kit" enables "Finish setup".
      - Finish calls `/api/setup/finish`, invalidates `['session']`, and navigates to `/projects`.
  - **`LoginPage`**, inside `AuthLayout`: the title "Sign in to " + `APP_NAME`, fields "Username", "Password", "Code", and the button "Sign in".
    - The Code hint: "6-digit code from your authenticator app, or a recovery code".
    - Errors render the server `message` (`invalid_credentials`, `too_many_attempts`).
    - Success navigates to `/projects`.

- [ ] **Step 1: Write the failing e2e tests** in `e2e/m1.spec.ts`. Use `test.describe.serial`, because the steps depend on each other.

```ts
import { generate } from 'otplib';
let secret = ''; let codes: string[] = [];
test('rejects a wrong setup token', async ({ page }) => {
  await page.goto('/'); await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel('Setup token').fill('x'.repeat(32)); await page.getByLabel('Username').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill(PW); await page.getByLabel('Confirm password').fill(PW);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText("That setup token doesn't match")).toBeVisible();
});
test('completes first-run setup', async ({ page }) => {
  // step 1 with the real token → step 2
  secret = (await page.getByTestId('totp-secret').innerText()).replace(/\s/g, '');
  await page.getByLabel('6-digit code').fill(await generate({ secret })); await page.getByRole('button', { name: 'Verify' }).click();
  codes = await page.getByTestId('recovery-code').allInnerTexts(); expect(codes).toHaveLength(10);
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await page.getByLabel('I saved these codes somewhere safe').check(); await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('secret-key')).toHaveText(/^[A-Za-z0-9+/]{43}=$/);
  await page.getByLabel('I saved the recovery kit').check(); await page.getByRole('button', { name: 'Finish setup' }).click();
  await expect(page).toHaveURL(/\/projects$/);
});
test('logs out and back in with TOTP, then with a recovery code', async ({ page }) => { /* user menu → Log out (Task 13 adds the menu; until then call POST /api/auth/logout via page.request) → /login; wrong code shows "Wrong username, password or code."; correct TOTP → /projects; log out; recovery code codes[0] → /projects */ });
```

- [ ] **Step 2: Run and confirm they fail.** With `dev:db`, `dev:server` and `dev:web` running, run `npm run e2e`. Expected: FAIL (placeholder pages).
- [ ] **Step 3: Implement both pages.** Use TanStack Query mutations. Disable the buttons while a request is pending.
- [ ] **Step 4: Run and confirm they pass.** Run: `npm run e2e`. Expected: PASS (3 tests).
- [ ] **Step 5: Visual check.** Screenshot each setup step and the login page. They should match the modal style of mockup 02 §1: backdrop, `#111318` card, 14 px radius, accent primary button.
- [ ] **Step 6: Commit:** `git commit -m "feat(web): first-run setup wizard and login page"`

---

### Task 13: Global shell, Projects, Server health and Settings pages

**Files:**
- Create: `web/src/components/shell/GlobalLayout.tsx`, `web/src/components/shell/TopNav.tsx`, `web/src/pages/ProjectsPage.tsx`, `web/src/pages/ServerHealthPage.tsx`, `web/src/pages/SettingsPage.tsx`
- Modify: `web/src/router.tsx`, `e2e/m1.spec.ts` (append tests)

**Interfaces:**
- Consumes: `useServers`, `useVpsStats`, `useSessionInfo`, `/api/auth/logout`, `/api/auth/logout-others`.
- **The page contract:**
  - **`TopNav`** (mockup 02 §2):
    - Left: the brand mark and `APP_NAME`.
    - Nav links: "Projects", "Server health", "Settings". The active link gets an accent underline.
    - Right: a disabled "New project" primary button (`title="Arrives in the next update"`) and an avatar button with the username's initials. It opens a menu with "Log out".
  - **`ProjectsPage`:**
    - `PageHeader` "Projects", with meta `"{n} Postgres servers · {online} online"`.
    - A server strip of 4 `StatCard`s:
      - "CPU": percent, progress
      - "Memory": "x.x / y GB", progress
      - "Disk": "x.x / y GB", progress
      - "Postgres servers": "{online} / {enabled} online"
      - Show `—` for null values.
    - Then an `EmptyState`: title "No projects yet", body "Your projects will appear here. Creating projects arrives in the next update."
  - **`ServerHealthPage`:**
    - The same VPS cards, then a table with columns Server · Version · Status · Uptime · Connections · Shared buffers.
    - The version cell shows `Postgres {major}`, plus a `primary` badge on the primary server.
    - Status:
      - **online:** `StatusDot` ok + "Online"
      - **offline:** danger dot + "Offline", with `statusDetail` below in muted text
      - **version-mismatch:** warn dot + "Wrong version", with the detail below
      - **disabled:** off dot + "Turned off"
    - Uptime is human-readable ("3 d 4 h"). Connections are `n / max`.
  - **`SettingsPage`** has two sections:
    - **"Account":** the username, and a "Log out other sessions" button. It shows a toast "Logged out {n} other sessions".
    - **"Postgres versions":** the enabled versions from `useServers()` (managed only), each with `name`, `port 5432 (internal)` and status. A help box explains how to turn on another version:
      1. Add it to `BASALT_PG_VERSIONS` and `COMPOSE_PROFILES` in `deploy/.env`.
      2. Run `docker compose up -d` in `deploy/`.
      - Show the exact lines in a mono `CodeBlock`-style panel with a `CopyButton`.

- [ ] **Step 1: Write the failing e2e tests** (appended)

```ts
test('shows the Projects empty state and server strip', async ({ page }) => {
  await loginWithTotp(page);
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(page.getByText('No projects yet')).toBeVisible();
  await expect(page.getByText('Postgres servers')).toBeVisible();
});
test('lists both dev servers as online on Server health', async ({ page }) => {
  await page.getByRole('link', { name: 'Server health' }).click();
  await expect(page.getByRole('row', { name: /basalt-pg17.*Postgres 17.*Online/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /basalt-pg18.*Postgres 18.*primary.*Online/ })).toBeVisible();
});
test('logs out other sessions from Settings', async ({ page, browser }) => {
  const other = await browser.newContext(); const p2 = await other.newPage(); await loginWithTotp(p2);
  await page.getByRole('link', { name: 'Settings' }).click(); await page.getByRole('button', { name: 'Log out other sessions' }).click();
  await expect(page.getByText(/Logged out 1 other session/)).toBeVisible();
  await p2.reload(); await expect(p2).toHaveURL(/\/login$/);
});
test('logs out from the avatar menu', async ({ page }) => { await page.getByRole('button', { name: /account menu/i }).click(); await page.getByRole('menuitem', { name: 'Log out' }).click(); await expect(page).toHaveURL(/\/login$/); });
```

`loginWithTotp(page)` lives in the spec file. It waits for the next 30-second step whenever the last code used falls in the same step, because codes can't be replayed.

- [ ] **Step 2: Run and confirm they fail.** Run: `npm run e2e`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement the shell and pages.** Switch Task 12's logout test to use the avatar menu.
- [ ] **Step 4: Run and confirm they pass.** Run: `npm run e2e`. Expected: PASS (all). Then `npm test` passes.
- [ ] **Step 5: Visual check.** Screenshot Projects and Server health at 1440×900 and 1024×768. Compare them with mockup 02 §2 (top nav, stat cards, table density). At 1024 px nothing should overflow horizontally.
- [ ] **Step 6: Commit:** `git commit -m "feat(web): global shell, Projects, Server health and Settings pages"`

---

### Task 14: Docker image, Compose stack, Caddy and init script

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `deploy/docker-compose.yml`, `deploy/Caddyfile`, `deploy/.env.example`, `deploy/init.sh`, `docs/install.md`

**Interfaces:**
- **Dockerfile:**
  - **Build stage** (`node:26-bookworm-slim`): `npm ci`, `npm run build`, `npm prune --omit=dev`.
  - **Runtime stage** (`node:26-bookworm-slim`, `NODE_ENV=production`):
    - Copy `node_modules`, `server/dist`, `server/package.json`, `shared/` and `web/dist`.
    - `ENV BASALT_STATIC_DIR=/app/web/dist`.
    - `/usr/local/bin/basalt` is a 2-line shell wrapper: `exec node /app/server/dist/cli/index.js "$@"`.
    - `USER node`, `EXPOSE 8080`.
    - `HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8080/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`
    - `CMD ["node","/app/server/dist/main.js"]`.
- **`docker-compose.yml`** (project name `basalt`):
  - **`basalt-pg17`, `basalt-pg18`, `basalt-pg19`:**
    - profiles `pg17`, `pg18`, `pg19`; images equal to `PG_IMAGES`
    - `POSTGRES_USER: basalt_admin`, `POSTGRES_PASSWORD: ${BASALT_PG_ADMIN_PASSWORD}`
    - `PGDATA: /var/lib/postgresql/<major>/docker`, with volume `pg<major>_data:/var/lib/postgresql`
    - command `postgres -c shared_preload_libraries=pg_stat_statements -c password_encryption=scram-sha-256`
    - healthcheck `pg_isready -U basalt_admin -d postgres`
    - network `basalt_net`; **no `ports:`**; `restart: unless-stopped`
  - **`basalt-app`:**
    - `build: ..` (repo root)
    - Environment: `BASALT_PUBLIC_ORIGIN`, `BASALT_TRUST_PROXY: "true"`, `BASALT_PG_VERSIONS`, `BASALT_PG_PRIMARY_VERSION`, `BASALT_SECRET_KEY`, `BASALT_SETUP_TOKEN`, `BASALT_PG_ADMIN_PASSWORD`, and `BASALT_DISK_PATH: /pgdata-probe`. The last one points at a read-only mount of the primary's volume, `pg${BASALT_PG_PRIMARY_VERSION}_data:/pgdata-probe:ro`, so the disk card shows the Postgres volume's filesystem.
    - networks `basalt_net` and `edge`; `restart: unless-stopped`
    - **No `depends_on` on the pg services**, because profiles may disable them. `waitForPostgres` handles start-up order.
  - **`caddy`:**
    - `caddy:2.<latest>`, ports `80:80`, `443:443`, `443:443/udp`
    - volumes: `./Caddyfile:/etc/caddy/Caddyfile:ro`, `caddy_data`, `caddy_config`
    - env `BASALT_DOMAIN`, network `edge`, `restart: unless-stopped`
  - **Networks:**
    - `basalt_net` is `external: true`, with the name `basalt_net`.
    - `edge` is internal to the project.
- **Caddyfile:**
  ```
  {$BASALT_DOMAIN} {
  	encode zstd gzip
  	reverse_proxy basalt-app:8080
  }
  ```
- **`.env.example`:**
  - `BASALT_DOMAIN=db.example.com`, `BASALT_PUBLIC_ORIGIN=https://db.example.com`
  - `BASALT_PG_VERSIONS=17,18`, `BASALT_PG_PRIMARY_VERSION=18`, `COMPOSE_PROFILES=pg17,pg18`
  - empty `BASALT_SECRET_KEY=`, `BASALT_PG_ADMIN_PASSWORD=`, `BASALT_SETUP_TOKEN=`
  - a comment block explaining each variable and that `COMPOSE_PROFILES` must list `pg<major>` for every version in `BASALT_PG_VERSIONS`
- **`init.sh`** (bash, idempotent, run from `deploy/`):
  1. If `.env` is missing, copy `.env.example` to it.
  2. Fill each *empty* secret with `openssl rand`: `-base64 32` for the key, `-hex 24` for the admin password, `-hex 16` for the setup token. Never overwrite a value that already exists.
  3. Create `basalt_net` if `docker network inspect basalt_net` fails.
  4. Print the setup token and the next steps: `docker compose up -d --build`, then open `https://$BASALT_DOMAIN`.
- **`docs/install.md`:** the spec §13 steps for M1. It also explains:
  - how to save the recovery kit
  - how to change versions
  - `docker compose exec basalt-app basalt reset-admin`
  - that M1 doesn't expose Postgres outside Docker yet

- [ ] **Step 1: Validate the Compose file statically**

Run in `deploy/`, with a filled-in local `.env` (`BASALT_DOMAIN=localhost`, `BASALT_PUBLIC_ORIGIN=https://localhost`): `docker compose config --quiet`. Expected: exit 0.
Then run `COMPOSE_PROFILES=pg17,pg18 docker compose config --services`. Expected: `basalt-pg17`, `basalt-pg18`, `basalt-app` and `caddy` only.

- [ ] **Step 2: Run `init.sh` twice on a scratch copy and confirm it's idempotent**

Run: `cp -r deploy /tmp/basalt-init-test && cd /tmp/basalt-init-test && rm -f .env && bash init.sh && cp .env first.env && bash init.sh && diff first.env .env`. Expected: no diff. All three secrets are non-empty. `docker network inspect basalt_net` succeeds.

- [ ] **Step 3: Bring the stack up locally**

Run in `deploy/`: `docker compose up -d --build`, then wait until `docker compose ps` shows all services healthy or running. Then run `curl -k https://localhost/api/healthz`.
Expected: `{"ok":true}`. `docker stats --no-stream basalt-basalt-app-1` shows memory under ~150 MB.

- [ ] **Step 4: Commit:** `git commit -m "feat(deploy): Docker image, compose stack with per-version Postgres, Caddy, init script"`

---

### Task 15: Full-stack e2e and visual sign-off

**Files:**
- Modify: `e2e/playwright.config.ts`, if needed, so it can target the Compose stack
- Create: `docs/superpowers/plans/m1-verification.md` (screenshots list and results)

- [ ] **Step 1: Run the whole e2e suite against the Compose stack**

Run:
```bash
E2E_BASE_URL=https://localhost E2E_SETUP_TOKEN=<token from deploy/.env> E2E_RESET_CMD="docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -T basalt-app basalt reset-admin" npm run e2e
```
Expected: PASS (all). This proves the secure cookie over https, the proxy/IP handling and the static serving inside the image.

- [ ] **Step 2: Check the version-mismatch and offline display on the real stack**

1. Set `BASALT_PG_VERSIONS=17,18,19` without adding `pg19` to `COMPOSE_PROFILES`.
2. Run `docker compose up -d basalt-app`. Server health must show `basalt-pg19` as **Offline**, with the COMPOSE_PROFILES hint.
3. Revert, then `docker compose up -d basalt-app`.

- [ ] **Step 3: Visual sign-off**

Save 1440×900 screenshots of setup steps 1–4, login, Projects, Server health and Settings to `test-results/m1/`. Compare each against the mockups. List any visible deviation and its fix in `m1-verification.md`.

- [ ] **Step 4: Run the full test suite**

Run: `npm test && npm run build`. Expected: all PASS, and both builds succeed.

- [ ] **Step 5: Commit:** `git commit -m "test: M1 full-stack e2e and visual verification"`

---

## Spec coverage (M1 scope)

| Spec item | Task |
|---|---|
| §6 Compose, one `basalt-pg<major>` per enabled version, profiles, primary, no Docker socket, Caddy | 14 |
| §6 `basalt` metadata database, migrations on startup | 3, 10 |
| §6 Secrets: `BASALT_SECRET_KEY`, AES-256-GCM at rest | 1, 2, 5 |
| §7 Server object (managed kind, major version, primary, status) | 3, 9 |
| §8.1 Setup (admin, password ≥12, mandatory TOTP, 10 recovery codes, recovery kit with "I saved it") | 4, 7, 12 |
| §8.1 Login (password + code or recovery code, 5/15 min/IP, generic errors), sessions (12 h idle / 7 d), log out others | 4, 5, 8, 12, 13 |
| §8.1 Lockout recovery CLI `basalt reset-admin` | 10 |
| §8.2 Projects page (server strip, empty state) | 13 |
| §8.10 Server health (VPS CPU/mem/disk, per-server version/uptime/connections, primary marked) | 9, 13 |
| §8.11 Settings: account sessions; Postgres versions view with how-to | 13 |
| §10 CSP/headers, CSRF, origin check, zod validation | 6 |
| §11 Midnight tokens, bundled fonts, desktop-first | 11–13, 15 |
| §13 Install (init script, compose up, setup) | 14, 15 |

**Decisions this plan adds:**
- **A first-run setup token** (`BASALT_SETUP_TOKEN`). It closes the gap between deploying and finishing setup. Without it, anyone reaching the domain first could create the admin.
- **The project sidebar and per-server memory move to M2.** There are no projects in M1. Per-container memory can't be read without Docker access, so Server health shows `shared_buffers` instead.
- **`reset-admin` clears the whole admin account** (password, 2FA and recovery codes) and sends the owner back through setup. Projects are untouched.
