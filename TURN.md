# TURN: when you need it, and the exact values

## Do you need it?

| Situation | Works without TURN? |
|---|---|
| Phone + laptop on the **same Wi-Fi**, local dev or the tunnel | Yes — STUN is enough |
| Two devices on **different home networks** | Usually yes, sometimes no (symmetric NAT) |
| Phone on **mobile data** (Jio/Airtel/Vi) linking to a laptop | **No** — carrier-grade NAT needs a relay |
| Corporate / school / hotel Wi-Fi that **blocks UDP** | **No** — needs `turns:` on port 443 |

So: for your current phone-on-the-same-Wi-Fi testing you can leave it unset. For a public Render
deployment, set it.

## The three variables

```
TURN_URL   one or more URIs, comma separated
TURN_USER  username
TURN_PASS  password
```

`TURN_URL` forms you will see:

```
turn:host:3478?transport=udp          # normal case, fastest
turn:host:3478?transport=tcp          # networks that drop UDP but allow TCP
turns:host:443?transport=tcp          # firewalls that only allow 443 — the "just make it work" one
```

Put several in one value, separated by commas — the browser tries them in order:

```
TURN_URL = turn:relay.example.com:3478?transport=udp,turn:relay.example.com:3478?transport=tcp,turns:relay.example.com:443?transport=tcp
```

There is also an optional **`TURN_SECRET`**: if your relay uses a coturn-style shared secret
(`static-auth-secret`), set only that instead of `TURN_USER` / `TURN_PASS`. The server then mints a
short-lived username (`<expiry-timestamp>`) and an HMAC-SHA1 credential per handshake, so no
permanent password ever reaches the browser. `TURN_TTL` controls the lifetime, default 86400 s.

Where to put them: locally in the environment before `npm start`, on Render in
**Environment → Add Environment Variable**. Nothing else to change — the client already asks the
server for its ICE list on connect.

## Which provider

Free tiers move around, so check the current numbers before you commit:

- **Metered / Open Relay** — the usual starting point. Free allowance is small (the 20 GB figure
  needs a card on file; 500 MB without one), and the credentials are handed out by a REST fetch
  rather than being fixed strings.
- **ExpressTURN** — advertises 1000 GB/month free, TCP + UDP on 3478 plus 80/443, which covers the
  "blocked everything except 443" case. Fixed server / username / password, so it drops straight
  into the three env vars above. (Confirmed on their own site; re-check the allowance when you sign up.)
- **Cloudflare Realtime TURN** — 1000 GB/month free shared with their SFU, then $0.05/GB.
  Designed for short-lived credentials minted from an API key, so it needs a small mint endpoint
  rather than three static values.
- **Self-hosted coturn** — free but you own the box and the bandwidth; use `TURN_SECRET` with it.

Rule of thumb for testing this app: ExpressTURN or Metered free tier, put the TCP/443 URI in the
list, and you are done. Nothing to change in code.

## Verify it worked

1. Start with the env vars set and open the app; both devices link as usual.
2. In the deploying server's log you should see the ICE list being served on handshake.
3. On the browser side, `chrome://webrtc-internals` → the peer connection → look for candidate
   pairs whose type is `relay`. If a pair is `relay`, the transfer is going through TURN.
4. Cut the phone to mobile data and send a file — if it lands, TURN is doing its job.

## Cost note for file sharing

TURN relays the bytes, so the allowance is consumed by file size × 2 (in and out). A 100 MB file
sent over relay costs ~200 MB of the allowance. Files that connect peer-to-peer directly cost
nothing. That is also why the app prefers direct candidates and only falls back to relay.
