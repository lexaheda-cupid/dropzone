#!/usr/bin/env bash
# watch.sh — the foreground shift.
# Blocks until the app files a note, prints it, and exits 0. The agent loop calls this
# repeatedly; process output arriving is what keeps the turn alive and the link up.
#
#   tools/watch.sh              # block up to 20 minutes
#   tools/watch.sh 300          # shorter shift
# Exit codes: 0 note(s) printed · 3 nothing arrived · 2 app unreachable
set -u
cd "$(dirname "$0")/.." || exit 2
TIMEOUT="${1:-1200}"
export EDIT_WIDGET_PORT="${EDIT_WIDGET_PORT:-3000}"

URL="$(cat /home/user/tunnel/url.txt 2>/dev/null || echo '')"
echo "SHIFT  up to ${TIMEOUT}s · link ${URL:-<none>}"
exec python3 tools/listen.py --timeout "$TIMEOUT"
