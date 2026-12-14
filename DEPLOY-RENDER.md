# Deploying DropZone on Render

Short answer: **yes, it works on Render** — it is a plain Node web service on one port, and the
peer-to-peer part does not touch the server. There are three things that behave differently from
the local + Cloudflare setup, listed below. A `render.yaml` blueprint is included.

## Deploy

1. Push this folder (without `node_modules`) to a Git repo.
2. Render → **New → Blueprint** → pick the repo (or **New → Web Service** with the same settings).
3. Settings used:
   - Runtime: **Node**
   - Build: `npm ci`
   - Start: `npm start`  (`node server.js`)
   - Health check path: `/healthz`
4. Render sets `PORT` itself; the server already reads `process.env.PORT` and binds `0.0.0.0`.

Verified locally in the production shape:

```
PORT=8099 HOST=0.0.0.0 NODE_ENV=production node server.js
→ GET /            200
→ GET /healthz     200
→ POST /__notify   404   (dev endpoints correctly disabled)
```

## What differs from the tunnel you are testing on

**1. The in-app "Suggest a change" widget is off.** It is deliberately not mounted when
`NODE_ENV=production`, so strangers cannot edit or drive a public deployment. If you want it on
your own deployed copy for testing, set the env var `DEV_TOOLS=1` in Render (and remove it when
you are done).

**2. The edit queue is ephemeral.** On Render's free plan the disk is wiped on every deploy and
restart, so `data/pairs.json`, `edit-queue/requests.jsonl` and queue screenshots do not survive.
The app itself does not need them — linking codes work without the file — but "remembered" device
pairs and the feedback history reset.

**3. Devices find each other by public IP, so phone + laptop on the same Wi-Fi usually still see
each other** (both leave via one NAT address → same room). If the two devices are on **different
networks** (phone on 4G, laptop on home Wi-Fi), they will not be in the same room: use
**Link a device** with the 6-digit code or the QR link instead. That path works across networks
today.

**4. WebRTC needs a TURN relay on strict networks.** STUN only (the default) fails on some carrier
grade NAT / corporate setups. For a public deployment add a TURN server:

```
TURN_URL=turn:global.turn.twilio.com:3478
TURN_USER=...
TURN_PASS=...
```

The server already feeds those into the ICE server list; without them, transfers on hostile
networks may never start.

**5. Free plan sleeps after ~15 minutes idle.** First visit after a sleep takes a few seconds to
wake. Fine for testing; use a paid instance if you want it always warm.

## Things that are already correct for a hosted deployment

- WebSocket URL is derived from `location.host` and upgrades to `wss:` automatically on HTTPS, so
  `/ws` works behind Render's proxy with no extra config.
- Client file transfer is pure WebRTC data channels — file bytes never pass through Render, so
  plan bandwidth and body limits do not matter for transfers.
- No absolute `localhost` URLs in the shipped client code.
- Only runtime dependencies are `ws` and `qrcode`; `npm ci` is enough.
- `trust proxy` behaviour: the room uses `cf-connecting-ip` → `x-forwarded-for` → socket address,
  so Render's proxy IP is handled correctly.
