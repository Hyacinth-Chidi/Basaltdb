# Basalt M6 (Tables, Monitoring, Ctrl K) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner can look through a project's tables without writing SQL, see how its database has been doing for the last 30 days, stop a query that is running now, and jump anywhere with Ctrl K.

**Architecture:** The tables browser reads through the SQL editor's read-only session, as the project's own user. A sampler asks each server once a minute for every project's connections and size, and keeps small aggregates in Basalt's own database. The palette works in the browser from data the pages already load.

**Tech Stack:** as M1–M5; no new dependency. The two charts are plain SVG.

**Spec:** `docs/superpowers/specs/2026-12-19-basalt-postgres-dashboard-design.md` §8.2, §8.6, §8.8, §11

## Global Constraints

- The tables browser is read-only: 50 rows per page, column sort, filters (column, operator, value), column types, row estimate, **Open in SQL Editor**.
- It runs as the project's own user, never as the admin.
- Samples every 60 s, kept for 30 days. Top 10 queries by mean time.
- No CDN; dark theme only; everything reachable by keyboard.

## Decisions (each with what it costs if wrong)

1. **PgBouncer is left out of this milestone.** It adds a login that can look up every project's password hash and new `pg_hba` rules on servers that hold live data, and none of that can be run on a computer without Docker. *Cost:* no pooled URLs until it is built and tested where Docker is. Most apps pool their own connections.
2. **A filter's value is always a parameter**, never part of the SQL text; Postgres reads it as the column's type. The text for the SQL editor is made separately, with quoted literals.
3. **Rows are ordered by the chosen column, then the primary key**, so a page doesn't repeat or skip rows. A table without a primary key has no fixed order, and the page says so.
4. **Pages stop at row 100,000**, because Postgres reads and throws away every row before the page. *Cost:* for rows further on, use a filter or the editor.
5. **Connections are kept as the highest and the average of each 5 minutes**; the chart draws the highest, which is what runs into the limit.
6. **Slowest queries leave out Basalt's own**, unless Basalt's login is the one the app uses too.
7. **Cancel names the query it means** (process, start of the query), so a click that comes late can't stop the next one.
8. **Monitoring data isn't restored specially.** It is in Basalt's own database, so the nightly backup has it.

## Review Focus

- A table or column with uppercase, quotes, a `%` or a `?` in its name: every page, sort and filter works.
- A filter value that isn't valid for the column ("abc" for a number): a plain message, not "Something went wrong".
- A column of long values, JSON or binary: the page stays small and quick.
- A server that is down for an hour: the charts show a gap, not a zero, and the sampler doesn't pile up.
- A project whose password isn't known (adopted): Tables asks for it, Monitoring works without it.

---

### Task 1: Tables browser, server

**Files:** Create `server/src/sql/browse.ts`; modify `sql/service.ts`, `http/sql-routes.ts`, `shared/src/index.ts`. Test: `server/test/browse.test.ts`, `server/test/browse.int.test.ts`.

**Produces:** `POST /api/projects/:name/tables/rows` with `TableRowsRequest {schema, table, page, sort: {column, desc} | null, filters: TableFilter[]}` → `TableRowsResult {columns, rows, cellsCut, hasMore, atLimit, keyColumns}`; `buildBrowse(req, columns)` → `{text, values}`. The text for the SQL editor is made in the browser (`editorSql` in `web/src/lib/browse.ts`).

- [ ] Unit: quoting of names; `contains` escapes `%`, `_` and `\`; `is empty` takes no value; an unknown column or operator is refused
- [ ] Database: 50 rows and `hasMore`; page 2 follows page 1 with equal sort values; a bad value → 400 `filter_invalid`; a view works; a table the user may not read → 409 with Postgres's words; nothing can be written
- [ ] Commit

### Task 2: Tables browser, page

**Files:** Create `web/src/pages/project/TablesPage.tsx`, `web/src/components/tables/{TableList,FilterRow}.tsx`, `web/src/lib/browse.ts`; modify `router.tsx`, `AppSidebar.tsx`, `lib/nav.ts`, `ResultsGrid.tsx`.

- [ ] The table, page and sort are in the address, so Back works and a reload stays put; filters are not, because their values are data and addresses end up in logs and history
- [ ] Unit: the editor's text quotes names and literals
- [ ] **Open in SQL Editor** opens a new read-only tab with the same rows' `SELECT`
- [ ] Commit

### Task 3: Sampler and monitoring data

**Files:** Create `server/src/db/migrations/008_monitoring.sql`, `server/src/monitoring/{repo,sampler,service}.ts`, `server/src/http/monitoring-routes.ts`; modify `start.ts`, `http/app.ts`. Test: `server/test/monitoring.int.test.ts`.

**Produces:** `GET /api/projects/:name/monitoring` → `ProjectMonitoring`; `GET /api/projects/:name/queries` → `RunningQuery[]`; `POST /api/projects/:name/queries/cancel {pid, startedAt}` → 204 or 404 `not_running`.

- [ ] Two samples in one 5-minute slot → one row with the highest and the average; a day's size is the last one seen
- [ ] An unreachable server adds nothing and doesn't stop the others; rows older than 30 days go; a deleted project's go with it
- [ ] Cancel stops exactly that query, is in the activity log, and refuses a query of another project's database
- [ ] Commit

### Task 4: Monitoring page

**Files:** Create `web/src/pages/project/MonitoringPage.tsx`, `web/src/components/monitoring/{AreaChart,RunningQueries,SlowQueries}.tsx`, `web/src/lib/chart.ts`.

- [ ] Gaps where nothing was sampled; hover and arrow keys read a value; a table view of the same numbers
- [ ] Commit

### Task 5: Ctrl K, name, docs

**Files:** Create `web/src/components/shell/CommandPalette.tsx`, `web/src/lib/palette.ts`; modify `AppLayout.tsx`, `brand.ts` (web and server) and the texts that say the product's name.

- [ ] Ctrl K (⌘K on a Mac) opens it, also inside the SQL editor; projects, this project's tables, and pages; arrows, Enter, Esc
- [ ] The product is called **Basaltdb** on screen; commands, containers, settings and folders keep `basalt`
- [ ] Install guide; decisions; commit
