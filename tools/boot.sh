#!/usr/bin/env bash
# One-shot boot for a fresh sandbox.
#
# A new sandbox does not carry node_modules, and file permissions on the
# tunnel helper + cloudflared binary do not survive either. Every previous
# "the link silently died" incident traced back to one of those two things,
# so boot checks both before it starts anything.
#
# Usage: bash tools/boot.sh [port]
set -u
PORT="${1:-3000}"
APP="$(cd "$(dirname "$0")/.." && pwd)"
TUN=/home/user/tunnel
log() { printf '%s  boot: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# 1. permissions first — cloudflared without +x fails with "no hostname after 40 s"
chmod +x /home/user/bin/cloudflared 2>/dev/null
chmod +x "$TUN"/*.sh 2>/dev/null

# 2. dependencies
if [ ! -d "$APP/node_modules/ws" ] || [ ! -d "$APP/node_modules/qrcode" ]; then
  log "installing dependencies"
  (cd "$APP" && npm install --no-audit --no-fund >/dev/null 2>&1) || { log "npm install FAILED"; exit 1; }
fi

# 3. app
if curl -s -m 3 -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
  log "app already serving on $PORT"
else
  log "starting app on $PORT"
  (cd "$APP" && nohup env THIRD_PARTY_TMPFILES=1 node server.js >> app.log 2>&1 &)
  for _ in $(seq 1 25); do
    curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz" && break
    sleep 1
  done
fi
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/healthz")
[ "$code" = "200" ] || { log "app did not come up (local=$code) — see app.log"; exit 1; }
log "app local=200"

# 4. tunnel (fresh hostname if the old one is dead)
if [ "$(curl -s -m 8 -o /dev/null -w '%{http_code}' "$(cat "$TUN/url.txt" 2>/dev/null)/healthz")" = "200" ]; then
  log "tunnel already healthy at $(cat "$TUN/url.txt")"
else
  log "tunnel down — issuing a fresh quick tunnel"
  bash "$TUN/start-tunnel.sh" "$PORT" 2>&1 | sed 's/^/  /'
fi
log "LINK $(cat "$TUN/url.txt")"
