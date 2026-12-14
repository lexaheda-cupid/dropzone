#!/usr/bin/env python3
"""
listen.py — sit on the queue with ZERO polling interval.

The app's dev server holds a long-poll open (`GET /__edit/wait`). The moment a note is
filed, that request answers, the note is claimed, and the in-app status flips to
"working" in the same round-trip. So the agent starts fixing immediately instead of
discovering the note up to a poll-interval later.

  tools/listen.py                 # block until a note arrives, print it, exit 0
  tools/listen.py --timeout 900   # give up after 15 minutes, exit 3
  tools/listen.py --no-claim      # look without flipping the in-app status

Exit codes: 0 = notes printed, 3 = timed out (nothing arrived), 2 = app unreachable.
"""
import json
import os
import sys
import urllib.request

PORT = os.environ.get("EDIT_WIDGET_PORT", "3000")
BASE = "http://localhost:%s" % PORT


def edit_token():
    """The feedback channel is token-gated so strangers cannot post into the queue.
    The token is inlined into the served page; read it from there (localhost only)."""
    if os.environ.get("EDIT_TOKEN"):
        return os.environ["EDIT_TOKEN"]
    try:
        with urllib.request.urlopen(BASE + "/", timeout=10) as r:
            html = r.read().decode("utf-8", "ignore")
        import re
        m = re.search(r'token:\s*"([a-f0-9]+)"', html)
        if m:
            return m.group(1)
    except Exception:
        pass
    return os.environ.get("EDIT_TOKEN", "")


TOKEN = None


def call(path, data=None, timeout=30):
    global TOKEN
    if TOKEN is None:
        TOKEN = edit_token()
    headers = {"X-Edit-Token": TOKEN or ""}
    req = urllib.request.Request(BASE + path, headers=headers, method="GET")
    if data is not None:
        req = urllib.request.Request(
            BASE + path,
            data=json.dumps(data).encode(),
            headers={"content-type": "application/json", "X-Edit-Token": TOKEN or ""},
            method="POST",
        )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or "{}")


def main(argv):
    timeout = 900
    claim = True
    for i, a in enumerate(argv):
        if a == "--timeout" and i + 1 < len(argv):
            timeout = int(argv[i + 1])
        if a == "--no-claim":
            claim = False

    url = "/__edit/wait?timeout=%d&claim=%d" % (timeout, 1 if claim else 0)
    try:
        # the HTTP timeout must outlive the server-side long-poll
        res = call(url, timeout=timeout + 20)
    except Exception as exc:  # noqa: BLE001
        print("APP_UNREACHABLE %s" % exc)
        return 2

    items = res.get("items") or []
    if not items:
        print("NO_NOTES after %ss (reason=%s)" % (timeout, res.get("reason", "?")))
        return 3

    delta = "%.2fs" % res["waited"] if isinstance(res.get("waited"), (int, float)) else "immediate"
    print("GOT %d note(s) [%s]%s" % (len(items), delta,
                                     " — app status set to working" if claim else ""))
    for it in items:
        print("----")
        print("id:      %s" % it.get("id"))
        print("at:      %s" % it.get("at"))
        print("text:    %s" % (it.get("text") or "").replace("\n", "\n         "))
        if it.get("url"):
            print("page:    %s" % it["url"])
        if it.get("viewport"):
            print("viewport:%s x %s" % (it["viewport"].get("w"), it["viewport"].get("h")))
        el = it.get("element")
        if el:
            bits = [el.get("selector"), el.get("tag"), (el.get("text") or "")[:60]]
            print("element: %s" % " | ".join(b for b in bits if b))
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        for s in it.get("shots") or []:
            # the queue stores a public URL path (/edit-queue/shots/x.png); resolve it on disk
            disk = os.path.join(root, s.lstrip("/"))
            print("shot:    %s%s" % (s, "" if os.path.exists(disk) else "   (NOT ON DISK: %s)" % disk))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
