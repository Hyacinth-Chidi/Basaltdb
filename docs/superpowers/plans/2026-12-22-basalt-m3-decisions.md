# Basalt M3 (Backups): decisions made during the build, and items left for later

Written for the owner, to check before and after merging M3. Each decision says what it costs if it turns out wrong.

## Decisions

### Security and data safety
1. **Restores log in as the project's own user**, never as the Postgres admin. A planted function in a backup can't gain admin rights. *Cost if wrong:* none known; the Postgres access rules needed a new line for it.
2. **A backup's checksum is checked before Postgres runs any of it.** Cloud backups are downloaded to the VPS first. *Cost:* a restore from R2 needs temporary disk space the size of the backup.
3. **"Replace" order:** load into a fresh copy and check it, then pause the app and take the "Before restore" backup, then swap. *Cost:* the app can't connect for the few seconds of that backup.
4. **A saved R2 secret is reused only for the same endpoint and access key ID**, so a stolen login session can't send your keys to its own server. *Cost:* you retype the secret when changing either.
5. **A missing bucket never counts as "already deleted"**: retention keeps the rows and logs it. *Cost:* expired rows linger until storage is fixed.
6. **A restore must fit on the disk:** each backup records its database's size, both restore modes need that size × 1.2 + 256 MiB above 15% free, and a load that reaches 15% free is stopped. *Cost:* a restore can be refused on a tight disk.
7. **The recovery list skips "Before restore" and "Before delete" backups**, so a disaster recovery right after a replace doesn't bring back what you rolled back from. *Cost:* recovery uses the newest nightly or manual backup instead.
8. The Postgres package key is fetched over HTTPS without a checksum pin. *Cost:* a compromise of apt.postgresql.org would reach the image (it would anyway).

### Restores
9. Recovery after a crash treats a swap that had landed as success.
10. A restore left paused or renamed away (Postgres went away mid-way) is repaired while Basalt runs, after 30 s, then less often, up to every 5 min. Nothing else can start on that project meanwhile. *Cost:* the dialog still says "running" until then.
11. A restore refused by pre-M3 access rules says which `docker compose restart basalt-pg<n>` fixes it. Basalt doesn't check the rules ahead of time. *Cost:* after an M2→M3 upgrade you learn of the restart at your first restore; the refused restore changes nothing.
12. Restored projects are named `<name cut to 18>-restore-<date>-<time>`, in the server's `TZ`.
13. A project page shows its running restore again after a reload.

### Disaster recovery (`basalt restore-from-storage`)
14. It refuses before changing anything when a project's Postgres version isn't turned on, or a project's user or database already exists on the server.
15. If it stops partway, re-running the same command continues; finished projects are kept. A re-run restores the backups chosen at the start, not newer ones, and refuses other storage or another key.
16. A download that fails for a passing reason (network, storage, full disk) stops the run partway rather than dropping the project.
17. A dump that is missing or doesn't match its checksum is skipped, and its project removed. Its backups stay restorable as new. Basalt doesn't fall back to an older backup. *Cost:* in a recovery, that project gets a new name and password.
18. While a recovery is unfinished, the dashboard waits instead of starting, so `docker compose exec` still works.
19. It saves the storage settings and secret it was given.
20. Smaller fixes: `--prefix` is checked, there's a prompt before reading the secret, and a stronger `--without-key` warning.

### Scheduling and storage
21. The disk and server checks run just before each dump. *Cost:* a refused manual backup shows "failed" a moment later instead of at once.
22. The 03:30 retry runs 30 min after the run, and the recovery list is rewritten after a successful retry.
23. An unused setting key was removed.

### Pages and wording
24. Settings section titles match the submenu (Public address, New-project defaults, Activity log), and "New project" lives only at the top of the sidebar.
25. A deleted project's date is the date of its "Before delete" backup.
26. Wording: "Enter the secret access key." when none is saved; tool errors lead with the first error line, within 2 KB.
27. The install guide names the new Settings pages, and "Upgrading from M2" says to restart each Postgres server once.

### Process
28. Running `npm test` with files in parallel overloads Docker on the build machine (connection resets and timeouts). The full suite run one file at a time is the gate there. *Cost:* a real race could hide behind a "load" failure.
29. Test-only: a pinned MinIO image; the sidebar's browser-test changes were checked in the final browser run.
30. Left to later milestones, as the final reviewer set aside:
    - dumps of adopted servers (M5);
    - backup encryption and failure notifications;
    - very large schemas and the 160 GiB upload cap;
    - a lost VPS coming back.

## Left for later (small)

### Restores and recovery
- The restore dialog's "Needs about … free disk" understates the need.
- While a restore waits to be repaired, the dialog shows "running", not "needs attention".
- If recording "done" fails and the app then crashes, a restore that went through can show as failed.
- If dropping the old copy after a swap fails, it's left for removal by hand. There's no startup sweep for leftover copies or for `.restore-dr-*` files.
- A replace after you changed a project's password by hand fails with Postgres's raw message, without naming Reset password.
- Changing a project's connection limit during a replace's pause ends the pause early.
- A disaster recovery with the key keeps old browser sessions valid for up to 7 days.
- Smaller recovery items:
  - there's no size check before a download;
  - the restored meta row shows as failed;
  - the primary version in the manifest isn't checked;
  - `disaster-recovery.ts` is long enough to split.
- The new project's name uses the server's time zone while the dialog shows your browser's.

### Backups and scheduling
- A restore-as-new running at 03:00 and 03:30 skips that night's backup of its source project, and nothing warns until the 48-hour warning.
- A failed backup of Basalt's own data isn't retried at 03:30, and a failed recovery list isn't shown on the Projects card.
- A failure before a night's run starts skips that night until a restart.
- A shutdown mid-run leaves failed rows and isn't caught up.
- The "busy" check before a storage change isn't atomic with the save.
- Internal error handling:
  - some storage errors are classified loosely;
  - a completed upload whose source failed isn't deleted;
  - a lost queue lock only warns;
  - a few storage failure paths have no tests.

### Pages
- Accessibility:
  - breadcrumb separators are read aloud;
  - one `aria-controls` points at an element that's missing while closed;
  - the restore dialog's "New project" label isn't tied to its value.
- A few hard-coded colours should be design tokens.
- The project Backups page says "Nightly at" even when nightly backups are off server-wide.
- One background-refresh flag also fires on the first load, and one poll never stops after a persistent error.
- Names starting with `basalt_` are all reserved, so an existing project named `basalt-…` can't be restored as new.

### Tests
- There are no route tests for "Delete without a backup".
- There are no component tests that the storage secret never reaches the page.
- One test helper leaks a container when creating its bucket fails.
