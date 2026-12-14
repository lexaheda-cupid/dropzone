#!/usr/bin/env bash
# One pass of the agent loop: show the link, report anything NEW, and say whether the
# tunnel is still alive. Prints nothing else, so it is safe to call on every wake.
#
#   tools/inbox.sh          # check only
#
# Exit codes: 0 = nothing new, 10 = new requests waiting, 20 = tunnel/app down.
set -u
cd "$(dirname "$0")/.." || exit 1

URL="$(cat /home/user/tunnel/url.txt 2>/dev/null || echo '')"
echo "LINK   ${URL:-<none>}"

APP=$(curl -s -m 6 -o /dev/null -w '%{http_code}' http://localhost:3000/healthz || echo 000)
echo "APP    ${APP}"

if [ -n "$URL" ]; then
  PUB=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$URL/healthz" || echo 000)
  echo "TUNNEL ${PUB}"
else
  PUB=000
fi

STATUS=$(curl -s -m 10 http://localhost:3000/__edit/status || echo '{}')
NEW=$(printf '%s' "$STATUS" | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print(0); raise SystemExit
items = [i for i in d.get("items", []) if not i.get("handled")]
print(len(items))
for i in items:
    print("NEW    " + i["id"] + " | " + i["text"].replace("\n", " "))
    if i.get("element"):
        print("       element: " + str(i["element"].get("selector")))
    for s in i.get("shots") or []:
        print("       shot: " + s)
' 2>/dev/null)
COUNT=$(printf '%s' "$NEW" | head -1)
printf '%s' "$NEW" | tail -n +2

echo "PENDING ${COUNT:-0}"
if [ "${COUNT:-0}" -gt 0 ] 2>/dev/null; then exit 10; fi
[ "$APP" = "200" ] && [ "$PUB" = "200" ] || exit 20
exit 0
