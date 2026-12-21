#!/usr/bin/env bash
# Idempotent first-run helper. Run from deploy/: bash init.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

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

# fill_secret NAME COMMAND...: sets NAME=<output of COMMAND> only if NAME is missing or empty (NAME=, NAME="" or NAME='').
# Any other value is left untouched; only that one line is rewritten.
fill_secret() {
  local name="$1"; shift
  local lineno current value
  lineno="$(line_numbers "$name")"
  if [ -n "$lineno" ]; then
    current="$(sed -n "${lineno}p" .env | cut -d= -f2- | tr -d '\r')"
    case "$current" in
      ''|'""'|"''") ;;
      *) return 0 ;;
    esac
  fi
  value="$("$@")"
  set_value "$name" "$value"
  echo "Generated ${name}"
}

for key in BASALT_SECRET_KEY BASALT_PG_ADMIN_PASSWORD BASALT_SETUP_TOKEN BASALT_NET_SUBNET BASALT_NET_GATEWAY; do
  check_unique "$key"
done

fill_secret BASALT_SECRET_KEY openssl rand -base64 32
fill_secret BASALT_PG_ADMIN_PASSWORD openssl rand -hex 24
fill_secret BASALT_SETUP_TOKEN openssl rand -hex 16
chmod 600 .env 2>/dev/null || true

if ! docker network inspect basalt_net >/dev/null 2>&1; then
  docker network create basalt_net >/dev/null
  echo "Created Docker network basalt_net"
fi

# pg_hba.conf is built from basalt_net's real subnet and gateway, so read them from Docker (first IPv4 entry).
net_subnet=""
net_gateway=""
while read -r subnet gateway; do
  case "$subnet" in
    *.*.*.*/*) net_subnet="$subnet"; net_gateway="${gateway:-}"; break ;;
  esac
done <<< "$(docker network inspect basalt_net --format '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{"\n"}}{{end}}')"
if [ -z "$net_subnet" ] || [ -z "$net_gateway" ]; then
  echo "ERROR: could not read the IPv4 subnet and gateway of the Docker network basalt_net (docker network inspect basalt_net)." >&2
  exit 1
fi
set_value BASALT_NET_SUBNET "$net_subnet"
set_value BASALT_NET_GATEWAY "$net_gateway"
echo "basalt_net: ${net_subnet} (gateway ${net_gateway})"

token="$(grep -E '^BASALT_SETUP_TOKEN=' .env | head -n1 | cut -d= -f2-)"
domain="$(grep -E '^BASALT_DOMAIN=' .env | head -n1 | cut -d= -f2- || true)"
cat <<MSG

Setup token (type it into the first-run page): ${token}

Next steps:
  1. Check BASALT_DOMAIN, BASALT_PUBLIC_ORIGIN and the Postgres versions in .env
  2. docker compose up -d --build
  3. Open https://${domain}
MSG
