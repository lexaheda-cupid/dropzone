# Traffic capacity: current status and next steps

## Current behavior

- One Node.js process owns WebSocket presence, rooms, pairing approvals, and in-flight drop metadata. These maps are process-local; this is not a multi-instance deployment.
- File content is encrypted in the browser. WebRTC is the normal device-to-device path. If that is unavailable, encrypted slices are relayed over WebSocket and a temporary ciphertext spool can support pickup/resume.
- A receiver-driven flow-control window bounds parked-file delivery. Live sends now cap unacknowledged bytes at 2 MiB per transfer; that is a first guard against excessive per-socket buffering, not proof of a specific transfer rate.
- A configurable WebSocket connection ceiling now defaults to 500 (`MAX_WS_CONNECTIONS`). Connections above the ceiling receive a retry-later close. Raising it should follow a new load test.
- Per-drop temporary storage has a configured ceiling (default 500 MiB) and a 10-minute pickup window. This is **not** a global reservation/quota, so many simultaneous uploads can still pressure disk.

## Measurement already run

`node tools/loadtest-ws.js 100` connected 100 local WebSocket clients, completed 100 normal `hello` handshakes, and observed zero failures in about 1.24 seconds. This is an idle/presence signaling probe only: it sent no file bytes, did not traverse Cloudflare, and does not establish capacity for 100 concurrent uploads or a sustained 100-user session.

Run it again with `node tools/loadtest-ws.js 100` (or a smaller/larger count up to 500). The script labels its result clearly and closes the test clients.

## Before promising “huge traffic”

1. Define the target: concurrent open sessions, active pairs, and simultaneous file transfers (including file size and expected network rate).
2. Load-test through the public Cloudflare route with realistic browsers, not only local sockets; include connection churn and 100 concurrent large transfers at staged counts.
3. Measure server CPU, heap/RSS, network, disk throughput/free space, WebSocket buffered bytes, transfer completion rate, and error rate.
4. Add global and per-sender active-transfer limits plus atomic disk-space reservations/quotas; return a clear retry/queue state rather than letting a busy host run out of space.
5. For horizontal scale, move presence/pair state to a shared pub/sub layer, move spool files to shared object storage, and add load balancing/health checks. Do not simply run multiple copies of this current server: its process-local state will split rooms and approvals.
6. Deploy behind a stable named Cloudflare Tunnel or production domain, with monitoring, abuse controls, and a tested recovery policy. Quick tunnels are for development and can expire.

Until those stages are completed and measured, the honest claim is: 100 idle local WebSocket sessions passed one short probe; concurrent large-file capacity remains unmeasured and is not guaranteed.
