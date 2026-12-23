# Basalt M4 (SQL Editor) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner runs SQL against any project from the browser.
- **The page:** tables and columns on the left, tabs kept per project, Run (Ctrl + Enter) and Cancel, a results grid, Explain, Format, saved queries, history, and CSV / JSON export.
- **Each query runs as the project's own role,** with a time limit, an optional read-only mode per tab, and a guard that stops anything that could wipe live data until the owner types the project name.

**Architecture:**
- **The server is the authority.** Every run goes to `POST /api/projects/:name/sql/run`. The server:
  1. parses the text with the real Postgres parser (`libpg-query`, WASM);
  2. decides whether the guard applies, and answers `409 needs_confirmation` with the facts the dialog shows;
  3. otherwise runs the statements on a dedicated connection logged in as the project role (`sameuser` pg_hba rule, already in place since M3);
  4. answers with the rows of the last row-returning statement and a summary of each statement.

  The browser never decides what is safe.
- **One statement at a time, over the extended protocol.** The parser splits the text, and each statement goes to Postgres through `pg-cursor` (Parse/Bind/Execute). That has two effects:
  - a server that would split the text differently refuses with "cannot insert multiple commands", rather than running a statement the guard never saw;
  - the grid can stop at 1,000 rows without loading a whole table into memory.
- **Transactions:**
  - one statement runs in autocommit;
  - several statements run all-or-nothing inside `BEGIN … COMMIT`, unless the text has its own `BEGIN` / `COMMIT`;
  - a read-only tab runs everything inside `START TRANSACTION READ ONLY` plus a savepoint, and always rolls back.
- **Cancel** goes through the admin pool with `pg_cancel_backend`, only for the exact session the run opened. That session is matched by its pid, `application_name` and role.
- **The web page** is a full-width CodeMirror 6 editor (PostgreSQL dialect, completion from the schema), lazy-loaded at `/projects/$name/sql`. It follows mockup 05.

**Tech Stack:**
- **As M3, plus on the server:** `libpg-query` **18.3.0** (the WASM build of the Postgres 18 parser), `pg-cursor` **2.22.1** and `@types/pg-cursor` **2.7.2**.
- **Web:**
  - `codemirror` **6.0.2**, `@codemirror/lang-sql` **6.10.0**, `@codemirror/view` **6.44.4**, `@codemirror/state` **6.7.6**;
  - `@codemirror/language` **6.13.1**, `@codemirror/autocomplete` **6.20.4**, `@lezer/highlight` **1.2.5**;
  - `sql-formatter` **15.10.1**.

  Check the CodeMirror and sql-formatter APIs with Context7 before writing code against them.

**Spec:** [docs/superpowers/specs/2026-12-19-basalt-postgres-dashboard-design.md](../specs/2026-12-19-basalt-postgres-dashboard-design.md). Read §7 (Saved query and query history, Audit log), §8 (the one sidebar), §8.5, §10 and §11 before starting. Mockups:
- `docs/superpowers/specs/mockups/05-sql-editor.html` §1–§5 is the M4 layout;
- `02-core-screens.html` §3–§4 is the editor and guard you approved first.

05 wins where they differ.

**Branch:** work on `basalt-m4`, created from `main` at the commit that adds this plan.

**Rulings made while planning.** Each serves the spec's stated intent, and the owner can override any of them:
1. **The Read-only / Read & write switch lives in the editor toolbar,** not in the bar above the page. That bar holds only the breadcrumb (owner's rule, 2026-12-22). It belongs to the open tab, and new tabs start as Read & write, as in mockup 02.
2. **How statements group into transactions** (spec §8.5 says multiple statements are allowed, but not how they group):
   - **One statement runs on its own,** so `VACUUM` and `CREATE INDEX CONCURRENTLY` work.
   - **Several statements are all-or-nothing:** a failure rolls back everything in that run, as Postgres does for a multi-statement string.
   - **Text with its own `BEGIN`/`COMMIT`** runs as written. A `BEGIN` left open at the end is rolled back, and the result says so.
3. **Read-only is enforced by Postgres, and it can't be switched off from the text:**
   - The run is wrapped in `START TRANSACTION READ ONLY` and `SAVEPOINT basalt_read_only`. Inside a subtransaction Postgres refuses `SET transaction_read_only = off`.
   - The run always ends with `ROLLBACK`.
   - `BEGIN`, `COMMIT`, `ROLLBACK` and savepoint statements are refused in a read-only tab, because they would end its transaction.
   - The guard never asks in a read-only tab, because nothing there can change data. Read-only runs aren't audited, since the spec audits Read & write runs only.
4. **The time limit covers the whole run,** not each statement. The project's editor timeout (default 60 s) is a Node timer that cancels the session, with `statement_timeout` set to the same value as a backstop.
5. **Editor sessions get `lock_timeout = 10s`.** A statement that would wait longer for a lock gives up with Postgres's message. Without this, an `ALTER TABLE` waiting behind the app's queries would make the app's next queries queue behind it, freezing a live app. Cost: a schema change on a busy table may have to be retried at a quiet time.
6. **Result limits:**
   - The grid gets the first 1,000 rows, read in batches of 200 through a cursor that is closed early.
   - Each cell is cut at 10,000 characters.
   - A run stops collecting rows once they total 4,000,000 characters.
   - Values are shown as Postgres's own text, so `bigint` and `numeric` never lose digits.

   This keeps the dashboard within its memory budget (spec §4: under about 150 MB idle) whatever a query returns.
7. **What the guard checks:**
   - It triggers on every kind of `DROP` (spec: "table, schema, database, etc."), including `DROP OWNED`. It triggers on `TRUNCATE`, and on `DELETE` or `UPDATE` with no `WHERE` anywhere in the statement, including inside a `WITH`. It also triggers on `ALTER TABLE … DROP COLUMN`.
   - `EXPLAIN` without `ANALYZE` doesn't trigger it, because it never runs the statement.
   - The guard doesn't look inside `DO` blocks or function bodies. It protects against slips, not against code written on purpose.
8. **A query the parser can't read,** sent anyway as the spec says:
   - **Projects on Postgres 17 and 18:** the text goes as one extended-protocol statement, so Postgres reports the syntax error and nothing runs.
   - **Projects on Postgres 19:** the parser only knows Postgres 18's grammar, so a Read & write run of text it can't read asks first, as an "unreadable" guard hit. Cost: newer syntax on a 19 project needs the typed name until the parser catches up.
9. **Export:**
   - When a result fits in the grid (1,000 rows or fewer), Copy as JSON and Export CSV use the rows already shown, with no second run.
   - When it doesn't fit, the server runs the query again, streaming up to 100,000 rows, in a read-only session. It does this only for one plain `SELECT`: no `INTO`, no `FOR UPDATE`/`SHARE`, no data-changing `WITH`.
   - Anything else exports the rows shown, and says so.
10. **History and saved queries:**
    - History records every run that reached Postgres, keeps 500 per project (spec), and stores up to 20,000 characters of each query.
    - Saved queries are stored with Basalt, so they're on any computer and in the nightly backup of Basalt's own data. Names are 1–80 characters and unique per project. A project can have up to 200, each up to 100,000 characters.
    - Tabs stay in the browser's storage per project, up to 20.
11. **The audit row for a Read & write run is written before it runs** (statement text cut to 2,048 UTF-8 bytes), so a crash mid-run still leaves a trace. Guard overrides are audited as `sql.guard_override`.
12. **Read & write runs are refused while a restore is replacing the project's database.** Anything written then would be lost in the swap. Read-only runs still work.
13. **The grid is a plain HTML table** with a sticky header, not TanStack Table (spec §12 allows swapping minor libraries). Up to 1,000 rows need no virtualization, and the dependency buys nothing here.
14. **The editor page fills the window** below the breadcrumb, without the 1,100 px page column, so the editor and grid get the width. The route is lazy-loaded, so CodeMirror isn't in every page's bundle.
15. **Some M3 follow-ups are folded in** (Task 9), from `docs/superpowers/plans/2026-12-22-basalt-m3-decisions.md`:
    - When Postgres refuses a project's stored password, the message names Reset password, for restores and for the editor.
    - Changing a project's connection limit is refused while a restore holds the project.
    - The restore dialog states the real disk need.
    - Route tests are added for "Delete without a backup".

**Not in this plan:**
- **M5:** adopted projects. That covers asking for their password, limited mode, and the editor opening read-only for a superuser login. Also the narrower `basalt_` name reservation they need.
- **M6:** the Tables browser, Monitoring, Ctrl K, and Cancel for the queries an app is running.
- **No AI and no "fix my query".** Editing data in the grid is out too; changes go through SQL and the guard (spec §8.6).
- **The VPS install.** It is done with the owner, following `docs/install.md`.

## Global Constraints

- **All M1–M3 Global Constraints still apply.** That includes names, no Docker socket, Midnight tokens, the error JSON shape `{ error, message }`, Testcontainers tags in `server/test/helpers/images.ts`, and sidebar-only navigation with the bar above each page holding only the breadcrumb.
- **Queries run as the project's own role, never as `basalt_admin`** (spec §8.5).
  - Editor sessions connect with `user = role_name`, the password from `ProjectRepo.getPassword`, `database = db_name`, the endpoint `config.pgEndpoints[major]`, and `connectionTimeoutMillis` **5000**.
  - Each session's `application_name` is **`basalt-sql-<runId>`** (or `basalt-sql-schema`, `basalt-sql-guard`, `basalt-sql-explain`, `basalt-sql-export`).
  - Startup options: `-c statement_timeout=<ms> -c lock_timeout=<ms>`.
  - The password is never logged, audited or put in a message.
- **Superuser SQL inside a project database** still goes only through `AdminPools.withDatabase` and is schema-qualified. M4 adds none: cancel runs on the admin pool against the `postgres` database.
- **Basalt's own queries in a project-role session** schema-qualify every catalog object (`pg_catalog.pg_class`, `pg_catalog.format_type`, `operator(pg_catalog.!~~)`, …). The role controls its own `search_path`.
- **Limits:**

  | What | Value |
  |---|---|
  | Grid rows | 1,000 (1,001 read, to detect more) |
  | Fetch batch | 200 rows |
  | Cell | 10,000 characters |
  | Result budget | 4,000,000 characters |
  | Notices kept | 20, each cut to 500 characters |
  | Export | 100,000 rows, batches of 1,000 |
  | Lock timeout | 10 s for runs, 1 s for Basalt's own reads |
  | Guard and schema reads | 5 s statement timeout |
  | Runs at once | 3 per project |
  | Run text | 1,000,000 characters |
  | History | 500 per project; query kept to 20,000 characters, error to 500 |
  | Saved queries | 200 per project; name 1–80 characters; query up to 100,000 characters |
  | Schema panel | 1,000 relations |
  | Tabs | 20 per project |
  | `runId` | `^[A-Za-z0-9_-]{8,64}$` |

- **Time limit:** the project's `editorTimeoutSeconds` (default **60**). Message: **"Stopped after <n> s, the project's query time limit."** with the hint **"Change the limit in <project>'s Settings."**
- **Guard copy** (mockup 05 §4):
  - Each hit kind has a headline and a reason:

    | Kind | Headline | Reason |
    |---|---|---|
    | `delete_all` | "This query deletes every row in `<table>`" | "It's a `DELETE` with no `WHERE`, so nothing limits what it removes." |
    | `update_all` | "This query changes every row in `<table>`" | "It's an `UPDATE` with no `WHERE`, so every row gets the new values." |
    | `truncate` | "This query empties `<table>`" | "`TRUNCATE` removes every row at once." |
    | `drop` | "This query drops the `<object type>` `<name>`" | "Dropping it removes it and everything in it." |
    | `drop_column` | "This query drops the column `<table>.<column>`" | "Every value in that column is lost." |
    | `unreadable` | "Basalt can't check this query" | "Its checker doesn't know this Postgres 19 syntax yet, so it can't tell whether the query removes data." |

  - Panels: "Rows affected (estimate)", which shows "—" when unknown and "100,000+" at the cap, and "Latest backup you could restore", which shows "None yet" when there is none.
  - Field: "Type `<project>` to run it anyway". Buttons: "Cancel" and an action label (Task 10's `guardActionLabel`).
  - Several hits: the headline is "This query could remove data in <n> places", with each hit listed.
- **New error codes:**

  | Code | Status | Message |
  |---|---|---|
  | `needs_confirmation` | 409 | carries `guard: GuardReport` |
  | `confirm_mismatch` | 400 | "Type the project name exactly to run it anyway." |
  | `empty` | 400 | "There's nothing to run." |
  | `transaction_control` | 400 | "BEGIN, COMMIT, ROLLBACK and savepoints can't run in a read-only tab: they would end its read-only transaction." |
  | `too_many_runs` | 409 | "3 queries are already running in <project>. Wait for one to finish, or cancel it." |
  | `not_running` | 404 | — |
  | `not_explainable` | 400 | "Explain works on one SELECT, INSERT, UPDATE, DELETE or MERGE at a time." |
  | `not_exportable` | 400 | "Export runs one SELECT on its own. Run it alone, then export." |
  | `query_failed` | 422 | an export that failed before its first row; carries `sqlError` |
  | `no_password` | 409 | — |

  M3's `busy` 409 is reused for runs during a replace restore: "A restore is replacing <project>'s database right now. Run this again when it has finished."
- **Audit:**
  - `sql.run`: every Read & write run, before it executes. Target is the project name. Detail is `{ statements, sql }`, with `sql` cut to 2,048 UTF-8 bytes on a character boundary.
  - `sql.guard_override`: detail `{ kinds, sql }`, with `sql` the guarded statements' text joined by `;\n` and cut the same way.
  - Saved-query changes and history aren't audited.
- **CSV format** (server and web identical; `shared/fixtures/csv-cases.json` is the source of truth):
  - comma-separated, `\r\n` line ends, header row of column names, no BOM;
  - a field is quoted when it contains `,` `"` `\r` `\n`, or starts or ends with a space;
  - `"` is doubled inside quotes;
  - `NULL` is an empty unquoted field, and an empty string is `""`.
- **JSON export:** an array of objects keyed by column name, with values as Postgres text or `null`. A repeated column name gets `_2`, `_3`, … in order.
- **Type labels:** the label is `pg_catalog.format_type(oid, NULL)` with these replacements:

  | `format_type` gives | Label |
  |---|---|
  | `integer` | `int` |
  | `smallint` | `smallint` |
  | `timestamp with time zone` | `timestamptz` |
  | `timestamp without time zone` | `timestamp` |
  | `time with time zone` | `timetz` |
  | `time without time zone` | `time` |
  | `character varying` | `varchar` |
  | `character` | `char` |
  | `double precision` | `float8` |
  | `boolean` | `bool` |

  The replacements also apply inside an array type, so `integer[]` becomes `int[]`.
- **Mockups:**
  - **05 §1:** the page, with the switch in the toolbar.
  - **05 §2:** running, failed and Explain states.
  - **05 §3:** a read-only tab and History.
  - **05 §4:** the guard, unchanged from 02 §4 apart from the wider rules list.
  - **05 §5:** the save dialog.

## Review Focus

1. **Text the server would split differently from the parser** must never run a statement the guard didn't see. Examples: `SET standard_conforming_strings = off; SELECT 'x\''; DELETE FROM t; --'`, or Postgres-19-only syntax on a 19 project. Covered by Task 4 `a statement the server reads as two is refused, not run` and Task 2 `an unreadable query on Postgres 19 is a guard hit`.
2. **Non-ASCII text before a failing or guarded statement.** libpg-query reports byte offsets, while JavaScript and CodeMirror count UTF-16 units, so the error underline and the statement shown in the guard dialog must still be exact. Covered by:
   - Task 2: `statement offsets are characters after multi-byte text`
   - Task 4: `an error position after 'é' points at the right character`
3. **Escaping a read-only tab.** None of these may change anything: `SET transaction_read_only = off; UPDATE …`, `COMMIT; DELETE …`, `SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE; …`, or a function that writes. Covered by Task 4 `read-only: none of these escapes changes data` (one case per escape).
4. **Huge results must not exhaust the dashboard's memory:** `SELECT * FROM generate_series(1, 10000000)`, a 50 MB text value, or 1,000 rows of 1 MB each. Covered by Task 4 `ten million rows return 1,000 and close the cursor`, `a 50 MB value is cut to 10,000 characters` and `the result budget stops collecting rows`.
5. **Cancel must hit only the run it names.** A cancel arriving after the run finished must never cancel another session that reused the pid. A browser tab closed mid-run cancels the query. Covered by:
   - Task 5: `cancel after the run finished cancels nothing` and `cancel matches pid, application_name and role`
   - Task 8: `closing the request cancels the run`

---

## File map

**Server** (new unless marked):
- `server/src/db/migrations/006_sql_editor.sql`: the `saved_query` and `query_history` tables.
- `server/src/sql/analyze.ts`: parsing, statement slices, guard findings and statement flags. Pure.
- `server/src/sql/types.ts`: type labels and `cutUtf8`. Pure.
- `server/src/sql/connect.ts`: `connectAsProject` and `withReadOnlySession`.
- `server/src/sql/runner.ts`: runs statements, collects results, and handles timeout, cancel and the concurrency cap.
- `server/src/sql/guard.ts`: `guardHits` (pure) and `estimateHits` (database).
- `server/src/sql/explain.ts`, `server/src/sql/schema.ts`, `server/src/sql/export.ts`.
- `server/src/sql/csv.ts`: CSV and JSON encoding. Pure.
- `server/src/sql/repo.ts`: `SavedQueryRepo` and `QueryHistoryRepo`.
- `server/src/sql/service.ts`: `SqlService`.
- `server/src/http/sql-routes.ts`.
- `server/src/projects/login-errors.ts`.
- **Modify:**
  - `server/src/errors.ts`: an optional extra body.
  - `server/src/http/app.ts`: `sql` in deps, the error handler, register routes.
  - `server/src/start.ts`: wiring and shutdown.
  - `server/src/backups/restore.ts`: the password-refused message.
  - `server/src/projects/service.ts`: the busy check on the limit.
  - `server/src/http/backup-routes.ts`: `dbSizeBytes`.
  - `server/test/helpers/app.ts`: the `sql` dep.
  - `server/package.json`.
- `shared/src/index.ts` (modify), `shared/fixtures/sql-guard.json`, `shared/fixtures/csv-cases.json`.

**Web:**
- `web/src/lib/sql-tabs.ts`, `web/src/lib/sql-text.ts`, each with a `.test.ts`.
- `web/src/components/sql/`: `CodeEditor.tsx`, `editor-theme.ts`, `SchemaPanel.tsx`, `EditorTabs.tsx`, `EditorToolbar.tsx`, `ResultsPanel.tsx`, `ResultsGrid.tsx`, `HistoryList.tsx`, `GuardDialog.tsx`, `SaveQueryDialog.tsx`.
- `web/src/pages/project/SqlEditorPage.tsx`.
- **Modify:**
  - `web/src/api/client.ts`: `ApiError.body`, `apiDownload`.
  - `web/src/api/queries.ts`, `web/src/router.tsx`, `web/src/lib/nav.ts` (+ test).
  - `web/src/components/shell/AppSidebar.tsx`, `web/src/components/shell/AppLayout.tsx`.
  - `web/src/pages/project/OverviewPage.tsx`, `web/src/components/backups/RestoreDialog.tsx`.
  - `web/package.json`.

**Other:** `docs/install.md` (modify), `e2e/m4.spec.ts`, `docs/superpowers/specs/mockups/05-sql-editor.html` and `.png` (added with this plan).

---

### Task 1: Shared types, migration and the two repositories

**Files:**
- Create: `server/src/db/migrations/006_sql_editor.sql`, `server/src/sql/repo.ts`
- Modify: `shared/src/index.ts`, `server/package.json` (add `libpg-query@18.3.0`, `pg-cursor@2.22.1`, dev `@types/pg-cursor@2.7.2`; pin exact versions), `server/test/meta.int.test.ts` (migration list)
- Test: `server/test/sql-repo.int.test.ts`

**Interfaces:**
- Produces (shared):
```ts
export interface SqlColumn { name: string; type: string }
export interface SqlRowSet { statementIndex: number; columns: SqlColumn[]; rows: Array<Array<string | null>>; truncated: boolean; cellsCut: boolean }
export interface SqlStatementResult { index: number; offset: number; length: number; command: string | null; rowCount: number | null; durationMs: number }
export type SqlErrorKind = 'postgres' | 'read_only' | 'timeout' | 'cancelled' | 'login';
export interface SqlError { kind: SqlErrorKind; message: string; detail: string | null; hint: string | null; code: string | null; statementIndex: number | null; position: number | null } // position: 0-based UTF-16 offset in the run text
export type SqlRunStatus = 'ok' | 'error' | 'cancelled' | 'timeout';
export interface SqlRunResult {
  status: SqlRunStatus; statements: SqlStatementResult[]; rows: SqlRowSet | null; error: SqlError | null;
  durationMs: number; notices: string[];
  rolledBack: boolean;   // Read & write only: changes this run made were undone (failed all-or-nothing batch, or an unclosed BEGIN)
  exportable: boolean;   // exactly one plain SELECT: the server can export up to 100,000 rows of it
}
export interface SqlRunRequest { runId: string; sql: string; readOnly: boolean; confirmName?: string }
export type GuardKind = 'drop' | 'truncate' | 'delete_all' | 'update_all' | 'drop_column' | 'unreadable';
export interface GuardHit { statementIndex: number | null; kind: GuardKind; text: string; target: string | null; objectType: string | null; estimate: number | null }
export interface GuardReport { hits: GuardHit[]; latestBackupAt: string | null }
export interface SqlExplainResult { plan: string[] | null; error: SqlError | null }
export interface SqlSchemaColumn { name: string; type: string; nullable: boolean; primaryKey: boolean }
export interface SqlSchemaTable { schema: string; name: string; kind: 'table' | 'partitioned' | 'view' | 'materialized' | 'foreign'; rowEstimate: number | null; columns: SqlSchemaColumn[] }
export interface SqlSchema { tables: SqlSchemaTable[]; truncated: boolean }
export interface SavedQuery { id: number; name: string; sql: string; createdAt: string; updatedAt: string }
export interface SqlHistoryEntry { id: number; sql: string; sqlTruncated: boolean; readOnly: boolean; status: SqlRunStatus; rowCount: number | null; durationMs: number; error: string | null; ranAt: string }
export interface SqlHistoryPage { entries: SqlHistoryEntry[]; nextBefore: number | null }
```
- Produces (server):
```ts
export const SAVED_QUERY_LIMIT = 200, HISTORY_KEEP = 500, HISTORY_SQL_CHARS = 20_000, HISTORY_ERROR_CHARS = 500;
export class SavedQueryRepo {
  constructor(meta: pg.Pool);
  list(projectId: number): Promise<SavedQuery[]>;                                  // by name, case-insensitive
  create(projectId: number, name: string, sql: string): Promise<SavedQuery>;        // 409 name_taken "A saved query named “<name>” already exists." / 409 too_many "This project already has 200 saved queries."
  update(projectId: number, id: number, patch: { name?: string; sql?: string }): Promise<SavedQuery>; // 404 not_found unless the row is this project's; sets updated_at
  delete(projectId: number, id: number): Promise<void>;                             // 404 not_found
}
export class QueryHistoryRepo {
  constructor(meta: pg.Pool);
  add(projectId: number, e: { sql: string; readOnly: boolean; status: SqlRunStatus; rowCount: number | null; durationMs: number; error: string | null }): Promise<void>;
  page(projectId: number, o: { before?: number; limit: number }): Promise<SqlHistoryPage>; // newest first
}
```
- Migration:
  - **`saved_query`:** `id serial`, `project_id integer not null references project(id) on delete cascade`, `name text` (check 1–80 characters), `sql text` (check ≤ 100,000 characters), `created_at` and `updated_at timestamptz default now()`, `unique (project_id, name)`.
  - **`query_history`:** `id bigserial`, `project_id` (as above, cascade), `sql text`, `sql_truncated bool`, `read_only bool`, `status text` (check `ok|error|cancelled|timeout`), `row_count bigint`, `duration_ms integer`, `error text`, `ran_at timestamptz default now()`, with an index on `(project_id, id desc)`.
  - **`add`** cuts `sql` and `error` to their limits (setting `sql_truncated`). In the same transaction, it then deletes this project's rows that aren't among its newest 500.

- [ ] **Step 1: Write the failing tests** in `sql-repo.int.test.ts`, on a fresh meta database with migrations and a project row:
  - `saved queries are listed by name and their names are unique per project` (a second project may reuse a name)
  - `a 201st saved query is refused`
  - `update and delete refuse another project's saved query with 404`
  - `history keeps the newest 500 per project and leaves other projects alone`: add 503 to A and 3 to B, then expect A to hold 500 (its oldest 3 gone) and B to hold 3
  - `history cuts sql at 20,000 characters and marks it truncated`
  - `deleting the project removes its saved queries and history`
  - Update `meta.int.test.ts` so the expected migration list ends with `'006_sql_editor.sql'`.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-repo meta`.
- [ ] **Step 3: Implement** the shared types, the migration and the repos. Install the server dependencies with exact versions.
- [ ] **Step 4: Run them and see them pass.** Same command, plus `npm run typecheck`.
- [ ] **Step 5: Commit.** `feat(m4): saved queries, query history and the SQL editor types`

### Task 2: Parsing and guard findings

**Files:**
- Create: `server/src/sql/analyze.ts`, `server/src/sql/types.ts`, `shared/fixtures/sql-guard.json`
- Test: `server/test/sql-analyze.test.ts`, `server/test/sql-types.test.ts`

**Interfaces:**
- Produces:
```ts
// analyze.ts
export const PARSER_MAJOR = 18;
export interface GuardFinding {
  kind: Exclude<GuardKind, 'unreadable'>; target: string | null; objectType: string | null;
  relation: { schema: string | null; name: string } | null;  // for estimates: DELETE/UPDATE/TRUNCATE/DROP TABLE/DROP COLUMN
}
export interface AnalyzedStatement {
  index: number; text: string; offset: number; length: number;  // UTF-16, exact slice of the input (leading comments kept, no trimming)
  type: string;                    // parse node name: 'SelectStmt', 'DeleteStmt', 'TransactionStmt', …
  transactionKind: string | null;  // TransactionStmt.kind, e.g. 'TRANS_STMT_BEGIN'
  plainRead: boolean;              // SelectStmt with no intoClause, no lockingClause, no Insert/Update/Delete/Merge anywhere inside
  guard: GuardFinding[];
}
export type Analysis =
  | { ok: true; statements: AnalyzedStatement[] }
  | { ok: false; message: string; position: number | null };   // position: UTF-16 offset of cursorPosition
export async function analyzeSql(sql: string): Promise<Analysis>;
export function byteToCharOffset(text: string, byteOffset: number): number;
// types.ts
export function typeLabel(formatType: string): string;            // the Global Constraints alias table, also inside arrays
export function cutUtf8(text: string, maxBytes: number): string;   // never splits a character
```
- **Facts about libpg-query 18.3.0, checked:**
  - `parse()` resolves `{ version: 180006, stmts: [{ stmt: { DeleteStmt: {…} }, stmt_location?, stmt_len? }] }`.
  - `stmt_location` and `stmt_len` are **UTF-8 byte** offsets, and zero values are left out. A missing location means 0, and a missing length means "to the end". The length excludes the `;`.
  - A parse error rejects with `message` and `sqlDetails.cursorPosition` (a 0-based byte offset).
  - Shapes:
    - No `whereClause` key means no `WHERE`.
    - A CTE is `SelectStmt.withClause.ctes[].CommonTableExpr.ctequery`.
    - `AlterTableCmd.subtype` is `'AT_DropColumn'`.
    - `DropStmt.removeType` is `'OBJECT_TABLE'` and so on, with `objects` as `List.items` of `String.sval`.
    - `DropdbStmt.dbname`.
    - `TransactionStmt.kind`.
- **Rules:**
  - **Any node type starting with `Drop`** is a `drop` finding.
    - **`objectType`:** from `removeType` (`OBJECT_TABLE` → `table`, `OBJECT_MATVIEW` → `materialized view`; otherwise the words after `OBJECT_` in lowercase with `_` as spaces). It is `database` for `DropdbStmt`, `everything owned by` for `DropOwnedStmt`, and otherwise the node name between `Drop` and `Stmt`, lowercased.
    - **Hits:** one per object.
    - **Targets:** dotted names.
    - **`relation`:** only for tables.
  - **`TruncateStmt`:** one `truncate` finding per relation.
  - **`AlterTableStmt`:** one `drop_column` finding per `AT_DropColumn` command, with target `<table>.<column>` and the table as `relation`.
  - **A walk over the whole statement** finds every `DeleteStmt` / `UpdateStmt` without `whereClause` (`delete_all` / `update_all`, relation from `relation`). It skips the subtree of an `ExplainStmt` unless that statement has an `analyze` option whose argument isn't false, `off` or `0`.
  - **Display names:** `schema.name` when a schema is given, otherwise `name`.

- [ ] **Step 1: Write the failing tests.**
  - `shared/fixtures/sql-guard.json` holds `[{ sql, findings: [{ statementIndex, kind, target, objectType }] }]`, and `sql-analyze.test.ts` checks every case. Cases:
    - `delete from orders` → `delete_all`, target `orders`
    - `delete from orders where id = 1` → none
    - `with x as (delete from orders returning *) select * from x` → `delete_all`
    - `update billing.invoices set paid = true` → `update_all`, target `billing.invoices`
    - `truncate a, b` → two `truncate`
    - `drop table if exists t cascade` → `drop` / `table` / `t`
    - `drop schema s` → `drop` / `schema`
    - `drop index i` → `drop` / `index`
    - `drop owned by shop_api` → `drop` / `everything owned by`
    - `alter table t drop column c, add column d int` → one `drop_column` `t.c`
    - `explain delete from t` → none
    - `explain analyze delete from t` → `delete_all`
    - `select 1` → none
    - `begin; commit` → none
    - `do $$ begin delete from t; end $$` → none (ruling 7)
  - Further tests:
    - `statement offsets are characters after multi-byte text`: `"select 'é'; delete from orders where id = 1; truncate a;"` gives slices equal to `text.slice(offset, offset + length)` and starting with `delete` and `truncate`.
    - `the first statement keeps its leading comment`.
    - `a parse error gives the message and a character position`: `"select 'é', selec 1"`.
    - `plainRead: select yes; select into / for update / with-delete no`.
    - `transactionKind is set for BEGIN and COMMIT`.
    - `empty or comment-only text has no statements`.
  - `sql-types.test.ts`:
    - `typeLabel maps the alias table and arrays`
    - `cutUtf8 cuts at 2,048 bytes without splitting 'é' or an emoji`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-analyze sql-types`.
- [ ] **Step 3: Implement.** Decode slices from a `Buffer` of the input; `byteToCharOffset` = `buf.subarray(0, b).toString('utf8').length`.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(m4): parse SQL with the Postgres parser and find what the guard must ask about`

### Task 3: Logging in as the project role

**Files:**
- Create: `server/src/sql/connect.ts`, `server/src/projects/login-errors.ts`
- Test: `server/test/sql-connect.int.test.ts`

**Interfaces:**
- Produces:
```ts
// connect.ts
export interface ProjectLogin { major: number; database: string; user: string; password: string }
export interface SessionOptions { applicationName: string; statementTimeoutMs: number; lockTimeoutMs: number }
export async function connectAsProject(config: Config, login: ProjectLogin, o: SessionOptions): Promise<pg.Client>;
//   options: `-c statement_timeout=<ms> -c lock_timeout=<ms>`; application_name; connectionTimeoutMillis 5000; an 'error' listener so an idle error can't crash the process
export async function withReadOnlySession<T>(config: Config, login: ProjectLogin, o: { applicationName: string; statementTimeoutMs: number }, fn: (c: pg.Client) => Promise<T>): Promise<T>;
//   lock_timeout 1000; START TRANSACTION READ ONLY; SAVEPOINT basalt_read_only; fn; always ROLLBACK and end
// login-errors.ts
export interface LoginSubject { name: string; roleName: string; connectionLimit: number }
export function passwordRefusedMessage(p: LoginSubject): string;
//   "Postgres refused <role>'s stored password. If it was changed outside Basalt, use Reset password in <name>'s Settings, then update your app's URL."
export function projectLoginMessage(e: unknown, p: LoginSubject): string | null;
//   28P01 → passwordRefusedMessage; 53300 → "No connection is free for <role>: it is at its limit of <n>, or Postgres is full. Close some connections, or raise the limit in <name>'s Settings.";
//   3D000 → "<name>'s database isn't there right now. A restore may be swapping it; try again in a moment."; anything else → null
```

- [ ] **Step 1: Write the failing tests** (`makeTestApp`, create a project through `ProjectService`):
  - `connects as the project role with the run's application_name`: check `current_user` and the row in `pg_stat_activity`
  - `the session has the statement and lock timeouts`: check `SHOW statement_timeout` and `SHOW lock_timeout`
  - `a read-only session refuses writes and SET transaction_read_only = off`
  - `a read-only session rolls back even when fn throws`
  - `a wrong password maps to the Reset password message, which never contains the password`
  - `a role at its connection limit maps to the limit message`: `ALTER ROLE … CONNECTION LIMIT 1` plus one open session
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-connect`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(m4): project-role sessions and readable login failures`

### Task 4: The runner: statements, transactions, results and errors

**Files:**
- Create: `server/src/sql/runner.ts`
- Test: `server/test/sql-runner.int.test.ts`

**Interfaces:**
- Consumes: Task 2 `Analysis`, Task 3 `connectAsProject`, `projectLoginMessage`.
- Produces:
```ts
export const GRID_ROWS = 1000, FETCH_BATCH = 200, CELL_CHARS = 10_000, RESULT_CHARS = 4_000_000, NOTICE_LIMIT = 20, LOCK_TIMEOUT_MS = 10_000;
export interface RunTarget { projectName: string; connectionLimit: number; login: ProjectLogin; timeoutMs: number }
export interface RunInput { runId: string; text: string; readOnly: boolean; analysis: Analysis }
export class SqlRunner {
  constructor(o: { config: Config; pools: AdminPools; clock?: () => number });
  run(target: RunTarget, input: RunInput): Promise<SqlRunResult>;   // never throws for a Postgres or login failure: those are status 'error'
}
```
- **Statements:**
  - An `ok: true` analysis runs its statements.
  - `ok: false` runs the whole text as one statement (offset 0). Postgres then reports its own error. Ruling 8's Postgres 19 case is caught before this, by the guard (Task 6).
- **Executing one statement:**
  - Each statement is a `new Cursor(text, [], { rowMode: 'array', types: { getTypeParser: () => (v: string) => v } })`.
  - Rows are read with the **callback** form: `cursor.read(n, (err, rows, result) => …)`. The promise form resolves the rows only, while `result` carries `fields`, `command` and `rowCount`.
  - Reading continues in batches of 200 until fewer come back, until 1,001 rows are held, or until the character budget is spent. Then `cursor.close()` runs.
  - A statement with `fields.length > 0` becomes the current row set, replacing an earlier one.
  - **`rowCount`:** `result.rowCount` when the cursor ran to completion, `null` when closed early.
  - **Cells:** cut to 10,000 characters (setting `cellsCut`).
  - **`truncated`:** true when more than 1,000 rows existed or the budget stopped collection.
- **Transactions (ruling 2 and 3):**
  - **Read-only:** `START TRANSACTION READ ONLY`, then `SAVEPOINT basalt_read_only`, then the statements, then always `ROLLBACK`, and `rolledBack: false`.
    - A read-only input with any `transactionKind` throws `AppError(400, 'transaction_control', …)` before connecting.
    - The service checks this first (Task 8); the runner refuses too, so the check can never be bypassed.
  - **Read & write, one statement:** autocommit.
  - **Read & write, several statements, none of them a transaction statement:** `BEGIN`, the statements, `COMMIT`. On an error, `ROLLBACK` and `rolledBack: true`.
  - **Read & write, with transaction statements:** each statement runs as written.
    - The runner tracks whether a block is open: `TRANS_STMT_BEGIN` and `TRANS_STMT_START` open one; `COMMIT`, `ROLLBACK`, `PREPARE`, `COMMIT_PREPARED` and `ROLLBACK_PREPARED` close it.
    - If a block is open at the end or at an error, the runner sends `ROLLBACK` and sets `rolledBack: true`.
    - At the end, it also adds the notice "The run ended inside BEGIN with no COMMIT, so it was rolled back."
- **Errors:** a pg `DatabaseError` becomes `SqlError`, with `position = statement.offset + Number(e.position) - 1` when `e.position` is set. Special cases:
  - **`25006` in a read-only run:** `kind 'read_only'`, message "Not changed: this tab is read-only", detail = Postgres's message, hint "Switch the tab to Read & write to change data."
  - **`55P03`:** Postgres's message, with the hint "Another session holds a lock on this table. Basalt gives up after 10 s so your app isn't kept waiting; try again at a quieter time."
  - **A connect failure:** `kind 'login'` with `projectLoginMessage`, or "Postgres <major> isn't reachable right now."
- **Results:**
  - **Types:** after a successful run, one query (`pg_catalog.format_type` over `pg_catalog.pg_type` for the distinct OIDs) fills the column type labels through `typeLabel`. On an error, `rows` is `null`.
  - **Notices:** `client.on('notice')` collects `"<severity>: <message>"`, up to 20, each cut to 500 characters.
  - **`exportable`:** `analysis.ok`, exactly one statement, and that statement is `plainRead`.

- [ ] **Step 1: Write the failing tests** (`makeTestApp` and a created project; build a `RunInput` with `analyzeSql`):
  - `a select returns typed columns, text values and the row count`: `select 1::int8 as a, 'x'::text as b, null::numeric as c` gives types `bigint`, `text`, `numeric`, rows `[['1','x',null]]` and command `SELECT`
  - `several statements: the grid shows the last row-returning one and each statement is listed`
  - `several statements are all-or-nothing`: `create table t(a int); insert into t values (1); select 1/0` gives `rolledBack`, and `to_regclass('t')` is null afterwards
  - `a single VACUUM runs`
  - `a run with its own BEGIN and COMMIT keeps its changes`
  - `an unclosed BEGIN is rolled back and says so`
  - `read-only: a select works and nothing persists`
  - `read-only: none of these escapes changes data`, one case each:
    - `SET transaction_read_only = off; update …`
    - `SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE; update …`
    - a plpgsql function that inserts, called with `select f()`
    - `update` itself gives `kind 'read_only'`
    - `commit; delete from t` is refused with `400 transaction_control` before anything runs

    Each case is checked by counting rows from a separate session.
  - `a statement the server reads as two is refused, not run`: Read & write, the normal `analyzeSql` split of `SET standard_conforming_strings = off; SELECT 'x\''; DELETE FROM t; --'`.
    - The parser, with standard strings on, sees two statements and no `DELETE`.
    - With the setting off, the server reads the second as `SELECT 'x'''` followed by a `DELETE`, and must refuse it as multiple commands.
    - The result is an error, `rolledBack`, and `t` keeps its rows.
  - `an error position after 'é' points at the right character`: `select 'é'; select totl from t` gives a position equal to `text.indexOf('totl')`
  - `ten million rows return 1,000 and close the cursor`: `select g from generate_series(1, 10000000) g` finishes in under 5 s with `truncated` set, and no session of the role stays active afterwards
  - `a 50 MB value is cut to 10,000 characters`: `select repeat('x', 50000000)`
  - `the result budget stops collecting rows`: 1,000 rows of `repeat('x', 9000)`; collection stops by about 444 rows, with `truncated`
  - `a lock wait gives up after 10 s with the lock hint`: another session holds `ACCESS EXCLUSIVE` on the table; set `LOCK_TIMEOUT_MS` through an option, using 1 s in the test
  - `notices are collected`
  - `a wrong stored password is a login error, not a throw`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-runner`.
- [ ] **Step 3: Implement.** Accept `lockTimeoutMs` as a constructor option (default `LOCK_TIMEOUT_MS`) so the lock test stays short.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(m4): run SQL as the project role, statement by statement, with bounded results`

### Task 5: Time limit, cancel and the concurrency cap

**Files:**
- Modify: `server/src/sql/runner.ts`
- Test: `server/test/sql-runner-cancel.int.test.ts`

**Interfaces:**
- Produces (added to `SqlRunner`):
```ts
export const MAX_RUNS_PER_PROJECT = 3;
cancel(projectName: string, runId: string): Promise<boolean>;  // true when a matching active run was signalled
activeCount(projectName: string): number;
stop(): Promise<void>;                                         // cancels every active run; later run() calls are refused with 503 "Basalt is shutting down."
```
- **The registry:** a `Map` keyed `<project>\u0000<runId>` holding `{ pid: client.processID, appName, major, role, cancelled }`. It is added after connect and removed before `client.end()`.
- **`run()` refuses with an AppError:**
  - `409 too_many_runs` when `activeCount ≥ 3`;
  - `409 busy` "That run is already going." for a duplicate `runId`.
- **Signalling:**
  - **The whole-run timer** (`timeoutMs`) marks the run as timed out and signals.
  - **`cancel`** marks the run as cancelled and signals.
  - **The signal itself:** `select pg_catalog.pg_cancel_backend(a.pid) from pg_catalog.pg_stat_activity a where a.pid = $1 and a.application_name = $2 and a.usename = $3` on `pools.get(major)`.
- **Result for code `57014`:**
  - when the run was cancelled: status `cancelled`, `kind 'cancelled'`, message "Cancelled.";
  - when it timed out, or Postgres's statement timeout fired: status `timeout`, with the time-limit message and hint from Global Constraints.

- [ ] **Step 1: Write the failing tests:**
  - `cancel stops a running pg_sleep and the result says Cancelled`
  - `the time limit stops the whole run`: three `select pg_sleep(1)` with a 2 s limit give `timeout` after the second statement; the elapsed time is under 3.5 s
  - `cancel after the run finished cancels nothing`: open a separate session as the role whose `application_name` differs and that runs `pg_sleep(3)`, cancel a finished `runId`, and expect `false` and the other session's sleep to complete
  - `cancel matches pid, application_name and role`: change the registry pid to the other session's pid (through a test hook), and expect that session not to be cancelled
  - `a fourth run in the same project is refused`
  - `stop cancels active runs and refuses new ones`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-runner-cancel`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and see them pass,** together with `sql-runner`.
- [ ] **Step 5: Commit.** `feat(m4): time limit, safe cancel and a cap on runs per project`

### Task 6: Guard decisions, estimates and Explain

**Files:**
- Create: `server/src/sql/guard.ts`, `server/src/sql/explain.ts`
- Test: `server/test/sql-guard.test.ts`, `server/test/sql-guard.int.test.ts`

**Interfaces:**
- Produces:
```ts
// guard.ts
export interface PendingHit extends Omit<GuardHit, 'estimate'> { relation: GuardFinding['relation'] }
export function guardHits(analysis: Analysis, text: string, serverMajor: number, readOnly: boolean): PendingHit[];
//   readOnly → []; ok:false and serverMajor > PARSER_MAJOR → [{ kind: 'unreadable', statementIndex: null, text: <whole text, trimmed, ≤2,048 chars> }];
//   otherwise one per finding, text = the statement trimmed and cut to 2,048 chars
export async function estimateHits(config: Config, login: ProjectLogin, analysis: Analysis, hits: PendingHit[]): Promise<GuardHit[]>;
//   one read-only session (basalt-sql-guard, 5 s); each estimate's failure → null, never a throw
// explain.ts
export const EXPLAINABLE = ['SelectStmt', 'InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt'] as const;
export async function explain(config: Config, login: ProjectLogin, analysis: Analysis, timeoutMs: number): Promise<SqlExplainResult>;
//   400 not_explainable unless exactly one explainable statement; runs `EXPLAIN (FORMAT TEXT) <text>` through a Cursor in a read-only session; plan = one line per row
```
- **Estimates:**
  - **`delete_all` / `update_all`:** `EXPLAIN (FORMAT JSON) <statement text>` through a Cursor. The estimate is the `Plan Rows` of the first child of the first `ModifyTable` node, found depth-first.
  - **`truncate`, `drop` of a table, and `drop_column`:**
    - The relation is resolved with `pg_catalog.to_regclass($1)` on the quoted qualified name, using `client.escapeIdentifier`.
    - The estimate is `reltuples` rounded when it is ≥ 0. Otherwise the server counts with `select pg_catalog.count(*) from (select 1 from <regclass text> limit 100001) s`, and a count of 100,001 is reported as 100,001; the web shows it as "100,000+".
  - **Other drops and `unreadable`:** `null`.
- **Explain errors:** come back as `{ plan: null, error }`, with the position shifted back by the length of the `EXPLAIN (FORMAT TEXT) ` prefix and forward by the statement's offset.

- [ ] **Step 1: Write the failing tests.**
  - `sql-guard.test.ts` (pure):
    - `read-only never asks`
    - `an unreadable query asks only on a server newer than the parser`: 19 yes, 18 no
    - `hit text is trimmed and cut at 2,048 characters`
  - `sql-guard.int.test.ts`:
    - `delete without where is estimated from EXPLAIN`: 500 rows plus `ANALYZE` gives about 500
    - `truncate uses reltuples, or counts when the table was never analysed`
    - `a table created earlier in the same run has no estimate (null)`
    - `drop schema has no estimate`
    - `explain shows a plan for a select`
    - `explain of a DELETE in a read-only session shows a plan and deletes nothing`
    - `explain refuses two statements`
    - `an explain error points into the editor text`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-guard`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(m4): guard estimates and Explain without running anything`

### Task 7: Schema panel data and export

**Files:**
- Create: `server/src/sql/schema.ts`, `server/src/sql/csv.ts`, `server/src/sql/export.ts`, `shared/fixtures/csv-cases.json`
- Test: `server/test/sql-csv.test.ts`, `server/test/sql-schema-export.int.test.ts`

**Interfaces:**
- Produces:
```ts
// schema.ts
export const SCHEMA_LIMIT = 1000;
export async function readSchema(config: Config, login: ProjectLogin): Promise<SqlSchema>;
//   read-only session 'basalt-sql-schema', 5 s; relkind r,p,v,m,f outside pg_catalog, information_schema, pg_toast*, pg_temp*;
//   order: public first, then schema, then name; columns by attnum (no dropped ones) with format_type → typeLabel, attnotnull, primary key from pg_index.indisprimary;
//   rowEstimate = round(reltuples) for r,p,m,f when ≥ 0, else null; truncated when more than 1,000 relations
// csv.ts
export function csvField(v: string | null): string;
export function csvRow(values: Array<string | null>): string;          // joined by ',' plus '\r\n'
export function jsonKeys(names: string[]): string[];                    // repeats get _2, _3, …
// export.ts
export const EXPORT_ROWS = 100_000, EXPORT_BATCH = 1000;
export async function exportQuery(config: Config, login: ProjectLogin, statement: AnalyzedStatement, o: { format: 'csv' | 'json'; timeoutMs: number }): Promise<{ stream: Readable; columns: SqlColumn[] }>;
//   resolves after the first batch has been read (a failing query rejects with the pg error); the stream is Readable.from(async generator) over a read-only session ('basalt-sql-export') and ends it when done or destroyed
```
- **Fixture `csv-cases.json`:** `[{ values, line }]` covering `null`, `''`, a comma, a quote, `\n`, `\r\n`, a leading space, a trailing space, `é`, and a plain word.

- [ ] **Step 1: Write the failing tests.**
  - `sql-csv.test.ts`:
    - `every fixture case encodes as given`
    - `json keys number repeats`
  - `sql-schema-export.int.test.ts`:
    - `the schema lists tables with row estimates, columns, types and the primary key`: tables `orders` (pk `id bigint`) and `billing.invoices`, plus a view; `public` comes first
    - `catalog queries are schema-qualified`: the role sets `search_path = public, pg_catalog` and creates `public.format_type(oid, int4)` returning `'fake'`, and the labels are still real
    - `the schema stops at 1,000 relations and says so`
    - `export streams up to 100,000 rows as CSV`: 150,000 rows give 100,001 lines including the header
    - `export as JSON is an array of objects with text values`
    - `export rejects before the first byte when the query fails`
    - `export runs in a read-only session`: export `select f()` where `f` inserts; it fails, and no row is inserted
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-csv sql-schema-export`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(m4): schema panel data and streamed export`

### Task 8: The SQL service, routes and wiring

**Files:**
- Create: `server/src/sql/service.ts`, `server/src/http/sql-routes.ts`
- Modify:
  - `server/src/errors.ts`: `AppError` takes an optional `extra: Record<string, unknown>`.
  - `server/src/http/app.ts`: the error handler spreads `extra` into the body; `AppDeps.sql: SqlService`; `registerSqlRoutes`.
  - `server/src/start.ts`: build `SqlRunner` and `SqlService`; `close()` calls `runner.stop()` before `server.close()`.
  - `server/test/helpers/app.ts`: wire `sql`.
- Test: `server/test/sql-routes.int.test.ts`

**Interfaces:**
- Produces:
```ts
export class SqlService {
  constructor(o: {
    config: Config; meta: pg.Pool; projects: Pick<ProjectService, 'getReady'>; projectRepo: Pick<ProjectRepo, 'getPassword'>;
    runner: SqlRunner; backups: Pick<BackupRepo, 'latestSucceeded'>; restores: Pick<RestoreJobRepo, 'listRunning'>;
    saved: SavedQueryRepo; history: QueryHistoryRepo;
  });
  run(name: string, req: SqlRunRequest, ctx: { ip: string }): Promise<SqlRunResult>;
  cancel(name: string, runId: string): Promise<boolean>;
  explain(name: string, sql: string): Promise<SqlExplainResult>;
  schema(name: string): Promise<SqlSchema>;
  exportQuery(name: string, sql: string, format: 'csv' | 'json'): Promise<{ stream: Readable; filename: string; contentType: string }>;
  listSaved(name: string): Promise<SavedQuery[]>;
  createSaved(name: string, body: { name: string; sql: string }): Promise<SavedQuery>;
  updateSaved(name: string, id: number, patch: { name?: string; sql?: string }): Promise<SavedQuery>;
  deleteSaved(name: string, id: number): Promise<void>;
  history(name: string, o: { before?: number; limit: number }): Promise<SqlHistoryPage>;
}
```
- **`run` order:**
  1. Find the ready project (404).
  2. `analyzeSql`. When it parsed but has no statements, answer `400 empty`.
  3. Read-only with any `transactionKind` → `400 transaction_control`.
  4. Read & write while `restores.listRunning()` has a `replace` job targeting this project → `409 busy`.
  5. `getPassword`; `null` → `409 no_password` "<name> has no stored password."
  6. `guardHits`. When there are any:
     - no `confirmName` → `estimateHits` plus the latest succeeded backup, then throw `AppError(409, 'needs_confirmation', 'This query could remove data. Type the project name to run it.', { guard })`;
     - a wrong `confirmName` → `400 confirm_mismatch`;
     - otherwise audit `sql.guard_override`.
  7. Read & write → audit `sql.run`.
  8. `runner.run` with `timeoutMs = editorTimeoutSeconds × 1000`.
  9. Add a history row. Its `rowCount` is the last statement's `rowCount`, or else the length of the row set's rows, or else `null`; its `error` is `error?.message`.
- **`exportQuery`:**
  - It requires one statement that is `plainRead` (`400 not_exportable`).
  - The filename is `<project>-<local yyyymmdd-hhmm>.<csv|json>`.
  - The content type is `text/csv; charset=utf-8` or `application/json; charset=utf-8`.
  - A rejection from `exportQuery` becomes `422 query_failed` with `sqlError`.
- **Routes** (all `requireAdmin`; bodies through zod):
  - `POST /api/projects/:name/sql/run`: `bodyLimit` 4 MiB; `sql` max 1,000,000. If `reply.raw` closes before the response was sent, it calls `cancel(name, runId)`.
  - `POST …/sql/cancel` `{ runId }` → 204, or `404 not_running`.
  - `POST …/sql/explain` `{ sql }`.
  - `GET …/sql/schema`.
  - `POST …/sql/export` `{ sql, format }`, with `content-disposition: attachment; filename="<filename>"`.
  - `GET …/sql/saved`, `POST …/sql/saved`, `PATCH …/sql/saved/:id`, `DELETE …/sql/saved/:id`.
  - `GET …/sql/history?before&limit`: limit 1–100, default 50.

- [ ] **Step 1: Write the failing tests** (`makeTestApp` with an admin session):
  - `run returns rows and writes history`
  - `a Read & write run is audited before it runs, with the SQL cut to 2,048 bytes`
  - `a read-only run is not audited`
  - `a guarded query answers 409 with the guard report and runs nothing`: the body has `guard.hits[0].kind = 'delete_all'`, an estimate, and `latestBackupAt` null; no history row is written
  - `the typed name runs it and audits the override`
  - `a wrong name is refused with 400 confirm_mismatch`
  - `read-only skips the guard`
  - `BEGIN in a read-only run is refused with 400 transaction_control`
  - `a Read & write run during a replace restore is refused with 409 busy`: insert a running replace job row
  - `cancel stops a running query`: start `select pg_sleep(30)` without awaiting it, cancel, and expect the result to be `cancelled`
  - `closing the request cancels the run`: abort the injected request mid-run with Fastify `inject` and an `AbortController`, or use a real HTTP request with `app.listen(0)`; the role's session ends within 2 s
  - `explain, schema and export answer through the routes`: check the export headers
  - `saved queries round-trip; history pages with before`
  - `requests without a session get 401, and writes without CSRF get 403`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- sql-routes`.
- [ ] **Step 3: Implement and wire.**
- [ ] **Step 4: Run them and see them pass.** Then run the full server suite one file at a time, as on this machine (see M3: parallel runs overload Docker): `npm test -w server -- --no-file-parallelism`, plus `npm run typecheck`.
- [ ] **Step 5: Commit.** `feat(m4): SQL editor API with the guard, audit and history`

### Task 9: M3 follow-ups

**Files:**
- Modify:
  - `server/src/backups/restore.ts`: map `password authentication failed` in pg_restore stderr to `passwordRefusedMessage`.
  - `server/src/projects/service.ts`: `update` refuses a `connectionLimit` change with `409 busy` while `queue.busy(name)`.
  - `server/src/http/backup-routes.ts` and `shared/src/index.ts`: `BackupView.dbSizeBytes: number | null`.
  - `web/src/components/backups/RestoreDialog.tsx`: the disk line.
  - `web/src/lib/backups.ts` (+ test): `restoreDiskNeed(backup)`.
- Test: `server/test/restore.int.test.ts`, `server/test/project-changes.int.test.ts`, `server/test/project-routes.int.test.ts`, `web/src/lib/backups.test.ts`

**Interfaces:**
- Produces: `restoreDiskNeed(b: Pick<BackupView, 'dbSizeBytes' | 'sizeBytes'>): number | null`. It returns `(dbSizeBytes ?? sizeBytes) × 1.2 + 256 MiB`, or `null` when both sizes are `null`.
- **The dialog line becomes:** "Needs about <formatBytes(need)> free disk, on top of the 15% Basalt always keeps free." When the need is unknown, it is "Basalt checks free disk before it starts."

- [ ] **Step 1: Write the failing tests:**
  - `a replace after the role's password was changed outside Basalt names Reset password`: `ALTER ROLE … PASSWORD 'other'`, then replace; the job fails with the message
  - `changing the connection limit during a restore is refused`: hold the project's queue key with a pending job
  - `delete with skipBackup: true → 204, 'yes' → 400, wrong confirmName → 400`
  - `restoreDiskNeed uses the database size, falls back to the dump size, and is null when both are unknown`
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w server -- restore project-changes project-routes` and `npm test -w web -- backups`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `fix(m3): clearer restore messages and disk need, limit changes wait for restores`

### Task 10: Web foundation

**Files:**
- Create: `web/src/lib/sql-tabs.ts`, `web/src/lib/sql-text.ts`, with tests
- Modify:
  - `web/package.json`: the editor packages at the Tech Stack's exact versions.
  - `web/src/api/client.ts`: `ApiError` gains `body: unknown`; add `apiDownload(path, body): Promise<{ blob: Blob; filename: string }>`, which sends CSRF and parses `content-disposition`.
  - `web/src/api/queries.ts`: SQL queries and mutations.
  - `web/src/lib/nav.ts` (+ test): `PROJECT_PAGES.sql = 'SQL Editor'`.
  - `web/src/router.tsx`: route `sql` under the project with `staticData: { fullBleed: true }`, the component via `lazyRouteComponent(() => import('./pages/project/SqlEditorPage'), 'SqlEditorPage')`, and the `StaticDataRouteOption` augmentation.
  - `web/src/components/shell/AppLayout.tsx`: when any match has `staticData.fullBleed`, the column is `h-screen`, and `main` drops the max width and padding and becomes `flex min-h-0 flex-1 flex-col`.
  - `web/src/components/shell/AppSidebar.tsx`: SQL Editor becomes a real link with the active state.
  - `web/src/pages/project/OverviewPage.tsx`: "Open SQL Editor" becomes a link to it.
  - `web/src/pages/project/SqlEditorPage.tsx`: a placeholder page, filled in by Task 11.

**Interfaces:**
- Produces:
```ts
// sql-tabs.ts (storage injected for tests)
export interface SqlTab { id: string; title: string; sql: string; readOnly: boolean; savedQueryId: number | null; savedSql: string | null }
export interface TabsState { tabs: SqlTab[]; activeId: string }
export const MAX_TABS = 20;
export function loadTabs(project: string, storage: Storage): TabsState;   // key 'basalt.sqlTabs.v1.<project>'; bad or missing JSON → one tab "Untitled 1", '' , Read & write
export function saveTabs(project: string, state: TabsState, storage: Storage): void;
export function newTab(s: TabsState, init?: Partial<SqlTab>): TabsState;  // title "Untitled <n>" with the lowest free n; at 20 tabs, replaces nothing and returns s unchanged
export function closeTab(s: TabsState, id: string): TabsState;            // never leaves zero tabs; activates the neighbour
export function updateTab(s: TabsState, id: string, patch: Partial<SqlTab>): TabsState;
export function openSaved(s: TabsState, q: SavedQuery): TabsState;       // focuses an open tab with that savedQueryId, else a new tab
export function isModified(t: SqlTab): boolean;                           // savedSql !== null ? sql !== savedSql : sql.trim() !== ''
// sql-text.ts
export function runText(doc: string, sel: { from: number; to: number }): { text: string; base: number }; // the selection when not empty, else the whole doc
export function lineCol(text: string, offset: number): { line: number; col: number };                 // 1-based
export function toCsv(columns: SqlColumn[], rows: Array<Array<string | null>>): string;                 // same rules as the server (fixture)
export function toJson(columns: SqlColumn[], rows: Array<Array<string | null>>): string;                // pretty, 2 spaces
export function compactCount(n: number): string;                                                     // 912, 48k, 3.4M; 100001 → '100,000+'
export function guardTitle(h: GuardHit): string; export function guardReason(h: GuardHit): string;    // Global Constraints copy
export function guardActionLabel(hits: GuardHit[]): string;
//   one delete_all → 'Delete <compact> rows' ('Delete all rows' when unknown); update_all → 'Update <compact> rows' / 'Update all rows';
//   truncate → 'Empty <table>'; drop → 'Drop <objectType>'; drop_column → 'Drop column'; unreadable or several → 'Run anyway'
export function durationLabel(ms: number): string;     // 38 ms, 0.4 s, 1:05
export function firstLine(sql: string, max?: number): string;  // collapses whitespace, cut at 120 with '…'
```
- `queries.ts` exposes the following. Errors arrive as `ApiError`; `body.guard` is read by the page.
  - `useSqlSchema(name)`, `useSavedQueries(name)`, `useSqlHistory(name)` (an infinite query using `before`);
  - `runSql(name, req)`, `cancelSql(name, runId)`, `explainSql(name, sql)`, `exportSql(name, sql, format)`;
  - mutations for saved queries.

- [ ] **Step 1: Write the failing tests.**
  - `sql-tabs.test.ts`:
    - `missing or broken storage gives one empty Read & write tab`
    - `new tabs number the lowest free Untitled`
    - `closing the last tab leaves a fresh one`
    - `the 21st tab is refused`
    - `openSaved focuses an open tab`
    - `tabs round-trip through storage per project`
  - `sql-text.test.ts`:
    - `runText uses the selection, else everything`
    - `lineCol counts lines and columns`
    - `toCsv matches every shared fixture case`: import `shared/fixtures/csv-cases.json`
    - `compactCount`
    - `guard copy and action labels for each kind`
    - `durationLabel`
    - `firstLine`
  - `nav.test.ts`: `/projects/shop-api/sql` → `Projects / shop-api / SQL Editor`.
- [ ] **Step 2: Run them and watch them fail.** Run `npm test -w web -- sql-tabs sql-text nav`.
- [ ] **Step 3: Implement.** Install the packages.
- [ ] **Step 4: Run them and see them pass.** Run `npm test -w web`, `npm run typecheck` and `npm run build -w web`. Check that the editor packages land in a separate chunk (the build output lists a `SqlEditorPage-*.js` chunk).
- [ ] **Step 5: Commit.** `feat(m4): SQL editor route, tabs, text helpers and API hooks`

### Task 11: The editor page

**Files:**
- Create: `web/src/components/sql/CodeEditor.tsx`, `editor-theme.ts`, `SchemaPanel.tsx`, `EditorTabs.tsx`, `EditorToolbar.tsx`, `ResultsPanel.tsx`, `ResultsGrid.tsx`
- Modify: `web/src/pages/project/SqlEditorPage.tsx`

**Interfaces:**
- Produces:
```ts
// CodeEditor.tsx
export interface CodeEditorHandle { selection(): { from: number; to: number }; doc(): string; focus(): void; markError(at: number | null): void; replaceAll(text: string): void }
export function CodeEditor(p: { value: string; onChange(v: string): void; onRun(): void; schema: SqlSchema | undefined; ref?: Ref<CodeEditorHandle> }): JSX.Element;
```
- **CodeEditor:**
  - It uses `basicSetup` from `codemirror`, `sql({ dialect: PostgreSQL, schema, defaultSchema: 'public', upperCaseKeywords: false })` and a `Mod-Enter` keymap entry ahead of the defaults that calls `onRun`.
  - **The schema** is built as a namespace: `public` tables by bare name, and other schemas nested (`{ billing: { invoices: [...] } }`), with column names as completions.
  - **The theme** (`editor-theme.ts`):
    - Colours come from the CSS variables (`--color-code`, `--color-code-text`, `--color-border`, `--color-accent`) and the font from `--font-mono` at 12.8 px with a 21 px line height. The gutter is `#3f4654`, which comes from the approved mockup and gets a new `--color-gutter` token.
    - Syntax colours come from a `HighlightStyle` mapped to the mockup's colours (keyword `#a78bfa`, function `#60a5fa`, string `#fbbf24`, number `#f472b6`, comment `#5d6676` italic). Add them as tokens `--color-syntax-keyword` and so on in `app.css`, and reference the variables.
  - **Error mark:** `markError(at)` adds a wavy danger underline from `at` to the end of the word there, in a `StateField`. It is cleared on the next change.
  - The editor view is created once and is never re-created on re-render. Outside changes go through `replaceAll`.
- **The page (mockup 05 §1–§3):**
  - **Layout:** a grid of a 228 px schema panel and the editor column, filling the height. The editor column holds the tabs, the toolbar, the editor and the results.
  - **The editor:** it gets about 45% of the column's height by default; the results area scrolls on its own.
  - **Tabs:** they show the title; a lock icon when read-only; a dot when modified; a close button on hover and on the active tab; `+` for a new tab. Double-clicking a title renames an unsaved tab.
  - **Toolbar:**
    - `Segmented` Read-only / Read & write, with a lock icon on Read-only, for the active tab;
    - the hint "Queries stop after <n> s" (the project's timeout);
    - Format (`sql-formatter`, `language: 'postgresql'`, `keywordCase: 'preserve'`), Explain and Save (Task 12);
    - Run with the `Ctrl ↵` key hint, which becomes **Cancel** while running.
  - **Run:**
    1. Take `runText`.
    2. Make a fresh `runId` (`crypto.randomUUID()`).
    3. Call `runSql`.
    4. Keep the result per tab, in memory only.
    5. A `needs_confirmation` error opens the guard dialog (Task 12).
    6. An error with a position calls `markError(base + position)`.
  - **Results panel:**
    - The "Results | History" switch, with History built in Task 12.
    - **Meta line:** "<n> rows · <duration>". "Showing the first 1,000 rows" appears when truncated, and "Long values are cut at 10,000 characters" when cells were cut.
    - Statement chips when there is more than one statement: `CREATE TABLE ✓`, `INSERT 120`, `SELECT 7`.
    - Notices.
    - "Changes in this run were rolled back" when `rolledBack`.
    - **The error box:** title "Line <l>: <message>", then the detail, the hint, and "Statement <i> of <n> · nothing in this run was kept" when rolled back. Read-only errors use mockup §3's copy.
    - **Explain:** a monospace plan block.
    - A banner on a read-only tab: "This tab can't change data."
    - Copy as JSON and Export CSV come in Task 12.
  - **Grid:** a sticky header with column name plus type label, a `#` column, numbers right-aligned (types `int*`, `numeric`, `float*`, `real`, `bigint`, `smallint`, `money`), single-line cells with ellipsis and the full value in `title`, `NULL` in faint italics, and the whole grid scrolling both ways.
  - **Schema panel:**
    - a filter box (case-insensitive, on `schema.name`) and a "Tables <count>" header;
    - each table with its kind icon, display name (`schema.` prefix unless `public`) and `compactCount` estimate, expanding to its columns, the key in `--color-warn`, and the type label on the right;
    - clicking a table name inserts it at the cursor;
    - a "Refresh" button reloads the schema;
    - "Showing 1,000 tables" when truncated;
    - saved queries below (Task 12).
  - **Keyboard:** Ctrl/Cmd + Enter runs from the editor. While a run is pending, Run is disabled and Cancel calls `cancelSql`.
  - **States:** a loading skeleton for the schema; an `EmptyState` when the project's server is unreachable ("Postgres <n> isn't reachable right now").

- [ ] **Step 1: Write the checks first.** These are browser checks, run in Task 13's e2e. Add an `e2e/m4.spec.ts` skeleton with the page tests below marked `test.fixme`, so they exist from this task on:
  - `the sidebar link opens the editor and the breadcrumb reads Projects / <name> / SQL Editor`
  - `run shows rows and types`
  - `a failing statement is underlined and explained`
  - `cancel stops pg_sleep`
- [ ] **Step 2: Implement** the components and the page.
- [ ] **Step 3: Check against the mockup.** Run `npm run dev:server` and `npm run dev:web` against the dev databases. Open the page at 1440 × 900 and compare with `05-sql-editor.html` §1–§3, using the same headless Chrome screenshot as M1–M3. Fix layout differences.
- [ ] **Step 4: Verify.** Run `npm test -w web`, `npm run typecheck` and `npm run build -w web`.
- [ ] **Step 5: Commit.** `feat(m4): SQL editor page with schema panel, tabs and results`

### Task 12: Guard dialog, saving, history and export

**Files:**
- Create: `web/src/components/sql/GuardDialog.tsx`, `SaveQueryDialog.tsx`, `HistoryList.tsx`
- Modify: `web/src/pages/project/SqlEditorPage.tsx`, `SchemaPanel.tsx`, `ResultsPanel.tsx`

**Behaviour:**
- **The guard dialog** follows mockup 05 §4 and the Global Constraints copy.
  - One hit shows its statement in a code box and the two panels: the estimate as `toLocaleString()` ("—" when null, "100,000+" at 100,001) and the latest backup date.
  - Several hits are a list, each row with the kind's title and its estimate.
  - The confirm field is labelled with the project name. The action button (danger) stays disabled until the field equals the name exactly.
  - Confirming re-sends the same `runId` text with `confirmName`. Cancel closes the dialog and nothing runs.
- **Save:**
  - On a tab without a `savedQueryId`, Save opens the dialog (mockup 05 §5). The name defaults to the tab title unless that is "Untitled <n>".
  - On a tab with one, Save updates it directly with a toast "Saved".
  - The tab's `title`, `savedQueryId` and `savedSql` follow.
  - The `409 name_taken` message shows in the field.
- **Saved queries in the schema panel:**
  - Clicking one calls `openSaved`.
  - A small menu on hover offers Rename (inline) and Delete (with a confirm). Deleting clears `savedQueryId` from open tabs.
- **History tab:**
  - Rows show the time, `firstLine`, a read-only badge, rows and duration (or "Cancelled", or "Stopped (time limit)"), and ✓ / ✕.
  - Clicking a row opens its SQL in a new tab, read-only when the run was. "Load more" pages with `before`.
  - The list refreshes after each run.
- **Copy and export:**
  - **The result fits:** when `truncated` is false, Copy as JSON writes `toJson` to the clipboard (toast "Copied <n> rows") and Export CSV downloads `toCsv`, both from the rows shown.
  - **More rows and `exportable`:** both buttons go through `exportSql` (Copy: JSON then clipboard; Export: download) and the meta line says "up to 100,000 rows".
  - **More rows, not exportable:** both use the rows shown, with the note "Exports the first 1,000 rows. Run the SELECT on its own to export more."
- **Explain** runs `explainSql` on `runText` and shows the plan, or the error with `markError`.

- [ ] **Step 1: Turn on the Task 11 e2e cases, and add these (still `fixme` until Task 13 runs them on the stack):**
  - `DELETE without WHERE asks first; Cancel keeps the rows; typing the name deletes them`
  - `a read-only tab refuses an UPDATE`
  - `save a query, reload, it is still there`
  - `history lists the runs and reopens one`
  - `export CSV downloads the rows`
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Check against the mockup.** Compare the guard dialog, the save dialog and History against 05 §3–§5, with screenshots as in Task 11.
- [ ] **Step 4: Verify.** Run `npm test -w web`, `npm run typecheck` and `npm run build -w web`.
- [ ] **Step 5: Commit.** `feat(m4): guard dialog, saved queries, history and export`

### Task 13: Docs, browser tests and final verification

**Files:**
- Modify: `docs/install.md` (a new section "Using the SQL editor", and "Upgrading from M3"), `e2e/m4.spec.ts` (every case live), `e2e/helpers.ts` if a helper is shared
- Test: `e2e/m4.spec.ts`

**Docs content:**
- **Who queries run as:** the project's own user, never the admin.
- **Limits:** the time limit and where to change it; the 10 s lock wait and why; the 1,000-row grid and the 100,000-row export.
- **Safety:** read-only tabs, and what the guard asks about and what it doesn't (`DO` blocks, functions); that overrides and Read & write runs are in the Activity log.
- **Saved queries and history:** where they're kept, and that history keeps 500 runs.
- **Postgres 19 projects:** they may ask before running newer syntax.
- **Upgrading from M3:** `git pull`, then `docker compose up -d --build basalt-app`. There are no Postgres restarts and no `.env` changes.

- [ ] **Step 1: Make every `e2e/m4.spec.ts` case live** (no `fixme`).
  - Use the M2/M3 patterns: create a project through the UI, and prove data state with `psqlOnNet` as the project role.
  - Cases:
    - the Task 11 and Task 12 lists
    - `multi-statement: a failing third statement keeps nothing` (`psqlOnNet` sees no table)
    - `the Activity log shows sql.run and sql.guard_override`
- [ ] **Step 2: Rebuild the local stack and run all browser tests.** Run `docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build basalt-app`, then `npm run e2e` with `E2E_COMPOSE=1` as in M3. Expected: every M1–M4 spec passes.
- [ ] **Step 3: Run the full suites.**
  - Server, one file at a time: `npm test -w server -- --no-file-parallelism`.
  - Web: `npm test -w web`, `npm run typecheck`, `npm run build`.
  - Expected: all pass.
- [ ] **Step 4: Commit.** `docs(m4): using the SQL editor; e2e for the editor, guard, history and export`

---

## Self-review notes

- **Spec coverage (§8.5):**

  | Spec item | Task |
  |---|---|
  | Layout and left panel | 11 |
  | Tabs in browser storage | 10 |
  | Toolbar: Format, Explain, Save, Run/Cancel, Ctrl + Enter | 11, 12 |
  | Autocomplete from the schema | 11 |
  | Runs as the project role | 3, 4 |
  | Dedicated connection per run, with `statement_timeout` | 4, 5 |
  | Multiple statements | 4 |
  | 1,000-row grid, 100,000-row export | 4, 7, 12 |
  | Read-only per tab | 4, 11 |
  | Guard: parser, triggers, dialog facts, typed name, audit, normal queries, parse failures | 2, 6, 8, 12 |
  | Saved queries and history | 1, 8, 12 |
  | §7 audit of Read & write runs and overrides | 8 |
  | §10 hardening (zod, CSRF) | 8 |

  §8.5's adopted-project password prompt is M5 (see "Not in this plan").
- **Type consistency:**
  - `GuardHit.statementIndex` is nullable, for `unreadable` only.
  - `SqlRunResult.rolledBack` is false for read-only runs.
  - `PendingHit` carries `relation` to `estimateHits`, and the route strips it from the response (`GuardHit` has no `relation`).
