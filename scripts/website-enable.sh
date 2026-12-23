#!/usr/bin/env bash
# Switch the public website container on (or off) on the production host.
#
#   scripts/website-enable.sh            turn it on (asks before restarting the app's backend)
#   scripts/website-enable.sh --off      turn it off again (the app is not touched)
#   scripts/website-enable.sh --status   show whether it is running and healthy
#
# Run from ~/sit-happens AFTER the usual deploy (git pull, docker compose
# build --pull backend frontend, docker compose up -d) has brought in a version
# that contains the website. What "on" does, in order:
#   1. backs up .env, then adds WEBSITE_INTERNAL_TOKEN (a new random value)
#      if it has none;
#   2. recreates the backend container so it reads the token (a few seconds);
#   3. builds and starts the website container on 127.0.0.1:8090 and runs the
#      smoke test.
# It never touches Mongo, Cloudflare, DNS or the tunnel. Those steps are in
# docs/website/PREVIEW_AND_LAUNCH.md and are done by hand.
#
# The website is in its own Compose profile: the usual
# `docker compose build --pull backend frontend && docker compose up -d`
# neither builds nor stops it. After a deploy, update it with:
#   docker compose --profile website up -d --build website
set -Eeuo pipefail
cd "$(dirname "$0")/.."

say() { printf '%s\n' "$*"; }
fail() { say "❌ $*" >&2; exit 1; }
HEALTH="http://127.0.0.1:8090/healthz"
APP_HEALTH="http://localhost:8080/api/health"

[ -f docker-compose.yml ] && [ -f .env ] || fail "Run this from ~/sit-happens (docker-compose.yml and .env must exist)."
docker compose --profile website config --services 2>/dev/null | grep -qx website \
  || fail "This version has no website service yet. git pull the version that includes it first."

status() {
  if grep -qE '^WEBSITE_INTERNAL_TOKEN=.+' .env; then say "WEBSITE_INTERNAL_TOKEN: set"; else say "WEBSITE_INTERNAL_TOKEN: not set"; fi
  docker compose --profile website ps website 2>/dev/null || true
  if curl -fsS "$HEALTH" >/dev/null 2>&1; then say "Website: up"; else say "Website: not running"; fi
}

case "${1:-}" in
  --status) status; exit 0 ;;
  --off)
    docker compose --profile website stop website || true
    docker compose --profile website rm -f website || true
    say "✅ Website container stopped and removed. The app was not touched."
    say "   If the tunnel still points a hostname at :8090, Cloudflare now shows an error page there: remove that hostname (see the runbook)."
    exit 0 ;;
  "") ;;
  *) fail "Unknown option '$1'. Use no option, --off or --status." ;;
esac

needs_token=0
grep -qE '^WEBSITE_INTERNAL_TOKEN=.+' .env || needs_token=1

say "This will:"
[ "$needs_token" = 1 ] && say "  • back up .env and add WEBSITE_INTERNAL_TOKEN, then recreate the backend so it reads it (the app is unavailable for a few seconds)"
say "  • build and start the website container on 127.0.0.1:8090 (not reachable from the internet until the tunnel step)"
if [ "${ASSUME_YES:-0}" != "1" ]; then
  read -r -p "Continue? [y/N] " answer
  [ "$answer" = "y" ] || [ "$answer" = "Y" ] || fail "Nothing changed."
fi

if [ "$needs_token" = 1 ]; then
  command -v openssl >/dev/null || fail "openssl is needed to make a random token."
  backup=".env.bak-$(date +%Y%m%d-%H%M%S)"
  cp .env "$backup"
  chmod 600 "$backup" .env 2>/dev/null || true
  say "💾 .env backed up to $backup"
  if grep -qE '^WEBSITE_INTERNAL_TOKEN=' .env; then
    sed -i "s|^WEBSITE_INTERNAL_TOKEN=.*|WEBSITE_INTERNAL_TOKEN=$(openssl rand -hex 32)|" .env
  else
    printf 'WEBSITE_INTERNAL_TOKEN=%s\n' "$(openssl rand -hex 32)" >> .env
  fi
  say "🔑 WEBSITE_INTERNAL_TOKEN added (not printed)."

  say "🔁 Recreating the backend so it reads the token..."
  docker compose up -d backend
  for i in $(seq 1 60); do
    curl -fsS "$APP_HEALTH" >/dev/null 2>&1 && break
    [ "$i" = 60 ] && fail "The app's backend did not come back healthy. Inspect: docker compose logs --tail=120 backend. To undo: cp $backup .env && docker compose up -d backend"
    sleep 2
  done
  say "✅ App backend healthy."
fi

say "🌐 Building and starting the website..."
docker compose --profile website up -d --build website
for i in $(seq 1 30); do
  curl -fsS "$HEALTH" >/dev/null 2>&1 && break
  [ "$i" = 30 ] && fail "The website did not answer $HEALTH. Inspect: docker compose logs --tail=80 website. To switch it off: scripts/website-enable.sh --off"
  sleep 2
done
scripts/website-smoke.sh http://127.0.0.1:8090 || say "⚠️  Some smoke checks failed (above)."

say ""
say "✅ The website is running on this server at http://127.0.0.1:8090 (not on the internet yet)."
say "   After future deploys, update it with: docker compose --profile website up -d --build website"
say "   Next: the preview steps in docs/website/PREVIEW_AND_LAUNCH.md (Cloudflare Access + tunnel hostname)."
