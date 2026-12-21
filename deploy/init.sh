#!/usr/bin/env bash
# Idempotent first-run helper. Run from deploy/: bash init.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

# fill_secret NAME COMMAND...: sets NAME=<output of COMMAND> only if NAME is currently empty or missing.
fill_secret() {
  local name="$1"; shift
  local current
  current="$(grep -E "^${name}=" .env | head -n1 | cut -d= -f2- || true)"
  if [ -n "$current" ]; then
    return 0
  fi
  local value
  value="$("$@")"
  local tmp
  tmp="$(mktemp .env.XXXXXX)"
  if grep -qE "^${name}=" .env; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" == "${name}="* ]]; then printf '%s=%s\n' "$name" "$value"; else printf '%s\n' "$line"; fi
    done < .env > "$tmp"
  else
    cat .env > "$tmp"
    printf '%s=%s\n' "$name" "$value" >> "$tmp"
  fi
  mv "$tmp" .env
  echo "Generated ${name}"
}

fill_secret BASALT_SECRET_KEY openssl rand -base64 32
fill_secret BASALT_PG_ADMIN_PASSWORD openssl rand -hex 24
fill_secret BASALT_SETUP_TOKEN openssl rand -hex 16
chmod 600 .env 2>/dev/null || true

if ! docker network inspect basalt_net >/dev/null 2>&1; then
  docker network create basalt_net >/dev/null
  echo "Created Docker network basalt_net"
fi

token="$(grep -E '^BASALT_SETUP_TOKEN=' .env | head -n1 | cut -d= -f2-)"
domain="$(grep -E '^BASALT_DOMAIN=' .env | head -n1 | cut -d= -f2-)"
cat <<MSG

Setup token (type it into the first-run page): ${token}

Next steps:
  1. Check BASALT_DOMAIN, BASALT_PUBLIC_ORIGIN and the Postgres versions in .env
  2. docker compose up -d --build
  3. Open https://${domain}
MSG
