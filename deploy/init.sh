#!/usr/bin/env bash
# Makes Basaltdb's settings. Safe to run again: it keeps every value that is already there.
#
#   On the VPS, as root, with Dokploy installed:         bash init.sh db.example.com
#     Writes .env next to this script and prints it, to paste into Dokploy. Installs a service that starts Basaltdb's
#     containers after a reboot, when Docker gives up on them (install_boot_service).
#   On your own computer, to try the stack with Docker:  bash init.sh --local
#
# It needs no other file, so it can be copied to the VPS alone.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
umask 077

NETWORK=dokploy-network
local_run=false
domain=""
for arg in "$@"; do
  case "$arg" in
    --local) local_run=true ;;
    -*) echo "ERROR: unknown option ${arg}" >&2; exit 2 ;;
    *) domain="${arg#https://}"; domain="${domain%/}" ;;
  esac
done
if [ -n "$domain" ] && ! printf '%s' "$domain" | grep -qE '^([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$'; then
  echo "ERROR: ${domain} isn't a domain name such as db.example.com" >&2
  exit 2
fi

# Before anything is written: the network has to be there.
if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  if [ "$local_run" = false ]; then
    echo "ERROR: this machine has no Docker network ${NETWORK}. Install Dokploy first, then run this again." >&2
    echo "(To try Basaltdb on your own computer, without Dokploy: bash init.sh --local)" >&2
    exit 1
  fi
  docker network create "$NETWORK" >/dev/null
  echo "Created Docker network ${NETWORK}"
fi

if [ ! -f .env ]; then
  if [ -f .env.example ]; then cp .env.example .env; else : > .env; fi
  echo "Created .env"
fi
chmod 600 .env 2>/dev/null || true

tmp=""
trap 'if [ -n "$tmp" ]; then rm -f "$tmp"; fi' EXIT

# line_numbers NAME: line numbers of every `NAME=` line in .env.
line_numbers() { grep -nE "^${1}=" .env | cut -d: -f1 || true; }

# A managed key that appears twice is ambiguous (which one is real?), so refuse before changing anything.
check_unique() {
  local name="$1" lines
  lines="$(line_numbers "$name" | tr '\n' ' ')"
  if [ "$(printf '%s' "$lines" | wc -w)" -gt 1 ]; then
    echo "ERROR: ${name} appears more than once in .env (lines: ${lines% }). Remove the extra line(s) and run again; nothing was changed." >&2
    exit 1
  fi
}

# set_value NAME VALUE: sets NAME=VALUE, rewriting only that one line (or appending it if NAME is missing).
# Goes through a temp file and mv, so .env is never left half-written. Run check_unique on NAME first.
set_value() {
  local name="$1" value="$2" lineno
  lineno="$(line_numbers "$name")"
  tmp="$(mktemp .env.XXXXXX)"
  if [ -n "$lineno" ]; then
    awk -v n="$lineno" -v line="${name}=${value}" 'NR == n { print line; next } { print }' .env > "$tmp"
  else
    cat .env > "$tmp"
    # A last line without a trailing newline would otherwise get the new key glued onto it.
    if [ -n "$(tail -c1 .env)" ]; then echo >> "$tmp"; fi
    printf '%s=%s\n' "$name" "$value" >> "$tmp"
  fi
  mv "$tmp" .env
  tmp=""
}

# is_set NAME: whether .env has a value for NAME (NAME=, NAME="" and NAME='' are none).
is_set() {
  local lineno
  lineno="$(line_numbers "$1")"
  [ -n "$lineno" ] || return 1
  case "$(sed -n "${lineno}p" .env | cut -d= -f2- | tr -d '\r')" in
    ''|'""'|"''") return 1 ;;
  esac
}

# fill NAME VALUE: sets it only if .env has no value for it.
fill() { is_set "$1" || set_value "$1" "$2"; }

# fill_secret NAME COMMAND...: sets NAME=<output of COMMAND> only if .env has no value for it.
fill_secret() {
  local name="$1" value; shift
  is_set "$name" && return 0
  value="$("$@")"
  set_value "$name" "$value"
  echo "Generated ${name}"
}

# is_private_subnet VALUE: the rule deploy/pg/entrypoint.sh (and server/src/config.ts) enforce at every start: an
# IPv4 CIDR with a prefix from /8 to /30 inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16. Keep them in step.
is_ipv4() {
  local octet
  case "$1" in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  local IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose; only digits and dots are left at this point
  set -- $1
  [ "$#" -eq 4 ] || return 1
  for octet in "$@"; do
    case "$octet" in
      [0-9] | [1-9][0-9] | 1[0-9][0-9] | 2[0-4][0-9] | 25[0-5]) ;;
      *) return 1 ;;
    esac
  done
}
is_ipv4_cidr() {
  case "$1" in */*) ;; *) return 1 ;; esac
  is_ipv4 "${1%/*}" || return 1
  case "${1#*/}" in
    [0-9] | [12][0-9] | 3[0-2]) ;;
    *) return 1 ;;
  esac
}
ipv4_int() {
  local IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose
  set -- $1
  echo $(( ($1 << 24) + ($2 << 16) + ($3 << 8) + $4 ))
}
in_cidr() {
  local mask=$(( (0xFFFFFFFF << (32 - $3)) & 0xFFFFFFFF ))
  [ $(( $1 & mask )) -eq $(( $2 & mask )) ]
}
is_private_subnet() {
  local bits net
  is_ipv4_cidr "$1" || return 1
  bits=${1#*/}
  [ "$bits" -ge 8 ] && [ "$bits" -le 30 ] || return 1
  net=$(ipv4_int "${1%/*}")
  in_cidr "$net" $(( 10 << 24 )) 8 ||
    { [ "$bits" -ge 12 ] && in_cidr "$net" $(( (172 << 24) + (16 << 16) )) 12; } ||
    { [ "$bits" -ge 16 ] && in_cidr "$net" $(( (192 << 24) + (168 << 16) )) 16; }
}

# Docker starts a container once after a reboot. One on ${NETWORK} fails then, because Swarm has not brought that network
# back yet, and Docker does not try again (moby/moby#32607; Dokploy does the same as this for its own Traefik). So: every
# minute, start the ones Docker failed to start. A container that was stopped on purpose has no error, and stays stopped.
install_boot_service() {
  local root="${BASALT_INIT_ROOT:-}" # tests only
  if [ -z "$root" ] && { [ "$(id -u)" -ne 0 ] || [ ! -d /run/systemd/system ]; }; then
    echo "WARNING: not run as root on a system with systemd, so the service that starts Basaltdb's databases after a reboot" >&2
    echo "was NOT installed. Without it they can stay down after a reboot. Run this again as root." >&2
    return 0
  fi
  mkdir -p "$root/usr/local/sbin" "$root/etc/systemd/system"
  cat > "$root/usr/local/sbin/basaltdb-boot" <<'BOOT'
#!/bin/sh
# Starts Basaltdb's containers that Docker failed to start (installed by Basaltdb's init.sh).
for try in $(seq 1 "${1:-90}"); do
  left=0
  for c in $(docker ps -aq --filter label=basalt.stack --filter status=exited --filter status=created); do
    [ -n "$(docker inspect -f '{{.State.Error}}' "$c")" ] || continue
    docker start "$c" >/dev/null 2>&1 && echo "Started $c" || left=1
  done
  [ "$left" -eq 0 ] && exit 0
  sleep 2
done
exit 1
BOOT
  chmod 755 "$root/usr/local/sbin/basaltdb-boot"
  cat > "$root/etc/systemd/system/basaltdb-boot.service" <<'UNIT'
[Unit]
Description=Start Basaltdb's containers when Docker failed to start them
After=docker.service
Requisite=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/basaltdb-boot
UNIT
  cat > "$root/etc/systemd/system/basaltdb-boot.timer" <<'UNIT'
[Unit]
Description=Check Basaltdb's containers every minute

[Timer]
OnBootSec=30s
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
UNIT
  chmod 644 "$root/etc/systemd/system/basaltdb-boot.service" "$root/etc/systemd/system/basaltdb-boot.timer"
  if [ -z "$root" ]; then
    systemctl daemon-reload
    systemctl enable --now basaltdb-boot.timer
  fi
  echo "Installed basaltdb-boot.timer, which starts Basaltdb's containers after a reboot"
}

time_zone() {
  local tz=""
  tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  [ -n "$tz" ] || tz="$(cat /etc/timezone 2>/dev/null || true)"
  printf '%s' "${tz:-UTC}"
}

for key in BASALT_PUBLIC_ORIGIN TZ BASALT_PG_VERSIONS BASALT_PG_PRIMARY_VERSION COMPOSE_PROFILES \
  BASALT_SECRET_KEY BASALT_PG_ADMIN_PASSWORD BASALT_SETUP_TOKEN BASALT_NET_SUBNET BASALT_NET_GATEWAY; do
  check_unique "$key"
done

if [ -n "$domain" ]; then
  set_value BASALT_PUBLIC_ORIGIN "https://${domain}"
elif ! is_set BASALT_PUBLIC_ORIGIN; then
  echo "ERROR: give the domain the dashboard will have: bash init.sh db.example.com" >&2
  exit 2
fi
if ! is_set BASALT_PG_VERSIONS; then
  set_value BASALT_PG_VERSIONS 18
  set_value BASALT_PG_PRIMARY_VERSION 18
  set_value COMPOSE_PROFILES pg18
fi
fill TZ "$(time_zone)"
fill_secret BASALT_SECRET_KEY openssl rand -base64 32
fill_secret BASALT_PG_ADMIN_PASSWORD openssl rand -hex 24
fill_secret BASALT_SETUP_TOKEN openssl rand -hex 16

# pg_hba.conf is built from the network's real subnet and gateway, so read them from Docker (first IPv4 entry).
net_subnet=""
net_gateway=""
while read -r subnet gateway; do
  case "$subnet" in
    *.*.*.*/*) net_subnet="$subnet"; net_gateway="${gateway:-}"; break ;;
  esac
done <<< "$(docker network inspect "$NETWORK" --format '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{"\n"}}{{end}}')"
if [ -z "$net_subnet" ] || [ -z "$net_gateway" ]; then
  echo "ERROR: could not read the IPv4 subnet and gateway of the Docker network ${NETWORK} (docker network inspect ${NETWORK})." >&2
  exit 1
fi
if ! is_private_subnet "$net_subnet"; then
  cat >&2 <<MSG
ERROR: the Docker network ${NETWORK} has the subnet ${net_subnet}, which is not a private range from /8 to /30
(inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16). Basalt's Postgres servers refuse to start with it, because
pg_hba.conf lets that whole subnet ask for a password. Dokploy's own installer never makes one like this.
MSG
  exit 1
fi
set_value BASALT_NET_SUBNET "$net_subnet"
set_value BASALT_NET_GATEWAY "$net_gateway"
echo "${NETWORK}: ${net_subnet} (gateway ${net_gateway})"

if [ "$local_run" = true ]; then
  cat <<MSG

Setup token (type it into the first-run page): $(grep -E '^BASALT_SETUP_TOKEN=' .env | cut -d= -f2-)

Next: start the stack as docker-compose.e2e.yml says, then open http://localhost:8080
MSG
  exit 0
fi

install_boot_service
cat <<MSG

Paste the lines between the two rulers into Dokploy: your Compose service, Environment tab. They hold secrets.
They are also kept in $(pwd)/.env. Keep BASALT_SECRET_KEY in your password manager as well: it is your recovery kit.
--------------------------------------------------------------------------------
$(grep -vE '^[[:space:]]*(#|$)' .env)
--------------------------------------------------------------------------------
MSG
