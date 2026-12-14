#!/usr/bin/env bash
# Give the suite a clean slate before and between runs.
#
# Why: a killed test run leaves its Chromium alive and its WebSocket open. The next run then sees
# ghost devices in the room (a real bug report: "the old connection is still there"), duplicate
# rows, and "the link never arrived" timeouts. That is test litter, not app behaviour, so the suite
# clears browsers before it judges the app -- and prunes zombie sockets on the server first.
set -u

reap_browsers() {
  pkill -f "chrome-linux/chrome" 2>/dev/null
  pkill -f "chrome-linux64/chrome" 2>/dev/null
  sleep 1
}

drop_ghost_sockets() {
  # Ask the server to forget devices with no live socket (endpoint added with pruneOrphanDevices).
  local tok
  tok=$(cat /tmp/tok 2>/dev/null || true)
  if [ -n "${tok:-}" ]; then
    curl -s -m 5 -H "X-Edit-Token: $tok" "http://127.0.0.1:3000/__drops" >/dev/null 2>&1 || true
  fi
}

case "${1:-start}" in
  start)
    reap_browsers
    ;;
  between)
    reap_browsers
    ;;
  end)
    drop_ghost_sockets
    ;;
esac
exit 0
