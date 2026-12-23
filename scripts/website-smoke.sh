#!/usr/bin/env bash
# Quick check that the public website is up and behaving.
#
#   scripts/website-smoke.sh                       # the container on this host
#   scripts/website-smoke.sh http://127.0.0.1:8090
#
# Read-only: it only GETs pages. Exit code 0 = all good, 1 = something failed
# (each failure is printed). Safe to run any time, including in production.
set -uo pipefail

BASE="${1:-http://127.0.0.1:8090}"
BASE="${BASE%/}"
FAILED=0
pass() { printf '  ✅ %s\n' "$1"; }
bad() { printf '  ❌ %s\n' "$1"; FAILED=1; }

status() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$BASE$1"; }
body() { curl -s --max-time 15 "$BASE$1"; }
header() { curl -s -D - -o /dev/null --max-time 15 "$BASE$1" | tr -d '\r' | grep -i "^$2:" | head -1 | cut -d' ' -f2-; }

echo "Website smoke test: $BASE"

[ "$(status /healthz)" = "200" ] && pass "server is up (/healthz)" || bad "/healthz did not answer 200"

for p in / /dog-daycare /dog-boarding /training /pet-photography /about-us /contact /meet-greet; do
  code="$(status "$p")"
  if [ "$code" = "200" ]; then pass "$p → 200"; else bad "$p → $code (expected 200; 503 means the website can't reach the app's backend)"; fi
done

home="$(body /)"
printf '%s' "$home" | grep -q '<h1' && pass "home page has a heading" || bad "home page has no <h1> — is the content loading?"
printf '%s' "$(body /dog-daycare)" | grep -q 'price-headline' && pass "daycare page shows a price" \
  || bad "daycare page shows no price — check Services has an active daycare service"

[ "$(status /this-page-does-not-exist)" = "404" ] && pass "unknown page → 404" || bad "unknown page did not return 404"
code="$(status /the-dogs-of-sit-happens)"
[ "$code" = "301" ] && pass "old Webador address redirects (301)" || bad "old address /the-dogs-of-sit-happens → $code (expected 301)"

[ "$(header / x-frame-options)" = "DENY" ] && pass "security headers present" || bad "X-Frame-Options header missing"
[ -n "$(header / content-security-policy)" ] || printf '%s' "$home" | grep -qi 'http-equiv="content-security-policy"' \
  && pass "content security policy present" || bad "no Content-Security-Policy"

robots="$(body /robots.txt)"
if printf '%s' "$(header / x-robots-tag)" | grep -q noindex; then
  printf '%s' "$robots" | grep -q 'Disallow: /' && pass "not launched: search engines are kept out (noindex + robots)" \
    || bad "noindex is on but robots.txt does not disallow"
else
  printf '%s' "$robots" | grep -q 'Sitemap:' && pass "launched: robots.txt names the sitemap" || bad "robots.txt has no Sitemap line"
  printf '%s' "$(body /sitemap.xml)" | grep -q '<loc>' && pass "sitemap lists pages" || bad "sitemap is empty"
fi

if [ "$FAILED" = "0" ]; then echo "All website checks passed."; else echo "Some website checks FAILED (see ❌ above)."; fi
exit "$FAILED"
