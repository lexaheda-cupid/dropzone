# DropZone — what actually works right now

Live: https://strip-lamb-litigation-maintaining.trycloudflare.com (serving v35)

## Discovery & pairing
- Devices on the same network appear automatically in the orbit, keyed by a stable device id
  (a reconnect never draws the same device twice).
- Cross-network: "Link a device" shows a code + QR; the other device scans or types it, and the
  request arrives as an in-app prompt there.
- Tapping a device in the orbit sends that device an access request. Nothing can be sent until
  the other side approves. Approval is shown on BOTH devices (halo, beam, connected pill).
- Disconnect from either side drops both sides.

## Sending
- Files: click, drag onto the page, or drag straight onto a device.
- Text & links: one box. Links typed or pasted are detected and sent as clickable links, the
  surrounding words go as a note; detected links show as chips before you send.
- Up to 24 MB per file through the encrypted socket path; larger files use the direct WebRTC
  channel when the network allows it.

## Encryption (always on, no plaintext mode)
- ECDH P-256 key agreement per device pair, AES-GCM-256 for the payload.
- Frames: `[1|IV12|metaLen4|meta|ct]` for files, `[2|IV12|ct]` for streamed chunks.
- The server only ever holds ciphertext; it relays base64 sealed frames and parks sealed files.
- A message the server cannot decrypt, a key mismatch, or a missing key results in an honest
  error, never a silent "sent".

## Reliability behaviour
- Direct connection is attempted in parallel; the encrypted socket path carries the payload, so
  sending never waits ~12 s on ICE and never claims delivery it cannot prove.
- The composer is released the moment delivery succeeds; items stay staged if it fails, with a
  reason and a retry.
- File pickup is one-shot: collected once, then deleted from the server.
- Reconnects remap the selected device instead of losing it.

## Test coverage (all green)
`realtime` (18), `consent`, `relaytext`, `filepath`, `fallback`, `drop`, `socketdrop` (9),
`pairing`, `widget` (12), `layout` (113), `contrast`, `protocol`, `restart`.

## Known limits (honest)
- Quick-tunnel hostname is temporary; not production hosting (no accounts, no persistence).
- Files parked for transfer live in memory only.
- Rooms are IP-prefix based, so pairing is what bridges networks.
- Dev-only "Suggest a change" widget is present on the page.
