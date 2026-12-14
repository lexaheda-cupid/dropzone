# DropZone — Send text, links & files between devices

DropZone is a browser-based sharing app for moving **text, URLs, photos and files** between phones, tablets and computers. Open it on both devices, choose a nearby device or pair with a short code, add what you want to send, and transfer—no app installation required. Files use a direct browser-to-browser connection when available; connection setup uses a lightweight signalling server.

```
dropzone/
├── server.js            # signalling + static hosting (~250 lines, no framework)
├── public/
│   ├── index.html       # UI (inline CSS, no build step)
│   └── app.js           # discovery, WebRTC, sending/receiving, UI
└── test/
    ├── protocol.js      # server protocol + real WebRTC round-trip (passing)
    └── e2e.js           # two-browser UI test (needs a browser with system libs)
```

## Run it

```bash
cd dropzone
npm install          # only dependency: ws
npm start            # http://localhost:3000
```

Open the page on a laptop and a phone on the **same Wi-Fi**; each device appears in the other's list within a second.

Optional TURN relay for strict networks (needed on some mobile carriers/offices):

```bash
TURN_URL="turn:turn.example.com:3478" TURN_USER=u TURN_PASS=p npm start
```

## How it works

**1. Discovery (server-assisted).** The browser opens a WebSocket to `/ws` and sends
`{type:'hello', name, platform}`. The server puts it in a room derived from a hash of the
client IP prefix (`/24` for IPv4, `/64` for IPv6), so "same network" ≈ "same room" without
the server storing raw IPs. It replies with `welcome` (your id + ICE servers), then
`peers` / `peer-joined` / `peer-left` events.

**2. Connection (WebRTC).** The sender creates an `RTCPeerConnection` + data channel, sends an
SDP offer via the server, the receiver answers, and ICE candidates are relayed both ways.
After that the two browsers talk **directly**; the server is out of the loop.

**3. Payload (one channel, three types).** Immediately after the channel opens the sender
ships a manifest:

```json
{ "t": "manifest", "items": [
  { "kind": "file", "name": "report.pdf", "size": 812344, "mime": "application/pdf" },
  { "kind": "link", "url": "https://example.com/spec" },
  { "kind": "text", "text": "wifi: hunter2 / rack 4, port 12" }
] }
```

Files then stream as `file-start` → raw 64 KiB `ArrayBuffer` chunks → `file-end`, with
back-pressure from `dc.bufferedAmount` (8 MB high-water mark). Links and text are already
handled at manifest time, so they appear instantly while a big file is still moving.

**4. Fallback (relay).** If ICE fails (symmetric NAT, corporate firewall), links and text —
which are tiny — are sent through the signalling server instead, capped at 2 000 / 4 000
characters and shown with a **"via relay"** badge. Files never use the relay; they fail with
a clear message rather than silently pushing gigabytes through your server.

## What links/text add over files-only

| | Files | Links | Text |
|---|---|---|---|
| Transport | WebRTC chunks | WebRTC (manifest) | WebRTC (manifest) |
| Fallback when P2P blocked | none | relay ✓ | relay ✓ |
| Auto-detect on paste | images → files | URL → link tab | anything else → text tab |
| Receiver UX | download button + image preview | clickable anchor + Copy | preview + Copy + download .txt |
| Server ever sees it | never | only if relayed | only if relayed |

Nice touches: paste anywhere (`Ctrl+V`) to send a screenshot, URL or text; multi-link paste
(one per line, deduped); text over 2 000 chars becomes a `.txt` file instead of a preview;
rename yourself; live room-size hint; per-item progress bars; toast on receipt.

## Verified

`node test/protocol.js` (all passing, against the running server):

```
PASS both clients received an id from the server
PASS ids are unique
PASS same-IP clients land in the same room (B sees A)
PASS later joiners are announced with peer-joined
PASS rename propagates to room
PASS WebRTC data channel opened through server-only signalling
PASS byte count matches (1060921)
PASS payload is byte-identical after round-trip
PASS link relayed intact (direct path bypassed)
PASS text relayed intact
PASS unknown/foreign peer ids are rejected
```

`test/e2e.js` is the two-browser UI test (Playwright); it needs libnss3 etc., which this
sandbox cannot install without root — run it on your machine with
`npx playwright install chromium && node test/e2e.js`.

## Limits & things to harden before real use

- **IP-prefix rooms are a coarse grouping.** Anyone behind the same carrier NAT or office
  gateway can land in your room. Add a **6-digit pairing code** (or QR) like ShareDrop does
  before exposing this publicly — the server already has ids and rooms, so it's ~40 lines.
- **No authentication or rate limiting.** Put it behind a reverse proxy with limits, and cap
  room size (`crowded` flag) to stop abuse.
- **Signalling messages aren't authenticated.** Worth binding an ephemeral token to the
  session if you deploy publicly.
- **WebRTC needs HTTPS in production** for the Clipboard API and to avoid mixed-content
  blocks; localhost is exempt.
- **No resumable transfers.** A closed tab loses the transfer (ShareDrop added resume
  rounds; that's the next chunk of work: an ack per N chunks and a `resume` message with
  the byte offset).
- **No persistence.** Refreshing loses the stream; add IndexedDB if you want a history.
