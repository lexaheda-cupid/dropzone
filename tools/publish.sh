#!/usr/bin/env bash
# publish.sh — build a clean, public copy of DropZone (no edit widget) and push it to GitHub.
#
#   tools/publish.sh <github-user> <repo> <token-file> [--public|--private] [--force]
#
# What it does differently from just git pushing this folder:
#   * copies the source to a temp dir (node_modules, shots, runtime state excluded)
#   * DROPS the edit widget: public/edit-widget.js, devtools.js, the queue, DEV-WIDGET.md,
#     test/widget.js and every /__ hook in server.js
#   * uses the token from a FILE (never argv, never committed, never echoed)
#   * creates the repo if it does not exist
#
# The working copy in this folder is never modified — the widget keeps running here.
set -euo pipefail

USER_NAME="${1:-}"; REPO="${2:-}"; TOKEN_FILE="${3:-}"
VISIBILITY="private"; FORCE=0; DRY=0
shift 3 2>/dev/null || true
for arg in "$@"; do
  case "$arg" in
    --public) VISIBILITY="public" ;;
    --private) VISIBILITY="private" ;;
    --force) FORCE=1 ;;
    --dry-run) DRY=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [ -z "$USER_NAME" ] || [ -z "$REPO" ] || [ -z "$TOKEN_FILE" ]; then
  echo "usage: tools/publish.sh <github-user> <repo> <token-file> [--public|--private] [--force]" >&2
  exit 2
fi
[ -f "$TOKEN_FILE" ] || { echo "token file not found: $TOKEN_FILE" >&2; exit 2; }
TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
[ -n "$TOKEN" ] || { echo "token file is empty" >&2; exit 2; }

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
echo "== staging a clean copy in $STAGE"

# ---- copy everything that should be published -------------------------------------------
# (tar, not rsync — rsync is not guaranteed on a bare box)
tar -c -C "$SRC" \
  --exclude=./node_modules --exclude=./.git \
  --exclude=./shots --exclude=./shots-new --exclude=./shots-now \
  --exclude=./edit-queue --exclude=./data --exclude=./app.log --exclude=./rt.log \
  --exclude='*.tmp.js' . | tar -x -C "$STAGE"

# ---- strip the edit widget ---------------------------------------------------------------
cd "$STAGE"
rm -f public/edit-widget.js devtools.js DEV-WIDGET.md test/widget.js
rm -f public/index.prev.html public/index.v60.html public/index.html.bak
# the local feedback harness (inbox/listen/watch) belongs to this workspace, not the public repo
rm -rf tools/edit-queue
rm -f tools/inbox.sh tools/listen.py tools/watch.sh shot-convo.js shot-live.js shot-new.js \
      shot-phone.js shot-recv.js shot-widget.js shot.js
python3 - <<'PY'
import re, pathlib
p = pathlib.Path('server.js')
s = p.read_text(encoding='utf-8')

# 1. the dev-tools require / flag block
s = s.replace("""/**
 * Dev-only edit widget backend. Enabled by default outside production:
 *   DEV_TOOLS=1  force on     DEV_TOOLS=0  force off
 * Endpoints are never mounted in production, so a public deployment cannot be
 * edited by strangers.
 */
const DEV_TOOLS = process.env.DEV_TOOLS
  ? process.env.DEV_TOOLS === '1'
  : process.env.NODE_ENV !== 'production';
const devtools = DEV_TOOLS ? require('./devtools') : null;
""", "")

# 2. every /__ and /edit-queue route
# both dev guards, each from its leading comment through its closing brace
s = re.sub(r"[ \t]*// dev endpoints must not fall through[\s\S]*?\n[ \t]*\}\n", "", s)
s = re.sub(r"[ \t]*// edit-widget endpoints[\s\S]*?\n[ \t]*\}\n", "", s)

# ...and put a plain 404 guard in their place, so the dev paths are simply not part of this build
# (without it an unknown POST /__notify would fall through and be answered with the HTML shell)
GUARD = """  // this build has no editing endpoints: keep those paths from falling through to the shell
  if (url.pathname.startsWith('/__') || url.pathname.startsWith('/edit-queue/')) {
    return json(res, 404, { error: 'not found' });
  }

"""
s = s.replace("  /* ---------------- encrypted file fallback", GUARD + "  /* ---------------- encrypted file fallback", 1)

# 3. the widget script injected into served HTML
s, n3 = re.subn(r"[ \t]*// inject the edit widget[\s\S]*?return res\.end\(html\);\n[ \t]*\}\n", "", s)
print('  html-injection block removed:', n3)

# 4. devTools in /healthz
s = s.replace("{ ok: true, peers: clients.size, pairs: pairs.size, devTools: DEV_TOOLS }",
              "{ ok: true, peers: clients.size, pairs: pairs.size }")

p.write_text(s, encoding='utf-8')
print('server.js stripped; leftover devtools refs:', len(re.findall(r'devtools|DEV_TOOLS|__notify|edit-queue', s)))
PY

# 5. the widget's CSS (only used by the widget overlay)
python3 - <<'PY'
import pathlib, re
p = pathlib.Path('public/design.css')
s = p.read_text(encoding='utf-8')
# drop any block that targets the widget only
out = re.sub(r"/\*[^*]*widget[^*]*\*/\n(?:[^\n]*\n)*?(?=\n/\*|\Z)", "", s, flags=re.I)
if len(out) > 1000:
    p.write_text(out, encoding='utf-8')
print('design.css lines:', len(p.read_text(encoding='utf-8').splitlines()))
PY

echo "== install dependencies for the boot check"
npm ci --omit=dev --silent >/dev/null 2>&1 || npm install --omit=dev --silent >/dev/null 2>&1 || {
  echo "!! could not install ws + qrcode" >&2; exit 1; }

echo "== syntax check"
node --check server.js

echo "== boot check (production shape)"
PORT=8123 HOST=127.0.0.1 NODE_ENV=production node server.js > /tmp/publish-boot.log 2>&1 &
BOOT_PID=$!
for i in $(seq 1 40); do
  sleep 0.25
  if curl -fsS -m 2 "http://127.0.0.1:8123/healthz" >/dev/null 2>&1; then break; fi
done
HEALTH="$(curl -fsS -m 3 "http://127.0.0.1:8123/healthz" || echo FAILED)"
PAGE="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "http://127.0.0.1:8123/")"
WIDGET="$( (curl -s -m 3 "http://127.0.0.1:8123/" || true) | grep -c 'edit-widget' || true)"
EDITS="$(curl -s -m 3 -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:8123/__notify" -H 'content-type: application/json' -d '{"status":"x","message":"y"}')"
EDITS="${EDITS:-000}"
kill $BOOT_PID 2>/dev/null || true
echo "   healthz: $HEALTH"
echo "   page:    $PAGE"
echo "   widget script in page: $WIDGET (must be 0)"
echo "   POST /__notify: $EDITS (must be 404)"
# (pipefail + set -e: a grep with no hits returns 1, which would abort the script silently)
LEFTOVER="$( (grep -rn 'devtools\|DEV_TOOLS\|edit-widget\|edit-queue/shots\|__notify' \
  server.js public/app.js public/index.html 2>/dev/null || true) | wc -l | tr -d ' ')"
echo "   leftover dev references: $LEFTOVER (must be 0)"
if [ "$WIDGET" != "0" ] || [ "$EDITS" != "404" ] || [ "$PAGE" != "200" ] || [ "$LEFTOVER" != "0" ]; then
  echo "!! the clean copy still exposes the widget — aborting before push" >&2
  exit 1
fi

# the boot check needed node_modules; the published repo must not carry it
rm -rf node_modules

# ---- git ---------------------------------------------------------------------------------
echo "== git init + commit"
git init -q -b main
git -c user.name="DropZone" -c user.email="dropzone@users.noreply.github.com" add -A
git -c user.name="DropZone" -c user.email="dropzone@users.noreply.github.com" \
  commit -q -m "DropZone: peer-to-peer file, link and text sharing

Devices on the same network discover each other automatically over WebRTC;
files transfer browser-to-browser and links/text ride along in the same send.
Signalling server keeps no message contents and never sees file bytes.

Deploy: Node web service, build 'npm ci', start 'npm start', health check /healthz.
See DEPLOY-RENDER.md and TURN.md."

echo "== $(git ls-files | wc -l | tr -d ' ') files in the commit"
if [ "$DRY" = "1" ]; then
  echo "== --dry-run: nothing was pushed. Files that would go up:"
  git ls-files | sed 's/^/   /'
  exit 0
fi

echo "== create the repo if needed"
CREATE_CODE="$(curl -s -o /tmp/gh-create.json -w '%{http_code}' \
  -X POST https://api.github.com/user/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/vnd.github+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  -d "{\"name\":\"$REPO\",\"private\":$([ "$VISIBILITY" = private ] && echo true || echo false),\"description\":\"Peer-to-peer file, link and text sharing (WebRTC)\",\"has_issues\":true,\"has_wiki\":false}" 2>/dev/null || echo 000)"
case "$CREATE_CODE" in
  201) echo "   created $VISIBILITY repo $USER_NAME/$REPO" ;;
  422) echo "   repo already exists — pushing into it" ;;
  401) echo "!! GitHub rejected the token (401). Expired or wrong scope: needs 'repo' (classic) or Contents+Administration read/write (fine-grained)." >&2; exit 1 ;;
  *) echo "!! could not create repo (HTTP $CREATE_CODE):"; head -c 400 /tmp/gh-create.json; echo; exit 1 ;;
esac

REMOTE="https://x-access-token:${TOKEN}@github.com/${USER_NAME}/${REPO}.git"
echo "== push"
PUSH_ARGS=""
[ "$FORCE" = "1" ] && PUSH_ARGS="--force"
git remote add origin "$REMOTE"
git ${PUSH_ARGS:-} push -q -u origin main 2>/tmp/push.err || {
  echo "!! push failed:"; sed -E 's#https://[^@]*@#https://***@#g' /tmp/push.err; exit 1;
}

# never leave the token in the staging clone's config
git remote remove origin
echo
echo "DONE → https://github.com/$USER_NAME/$REPO"
echo "Files published: $(git ls-files | wc -l) · widget present: no"
