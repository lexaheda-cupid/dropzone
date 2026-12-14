#!/usr/bin/env bash
# The whole product, in one command, over whatever link the app is serving.
#   bash tools/selftest.sh            # everything
#   bash tools/selftest.sh quick      # skip the 68 MB transfer
# Exit code 0 only if every gate passes. Leftover test servers are cleared first: a stale
# process on a test port silently answers for the new one and turns a failure into a mystery.
set -u
cd "$(dirname "$0")/.." || exit 2
MODE="${1:-full}"
fails=0
OUTDIR=/tmp/dz-selftest
mkdir -p "$OUTDIR"
bash tools/cleanroom.sh start

clear_ports() {
  for p in 3120 8137 8143; do
    ss -ltnp 2>/dev/null | grep ":$p " | grep -o 'pid=[0-9]*' | cut -d= -f2 | xargs -r kill -9 2>/dev/null
  done
  sleep 1
}

run() {
  local name="$1"; shift
  clear_ports
  bash tools/cleanroom.sh between          # a killed run must not leave ghosts for this one
  rm -f "$OUTDIR/$name.log"
  printf '%-18s ' "$name"
  local out; out=$(timeout 420 node "test/$name.js" 2>&1)
  printf '%s\n' "$out" > "$OUTDIR/$name.log"
  local f; f=$(echo "$out" | grep -cE '^FAIL|FAILURE|Error:')
  if [ "$f" -gt 0 ]; then
    fails=$((fails + 1))
    echo "FAIL ($f) — $(echo "$out" | grep -E '^FAIL|FAILURE|Error:' | head -1 | cut -c1-90)"
    echo "     full output: $OUTDIR/$name.log"
  else
    echo "ok ($(echo "$out" | grep -cE '^PASS') checks)"
  fi
}

run consentgate
run consent
run pairing
run protocol
run relaytext
run layout
run nowrap
run dropped-offline
run resume
run twotabs
run realtime
if [ "$MODE" != "quick" ]; then run bigfile; fi
run multidevice
run audio
run history
SIZE_MB=104 run bigdrop
run filespersist
run backgroundphone
SIZE_MB=60 run livefile
run samebrowser
run cardfit

printf '%-18s ' "ui-audit"
if node tools/audit.js 2>&1 | grep -q 'NO ISSUES FOUND'; then echo 'ok (4 viewports)'; else echo 'FAIL'; fails=$((fails + 1)); fi

printf '%-18s ' "full-tour"
out=$(timeout 900 node test/fulltour.js 2>&1)
if echo "$out" | grep -q 'FULL TOUR PASSED'; then
  echo "ok ($(echo "$out" | grep -cE '^PASS') checks over the live link)"
else
  echo 'FAIL'; fails=$((fails + 1))
  echo "$out" | grep -E '^FAIL' | head -5 | sed 's/^/                   /'
fi
clear_ports
echo
[ "$fails" -eq 0 ] && echo 'ALL GATES PASSED' || echo "$fails GATE(S) FAILED"
exit "$fails"
