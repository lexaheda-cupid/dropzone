# The edit widget (dev only)

A floating **"Suggest a change"** button is injected into every page served by
`server.js` **when dev tools are on**. Point at an element, describe the change in plain
words, attach a screenshot, and it lands in a queue this agent can read and act on —
then the page reloads itself when the fix ships.

Built from the `edit-widget-kit` archive (verified with `sha256sum -c` before extracting).

## On / off

| How | Effect |
|---|---|
| default (`NODE_ENV` unset or not `production`) | **on** |
| `DEV_TOOLS=1 npm start` | forced on |
| `DEV_TOOLS=0 npm start` | forced off |
| `NODE_ENV=production npm start` | off — the endpoints are **not mounted at all** |

`/healthz` reports it: `{"ok":true,…,"devTools":true}`.

The widget never ships to production because the routes are not registered and the
`<script>` tag is not injected. There is no runtime flag a visitor can flip.

## Files

| path | role |
|---|---|
| `public/edit-widget.js` | the whole front end (shadow DOM, no deps) |
| `devtools.js` | Node implementation of the 4 endpoints + screenshot storage |
| `ewctl.py` | the agent-side CLI (watch / handled / done / note / options / bump) |
| `edit-queue/` | the queue: `requests.jsonl`, `handled.json`, `agent-status.json`, `agent-notes.jsonl`, `build.txt`, `shots/` |

`devtools.js` writes exactly the layout the reference Python server uses, so `ewctl.py`
works unmodified.

## How you change the site by prompt

1. Open the site, click **Suggest a change** (bottom right).
2. Type what you want, e.g. *"make the devices ring larger and names brighter"*.
   Optionally click the element you mean — the widget attaches its CSS selector and text.
   Optionally paste a screenshot (⌘V / Ctrl+V) — up to 6.
3. Send. Then just tell me in chat — or I catch it with:

```bash
./ewctl.py watch 120          # blocks up to 2 min, prints NEW REQUEST … or IDLE
./ewctl.py show <id>          # full record: text, selector, viewport, screenshot paths
./ewctl.py working "on it"    # banner appears inside your page
./ewctl.py options "Which section?" "The cards" "The headline"   # ask me back, tappable
./ewctl.py handled <id>       # clears the badge
./ewctl.py done "ring is bigger now"
./ewctl.py bump               # every open page reloads itself in ~1s
```

`EDIT_WIDGET_PORT` defaults to `3000` (our app). `EDIT_WIDGET_QUEUE` overrides the
queue location.

## Endpoint contract (implemented in `devtools.js`)

| Method + path | Request | Response |
|---|---|---|
| `POST /__edit` | `{text, shots:[{name,dataUrl}], element:{selector,text,rect}, url, viewport}` | `{ok:true, id, shots}` |
| `GET /__edit/status` | — | `{count, items:[{id,text,at,shots,element,url,viewport,handled}]}` |
| `GET /__notes` | — | `{items:[{id,text,kind,options,resolved,at}]}` |
| `GET /__agent` | — | `{status,message,at,build}` |
| `POST /__bump` | `{build}` | `{ok:true, build}` |
| `POST /__notify` | `{status,message}` | `{ok:true}` |
| `GET /edit-queue/shots/<file>` | — | the screenshot, so the agent can look at it |

## Verified

```
GET  /                     -> page contains EDIT_WIDGET config + /edit-widget.js
GET  /edit-widget.js       -> 200
GET  /__agent              -> {"ok":true,"status":"idle","build":"dev-1"}
POST /__edit               -> {"ok":true,"id":"20261202-114122-1c56","shots":["/edit-queue/shots/…png"]}
GET  /edit-queue/shots/…   -> 200 (screenshot retrievable)
./ewctl.py watch 6         -> NEW REQUEST 20261202-114122-1c56 | make the orbit ring bigger
                              SHOT: /edit-queue/shots/…png   ELEMENT: #stage
./ewctl.py working "…"     -> banner: {"status":"working","message":"on the ring size"}
./ewctl.py options …       -> {"items":[{"id":1,"text":"Which ring?","options":["bigger","smaller"]…}]}
./ewctl.py handled <id>    -> status now reports "handled": true
./ewctl.py done "…"        -> {"status":"done","message":"ring is bigger now"}
./ewctl.py bump            -> build stamp changes, open pages reload
```

## Safety notes

- **No authentication** — by design, like the original kit. That is why the endpoints are
  disabled in production and why the tunnel is a dev sandbox only. Do not enable
  `DEV_TOOLS=1` on a link you share widely.
- Screenshots are only what the user attaches; nothing is captured in the background.
- Payload cap is 24 MB per request, max 6 screenshots, so a stray paste cannot fill the disk.
- The queue is append-only (`requests.jsonl`), so reading it while the site runs is safe.
