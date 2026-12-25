# Basalt M5 (Existing servers): decisions made during the build, and items left for later

Written for the owner, to check before and after merging M5. Each decision says what it costs if it turns out wrong. The ten made with the plan are in [the plan itself](2026-12-24-basalt-m5-existing-servers.md).

## What the final review found, and what changed

One fresh reviewer read M5 and M6 together and said they weren't ready to merge. These are fixed, each with a test. The tests for 2 and 4 were also run against the old code, and failed there:

1. **Restoring over an existing database could lose the live data.** While the app was paused, its database's name was free. An app that creates its database when it's missing (`prisma migrate deploy` does) could take the name, and Basalt then took that empty database for the real one. Now an empty database that accepts no connections holds the name, both renames happen in one step, and Basalt tells databases apart by Postgres's own ids. If another database has the name all the same, it's kept as `basalt_found_<number>` and the restore's error says so.
2. **Restoring over a database on Postgres 13 to 16 didn't work at all:** the newest `pg_restore` sends a setting those versions refuse. The image now has the Postgres 16 tools as well, for those servers.
3. **A name shared by two containers could lead to the wrong one,** and one app's data could be saved as another's. Such a name is refused, and before each backup and restore Basalt checks that it's still talking to the server that was connected.
4. **Cancel in the SQL editor didn't reach the query on Postgres 13.** It does now.
5. **Edit connection could silently move projects to a different server,** also in the middle of a restore. It's refused during a backup or restore, and a different server has to be confirmed and must have the same databases and users.
6. **Edit connection sent the saved superuser password to whatever address was entered.** A new host or port now needs the password again.
7. **One server that stopped answering held up monitoring for all of them.** Basalt gives up on it after 10 seconds.
8. **A copy that a restore couldn't remove was only mentioned in the server log.** It now shows in the server's list of databases, with what to do about it.

## Where this differs from the design

1. **Your container joins Basalt's private network, instead of Basalt joining your apps' network.** Any app on a network the dashboard is on could reach its port without going through Caddy, and get around the login throttle. *Cost if wrong:* two lines in your container's Compose file instead of in Basalt's.
2. **"Shared login" means the login is really used for another database:** it owns one, was given access to one by name, or is connected to one now. Postgres lets every user connect to every database unless told otherwise, so taking the design literally would have limited every project. *Cost:* a shared login that shows none of these signs isn't noticed. Basalt looks again right before it changes a password or a limit.

## Decisions

### Connecting
1. A server is recognised by Postgres's own identifier, so it can't be connected twice under two names, and Basalt's own servers can't be connected at all. *Cost:* a server made from a file copy of another one has the same identifier, so only one of the two can be connected.
2. Basalt asks for a superuser and refuses anything less, because a restore has to put every owner and permission back. *Cost:* a managed Postgres from a cloud provider, which gives no superuser, can't be connected.
3. Postgres 13 to 19. *Cost:* older servers have to be upgraded first.
4. A server can be disconnected only when none of its databases are projects any more. *Cost:* one more step.

### Projects from an existing server
5. The `postgres` database isn't offered. *Cost:* an app that keeps its tables there has to move them first.
6. Two projects may use the same login; both then count as shared. *Cost:* none.
7. The password is optional. Backups and restores use the server's superuser, and only the SQL editor needs the app's own. *Cost:* none.
8. A database whose name contains `=` or looks like a URL is refused, because the Postgres tools would read it as connection settings. *Cost:* rename it first.
9. A project with no connection limit shows only its current connections, and can be given a limit later. *Cost:* once set, "no limit" has to be put back by hand.
10. In shared-login projects, a tab opened from a saved query or History also starts Read-only. *Cost:* one click and one question.

### Restoring over one
11. **The app is paused by renaming its database away**, not by lowering the connection limit: a limit doesn't stop a superuser. *Cost:* the app sees "database is not currently accepting connections" while the "Before restore" backup runs.
12. If a restart leaves such a restore half done, and the server can't be reached when Basalt starts, Basalt keeps trying until the database has its name back. The project can't be removed until then. *Cost:* none known.
13. A swap that worked although Postgres reported an error (a lost connection, say) counts as done. *Cost:* none.

### If the VPS is lost
14. These projects stay in the list, and the recovery command names them. With `--without-key`, their passwords and the server's login have to be entered again. *Cost:* you restore their backups by hand, as new projects.

## Left for later

- **A container of yours could take the dashboard's fixed address** on the private network, if it starts while the dashboard is stopped and about eight others are on that network. The dashboard then doesn't start until that container is restarted. Reserving the address means recreating the network on installs that already exist.
- **"Give this app its own login" as a button.** The install guide has the steps; their SQL was run on Postgres 17 and 18.
- **Moving such a database onto one of Basalt's own servers in one click.** Today: back it up, then **Restore as new**.

## Tests

The numbers are at the end of [the M6 decisions](2026-12-24-basalt-m6-decisions.md), which cover both milestones.

**M5 and M6 were built on a computer without Docker.** The database tests ran against real Postgres 17, 18 and 19 servers on Windows, and a small stand-in for cloud storage that checks signatures. What still has to run where Docker is, before you rely on it:

- the tests of the containers themselves: access rules (`pg-access`, `hba-manager`, parts of `project-changes` and `restore`) and `init-script`
- one check in `pg-tools` that a stopped backup leaves no container behind
- the browser tests of internet access, and the one that looks inside the app image (`npm run e2e`)
- connecting a real container over `basalt_internal`, as the install guide describes
