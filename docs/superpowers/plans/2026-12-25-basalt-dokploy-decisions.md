# Running Basalt in Dokploy: decisions

Written for the owner, to check before the first deploy. On 2026-12-25 the owner chose Dokploy, with its Traefik serving the domain, so Caddy is gone. Each decision says what it costs if it turns out wrong. Where the earlier design and the M1 to M5 documents mention Caddy, `basalt_net` or `basalt_internal`, this document replaces them.

## Decisions

1. **The dashboard and the Postgres servers are on Dokploy's own network, `dokploy-network`.** Apps and databases made in Dokploy run as Swarm services, which can't join the kind of network Basalt made for itself. *Cost:* every app in Dokploy can try to log in to every Basalt server. Each still needs a project's own password, and gets only into that project's database.
2. **The dashboard believes only Traefik about who a visitor is.** Any app on that network can open the dashboard's port directly, and could otherwise invent a new address for each login attempt. Basalt looks Traefik up by its container name, `dokploy-traefik`. *Cost:* if Dokploy renames that container, nobody is locked out, but all visitors share one login throttle until `BASALT_TRUST_PROXY` has the new name.
3. **The dashboard reaches its servers by names that exist only on the private network** (`basalt-pg18-internal`). It shares two networks with them now, and Postgres refuses the admin user from the other one. *Cost:* none.
4. **A small service on the VPS starts Basalt's containers after a reboot.** Docker starts a container once, before Swarm has brought `dokploy-network` back, and then gives up ([moby #32607](https://github.com/moby/moby/issues/32607), [Dokploy #5960](https://github.com/Dokploy/dokploy/issues/5960)). Without this, every database could stay down after a reboot. Dokploy does the same for its own Traefik. *Cost:* one script and two systemd files outside Dokploy, and up to a minute or so without databases after a reboot.
5. **The Postgres servers' startup script is inside the Compose file,** not mounted from the repo. Dokploy deletes and clones the repo again on every deploy, so after a failed one the servers could not have started again. *Cost:* the script exists twice; a test checks that both are the same.
6. **Existing databases are reached over `dokploy-network` too,** instead of by joining Basalt's private network (M5, difference 1). A database made in Dokploy needs no change at all. *Cost:* none, now that decision 2 holds.
7. **The settings live on Dokploy's Environment tab.** `init.sh` makes them on the VPS and keeps a copy in `/root/basaltdb/.env`. *Cost:* two places to change when a value changes by hand.

## Not tried yet

This was written on a computer without Docker. What was checked here: Docker Compose's own parser reads the file the way Dokploy calls it, `init.sh` and the boot script run against a stand-in for Docker, and the dashboard's part has database tests. **What only the first deploy can show:**

- that Dokploy builds and starts it, and Traefik serves the domain
- that an app in Dokploy connects to `basalt-pg18:5432`
- that everything comes back after a reboot (step 3 of "Before your live apps depend on it" in the install guide)
- that a login from the internet shows your own address in **Settings → Activity log**, and not one starting with `10.`
