# Basalt M4 (SQL Editor): decisions made during the build, and items left for later

Written for the owner, to check before and after merging M4. Each decision says what it costs if it turns out wrong. The choices approved with the plan are in [the plan itself](2026-12-23-basalt-m4-sql-editor.md).

## What the final review found, and what changed

One fresh reviewer read the whole branch and said it wasn't ready to merge. These are fixed, each with a test that failed first:

1. **`COPY … TO STDOUT` or `FROM STDIN` in the editor stopped the whole dashboard.** It's now refused in words.
2. **Very wide rows, a huge value or a very long error could fill the dashboard's memory.** Cells are cut as they arrive, an export waits for whoever is downloading it, and nothing over 64 MB is accepted in one piece.
3. **A change that failed at the very end** (a deferred constraint) hung the run, or was reported as done. It's now an error.
4. **A project with an old Postgres text setting could get a `DELETE` past the safety check.** The setting is now fixed for every run, and a run that changes it stops before its next statement.
5. **A query could outlive Cancel and the time limit** by ignoring the cancel. After 5 seconds its connection is ended.
6. **A `SELECT` that calls a function on every row stopped after about 1,000 rows without saying so.** It now says so.
7. **Two browser windows on one project overwrote each other's tabs.** They now share them.
8. **Some messages were wrong about live data.** "Try again" appeared after a lost connection even though the change may have been kept, and "rolled back" appeared when a part had been kept.

Two more were found on the way:

- **Since M1, on the real server, Basalt's own error messages never reached the page.** The check that asks for the project name, "Delete without a backup" and the setup-token help depend on them, and unexpected errors showed raw internal text. `main` has this bug until M4 is merged.
- About 5,000 chained operators in one query gave "Something went wrong".

## Decisions

### Running queries
1. Results are read in small batches that shrink as rows get wider. *Cost if wrong:* a few more round trips.
2. A cancel is repeated every quarter second until the query ends, because one that arrives too early is lost. After 5 s the connection is ended. *Cost:* none known.
3. A run holds its place in the "3 at once" limit from before it connects. *Cost:* none.
4. **Leaving the editor page cancels its queries**, because no page is left to show or cancel them. *Cost:* you have to stay on the page for a long query.
5. A request that's closed before its query starts runs nothing. *Cost:* none.
6. Basalt uses its own small query reader instead of the `pg-cursor` library, because three of the findings above are inside that library. *Cost:* it relies on a few internals of the `pg` library, so upgrading `pg` to a new major version needs the "hard cases" tests.
7. A failed login is reported in the same words for running, Explain, export and the table list. *Cost:* wording.
8. If History can't be written, the result is still shown and the failure goes to the server's log. *Cost:* a run can be missing from History.

### The safety check
9. Each row estimate is made on its own, so one that fails doesn't hide the others. *Cost:* none.
10. **A query too deeply nested to check asks for the project name on every Postgres version.** *Cost:* one extra confirmation for a very unusual query.
11. Cancel pressed while the check is still working drops its question. *Cost:* none.

### Results and export
12. Export and Copy run the query again when a long value was cut on screen, not only when there are more rows. Otherwise the file would hold shortened values. *Cost:* one more read-only query.
13. An export's time limit counts Postgres's work, not the download. One download may take 10 minutes. *Cost:* a very slow download stops there.
14. Times under 100 ms are shown as "38 ms", longer ones as "0.4 s". The cut-off line reads "First 1,000 rows". *Cost:* wording.

### The page
15. Each project gets its own editor, and each tab its own undo history. *Cost:* none.
16. Clicking a table shows its columns, as in the mockup; a small button inserts its name. *Cost:* one more button.
17. If the tables can't be loaded, the message is in the table list, so the text you typed stays usable. *Cost:* layout.
18. A query from History that was cut at 20,000 characters opens in a read-only tab. *Cost:* one click to switch it.
19. Saving a query that was deleted in another window asks for a name again. *Cost:* none.
20. Rename and Delete are two small buttons, not a menu. *Cost:* layout.
21. Suggestions include the project's own column names, ahead of SQL words, and the colours follow Postgres 18's word list. *Cost:* colours and suggestions only.
22. Smaller technical choices: how text positions are counted after emoji, comments before a statement aren't part of it, only the Postgres formatter is loaded, one shared download helper, and two button styles. *Cost:* none known.

### What the reviewer left for you to weigh, and why it stands
23. **Exported CSV holds values exactly as stored.** If one of your app's users saved text that starts with `=`, Excel may treat it as a formula. *Cost:* be careful opening an export of user-typed text in Excel. Changing the values would make the export wrong for everything else.
24. The check doesn't catch `where true`, cascades, code inside functions or `DO` blocks, `MERGE … THEN DELETE` or `DETACH PARTITION`. The install guide lists the main ones. *Cost:* those run without asking; backups are the way back.
25. A read-only tab can still call Postgres functions that end your app's own connections. *Cost:* the app reconnects; no data changes.
26. Explain, export and the table list don't count towards the 3-at-once limit. *Cost:* a few more connections; each has its own time limit.
27. Closing a tab with unsaved text doesn't ask. *Cost:* text that was never run is gone; anything that ran is in History.
28. The typed project name confirms the run on screen, and the server checks only the name. *Cost:* none from the page itself.
29. Suggestions don't escape quotes in strangely named tables. *Cost:* you'd have to fix such a name by hand.
30. A very long query (150,000 characters) holds the dashboard for about 0.2 s while it's checked. *Cost:* a short pause, for you only.
31. Stopping Basalt can take a few seconds while queries are cancelled. This now fits Docker's 10 s limit. *Cost:* none.

## Tests: one thing not explained

- **Final result on the finished code:** 447 of 447 database tests (one file at a time), 245 server unit tests, 211 web tests and 41 browser tests pass.
- **Run three files at a time, the database tests failed twice, each time in different files.** Two of those failures are explained or likely: a test that counted a connection still closing (fixed), and one that missed its 5 s limit by 52 ms, probably because the test database stalled under load. The other two weren't traced: a nightly backup and a dropped connection, both while a test file was setting up.
- **The disaster recovery drill also failed once on its own**, when a connection dropped while it was reading Basalt's own data from storage. It passed every other time, and M4 doesn't change that code. I looked for the cause and didn't find it. If it happened to you, the new server would be left as it was, and you'd run the recovery command again.

## Left for later (small)

- A dropped connection while recovery loads Basalt's own data isn't retried, although one during a project's download is. Running the command again works.

- `EXPLAIN (ANALYZE off, ANALYZE on) DELETE …` isn't caught by the safety check.
- Result columns named `a`, `a_2` and `a` give two equal names in a JSON export.
- The Activity log records a run even when Basalt then refuses it (for example, 3 are already running).
- Explain and export accept at most 1 MB of text, so a very long query in a non-Latin script is refused sooner.
- While a restore has paused a project, the editor says the project is at its connection limit.
- On Postgres 19, several statements that can't be read are asked about and then always refused. The install guide says to run them one at a time.
