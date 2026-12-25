# Basalt M6 (Tables, Monitoring, Ctrl K): decisions made during the build, and items left for later

Written for the owner, to check before and after merging M6. Each decision says what it costs if it turns out wrong. The eight made with the plan are in [the plan itself](2026-12-24-basalt-m6-polish.md).

## Where this differs from the design

1. **There are no pooled URLs: PgBouncer isn't built.** It needs a login that can look up every project's password hash, and new access rules on servers that hold live data. None of that can be tried on a computer without Docker. *Cost:* an app that opens very many short connections needs its own pool. Most frameworks have one.
2. **Filters aren't kept in the page's address.** The table, page and sort are. A filter's value is your data, and addresses end up in browser history. *Cost:* a reload clears the filters.

## Decisions

### Tables
1. A page is read as the project's own user, in a session that can't write. *Cost:* a table that user may not read can't be opened, and the page says so.
2. A page gets 15 seconds, and each value is cut at 2,000 characters by Postgres itself. *Cost:* a sort on a large column without an index can be refused. **Open in SQL Editor** has longer.
3. Pages end at row 100,000. *Cost:* use a filter for rows further on.
4. **Open in SQL Editor** makes a new Read-only tab with the same rows' `SELECT`, and doesn't run it. *Cost:* one click.

### Monitoring
5. Samples are taken every minute and kept for 30 days: the highest and the average number of connections for each 5 minutes, and one size a day. *Cost:* a burst shorter than a minute can be missed.
6. While a server can't be reached, nothing is recorded, and the chart shows a gap instead of a zero. *Cost:* none.
7. The page works without the project's password, because it asks as the server's own admin. *Cost:* none.
8. **Slowest queries can include reads made by Basalt itself,** from Tables and the SQL editor, because they run as the project's own user and Postgres can't tell them apart. *Cost:* now and then a query in the list isn't your app's.
9. **Cancel** stops only the query that was on the page. If that one has ended and the app has started another, nothing happens and the page says it had finished. Each cancel is in the activity log. *Cost:* none.
10. A transaction that was left open is listed, but has no Cancel, because there's no query to stop. *Cost:* it has to be closed in the app.

### Name
11. The product is called **Basaltdb** on screen and in the install guide. Commands, containers, folders and settings are still called `basalt`, because renaming them would break an install that already exists. *Cost:* two spellings.

## Left for later

- **PgBouncer and pooled URLs**, on the computer with Docker.
- **A Cancel for a transaction left open**, which would have to close the app's connection.

## Tests

M5 and M6 were built on a computer without Docker, so the database tests ran against real Postgres 13, 16, 17, 18 and 19 servers on Windows, and the browser tests against a real Basalt with those servers and a stand-in for cloud storage. The numbers are from after the final review's fixes, except the browser tests of M1 to M4, which ran just before them.

| | Passed | Failed | Not run without Docker |
|---|---|---|---|
| Server unit tests | 265 | 0 | |
| Web unit tests | 234 | 0 | |
| Database tests | 469 | 0 | `init-script`, `pg-access`, `hba-manager`, the access-rule parts of `project-changes` and `restore`, one check in `pg-tools` |
| Browser tests, M1 to M6 | 49 | 0 | internet access (3, in M2), the app image (1, in M3) |

**Two tests are limits that computer sits right at,** and they fail there now and then, before M5 as well: a result of ten million rows has to arrive within 5 s, and 300 cut values may keep 40 MB. Both passed in the last run.

**Run these where Docker is, before relying on M5 and M6:** `npm test` and `npm run e2e`. They cover the right-hand column. The app image also has to be built there once: it now installs the Postgres 16 client tools next to the 19 ones, which nothing here could try.
