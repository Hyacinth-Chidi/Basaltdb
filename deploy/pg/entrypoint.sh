#!/bin/sh
# Entrypoint of every basalt-pg<major> container (docker-compose.yml mounts it read-only and runs it as root:
# `sh /basalt/pg-entrypoint.sh postgres -c ...`). At every start it:
#   1. checks the BASALT_* network values pg_hba.conf is built from,
#   2. creates this server's self-signed TLS certificate on first start (kept in its own data volume),
#   3. creates the directory basalt-app writes the internet rules into,
#   4. rewrites /etc/basalt/hba/pg_hba.conf (postgres runs with hba_file pointing at it),
# then hands over to the official docker-entrypoint.sh, which initialises the cluster on first start and drops
# to the postgres user.
set -eu

# is_ipv4 VALUE: four decimal octets 0-255. Leading zeros are refused: they could be read as octal.
is_ipv4() {
  case "$1" in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose; only digits and dots are left at this point
  set -- $1
  IFS=$old_ifs
  [ "$#" -eq 4 ] || return 1
  for octet in "$@"; do
    case "$octet" in
      [0-9] | [1-9][0-9] | 1[0-9][0-9] | 2[0-4][0-9] | 25[0-5]) ;;
      *) return 1 ;;
    esac
  done
}

# is_ipv4_cidr VALUE: an IPv4 address, a slash and a prefix length 0-32.
is_ipv4_cidr() {
  case "$1" in
    */*) ;;
    *) return 1 ;;
  esac
  is_ipv4 "${1%/*}" || return 1
  case "${1#*/}" in
    [0-9] | [12][0-9] | 3[0-2]) ;;
    *) return 1 ;;
  esac
}

invalid() {
  echo "basalt: $1 is missing or invalid; run deploy/init.sh again" >&2
  exit 1
}

# 1. Validate the env before anything is written.
is_ipv4 "${BASALT_APP_INTERNAL_IP:-}" || invalid BASALT_APP_INTERNAL_IP
is_ipv4 "${BASALT_NET_GATEWAY:-}" || invalid BASALT_NET_GATEWAY
is_ipv4_cidr "${BASALT_NET_SUBNET:-}" || invalid BASALT_NET_SUBNET

# 2. TLS. An existing key and certificate are kept. They are generated under temporary names and the old pair
# is removed first, so an interrupted start leaves a file missing (regenerated next time), never a mismatch.
tls=/var/lib/postgresql/basalt-tls
if [ ! -f "$tls/server.key" ] || [ ! -f "$tls/server.crt" ]; then
  mkdir -p "$tls"
  if ! out=$(umask 077 && openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -subj /CN=basalt-postgres \
    -keyout "$tls/server.key.new" -out "$tls/server.crt.new" 2>&1); then
    printf '%s\n' "$out" >&2
    echo "basalt: could not create the TLS certificate in $tls" >&2
    exit 1
  fi
  rm -f "$tls/server.key" "$tls/server.crt"
  mv "$tls/server.key.new" "$tls/server.key"
  mv "$tls/server.crt.new" "$tls/server.crt"
  echo "basalt: created a self-signed TLS certificate in $tls"
fi
# Postgres refuses a key that others can read; these must succeed or the container must not start.
chown -R postgres:postgres "$tls"
chmod 700 "$tls"
chmod 600 "$tls/server.key"
chmod 644 "$tls/server.crt"

# 3. basalt-app (the node user, uid 1000) writes internet.conf here. It cannot write pg_hba.conf next door.
mkdir -p /etc/basalt/hba/basalt
chown 1000:1000 /etc/basalt/hba/basalt || true

# 4. The fixed rules, rewritten at every start through a temporary file, so they can't drift.
hba_tmp=$(mktemp /etc/basalt/hba/.pg_hba.conf.XXXXXX)
cat > "$hba_tmp" <<HBA
# Written by pg-entrypoint.sh at every container start; edits are lost. First matching line wins.
local   all       all                                     scram-sha-256
host    all       basalt_admin  ${BASALT_APP_INTERNAL_IP}/32  scram-sha-256
host    all       basalt_admin  all                       reject
include_if_exists /etc/basalt/hba/basalt/internet.conf
host    all       all           ${BASALT_NET_GATEWAY}/32  reject
host    sameuser  all           ${BASALT_NET_SUBNET}      scram-sha-256
host    all       all           all                       reject
HBA
chown 0:0 "$hba_tmp"
chmod 644 "$hba_tmp"
mv "$hba_tmp" /etc/basalt/hba/pg_hba.conf

exec docker-entrypoint.sh "$@"
