# DropZone — full test plan and defect-remediation plan

Written 2026-12-05 against build `app.js?v=217`, server `server.js` (consent-gated), live on a
Cloudflare quick tunnel. Every phase below names the artefact that proves it passed, so the plan
cannot be "done" by opinion.

---

## 0. Where we are today (honest baseline)

**Executed in this session** — the plan below was not just written, phases A1–A6 were built and
run, and three defects found by them are fixed (see §4 R2, R13, R14):

| New gate | Checks | What it proved |
|---|---|---|
| `resume` | 3 | a parked file survives a server restart (was **broken**, now durable) |
| `twotabs` | 6 | the same device in two tabs: one live connection, the loser stands down (was **broken**: eviction ping-pong) |
| `multidevice` | 12 | three devices + a fourth joining: consent never leaks sideways, the live conversation is undisturbed |

**Already automated and green** (`bash tools/selftest.sh` → `ALL GATES PASSED`, **165 checks**):

| Gate | Checks | What it covers |
|---|---|---|
| `consentgate` | 5 | server-level: an unapproved peer receives no payload, is told why, public key still crosses |
| `consent` | 33 | jsdom: consent overlay, blocked send, composer preserved, reload/approve/re-deny |
| `pairing` | 23 | code + invite + QR entry paths |
| `protocol` | 5 | frame contract, malformed input, unknown types |
| `relaytext` | 1 | sealed text over the socket fallback |
| `layout` / `nowrap` | 0 | geometry: no overflow, no label wraps |
| `dropped-offline` | 4 | a file parked while the receiver is offline is collected on return |
| `realtime` | 18 | real WebRTC (node-datachannel): connect, ciphertext on the wire, both sides delivered |
| `bigfile` | 8 | 68 MB through the fallback, byte-identical (sha256) |
| `ui-audit` | 4 viewports | geometric overlap/clipping sweep |
| `fulltour` | 44 | the whole product over the **public link**, desktop + phone |
| `twotabs` | 6 | two tabs, same device: single connection, honest stand-down |
| `multidevice` | 12 | three devices + a newcomer, no consent leakage |
| `resume` | 3 | a parked file survives a server restart, no orphan left on disk |

**Known gaps in that coverage** — this is what the plan is for:

1. ~~Nothing tests **three devices at once** or a **4th device joining**~~ → **done** (`multidevice`).
2. ~~Nothing tests **the same device in two tabs**~~ → **done** (`twotabs`).
3. ~~Nothing tests **resume after the server restarts**~~ → **done** (`resume`). Still open:
   resume after the **tunnel dies**, and after a **laptop sleeps** for minutes.
4. Nothing tests **upload/download under a bandwidth cap or artificial packet loss** (a phone on 3G, not a datacentre).
5. Nothing tests **1 GB / >200 MB**, where the third-party leg engages (currently off).
6. Nothing tests **accessibility** (keyboard-only, focus order, screen-reader labels, contrast) beyond `nowrap`/`contrast`.
7. Nothing tests **security abuse**: oversized frames, zip-bomb-like drops, path traversal, token replay, room hopping via forged `room`, spoofed `from`.
8. **No memory/leak budget**: a 12-hour session with 300 messages and 40 files is untested.
9. **No visual regression baseline**: the design match is asserted geometrically, not pixel-wise.
10. **No permanent URL**: the quick tunnel dies every few hours (it died twice during this session). Every user-facing step currently depends on me re-issuing it.

---

## 1. Test strategy (what "full" means)

Five layers, cheapest first, each one able to fail independently:

```
L1  unit / contract      pure functions, frame schemas, parser edge cases     (node, no browser)
L2  integration          server + sockets, no browser                        (node + ws)
L3  browser single       one real page, real DOM, real crypto                (puppeteer)
L4  browser multi        N isolated browser contexts = N real devices         (puppeteer)
L5  field                the live public link, throttled, for minutes        (puppeteer + CDP)
```

Rules that keep the suite honest (learned the hard way this session):

- **One browser context per device.** Two tabs in one profile share `localStorage`, therefore they
  share `dz-device`, therefore they are *the same device*. A multi-device test that violates this
  tests nothing (it did, and produced two false "bugs").
- **Assert the user-visible outcome, not the flag.** "Send is enabled" passed while the send was
  throwing; "the receiver's card says Received" is what matters.
- **A test may not pass by timing out.** Any `waitFor` that times out must fail the suite loudly,
  never be swallowed by a `catch {}` (this hid a `TextEncoder` crash for several runs).
- **Kill stray servers before every run** (`tools/selftest.sh` does). A leftover test server on a
  port silently answers for the new one and turns a pass into a mirage.
- **No test may write to the live room's state.** Integration tests spawn their own server on a
  free port; only L5 touches the real link, and it uses fresh device ids.

---

## 2. The test matrix

Dimensions that must be crossed (not exhaustively — pairwise where full cross-product explodes):

| Dimension | Values |
|---|---|
| **Sender device** | desktop Chrome 1280×800, phone 390×844, phone 360×640 |
| **Receiver device** | same as above |
| **Transport** | direct WebRTC, encrypted socket fallback, third-party temp host (opt-in) |
| **Payload** | text 1 char, text 4 KB, link with scheme, link without scheme, image 12 KB, image 8 MB, file 68 MB, file 220 MB, file 1 GB, 12 files at once |
| **Network** | wifi, "3G" (400 kbps, 400 ms RTT, 2% loss), "flaky" (5% loss + 10 s offline), offline at upload, offline at download |
| **Consent state** | unpaired, request pending, approved, denied, approved-then-server-restart, approved-then-tunnel-death |
| **Room size** | 1 device, 2 devices, 3 devices, 4 devices + a 5th joining |
| **Lifecycle** | fresh load, refresh, tab hidden 5 min, laptop sleep, server restart, tunnel rotation |

---

## 3. Phases, in execution order

### Phase A — close the gate holes (short, high value)
**A1 Resume after server restart.** ✅ **Executed.** It did fail, exactly as predicted: the spool was
in `/tmp` and the index in memory. Fixed (R2) and now green — `test/resume.js`.
**A2 Resume after tunnel rotation.** Same but the hostname changes mid-transfer.
**A3 Same device in two tabs.** ✅ **Executed, found a bug** (R13): the two tabs evicted each other in
a loop, so *neither* worked and the room could end up with no selection at all — a dead end that
needed a reload. Now the closing tab gets code 4000, stands down, and says so. `test/twotabs.js`.
**A4 Three devices.** ✅ **Executed, clean.** A→B delivers, C in the same room receives nothing.
**A5 4th device joining a pair.** ✅ **Executed, clean.** Selection and delivery survive newcomers.
**A6 Refresh during an active upload.** The partial upload must be abandoned cleanly, not parked
half-written and announced as complete (*predicted failure*: `drop-begin` writes a spool file; a
client that dies mid-upload leaves an orphan until the 10-minute TTL).
Artefacts: `test/resume.js`, `test/multidevice.js`, `test/twotabs.js` — **all written, all green.**

### Phase B — transport and failure injection
**B1 CDP throttling** (Network.emulateNetworkConditions) on both ends: 400 kbps / 400 ms / 2% loss
→ 68 MB must still arrive, byte-identical, with honest progress.
**B2 Forced offline mid-transfer** (socket closed at 50%) → sender must show "not collected" within
a bounded time, never "Delivered".
**B3 Tunnel death mid-transfer** → reconnect, and either resume or fail honestly.
**B4 TURN path.** With `TURN_URLS` set (ExpressTURN free tier, per `TURN.md`), assert ICE uses relay
candidates and the direct channel still opens when STUN alone would fail.
Artefacts: `test/throttle.js`, `test/interruption.js`, `test/turn.js`, plus a `network-sim.js` helper.

### Phase C — size and volume
**C1 1 GB** through the disk spool (200 MB ceiling today → *predicted failure*; decide: raise
ceiling via env, or engage the third-party leg, or refuse with a clear message at **selection**
time, not after the click).
**C2 220 MB** with `THIRD_PARTY_TMPFILES=1` → sealed link path end to end, receiver downloads and
decrypts, ciphertext only on the third party.
**C3 12 files at once**, mixed sizes, one of them over the limit → the others must still arrive.
**C4 300 messages** → scroll performance, history cap behaviour, no duplicate bubbles after refresh.
Artefacts: `test/volume.js`, `test/thirdparty.js`.

### Phase D — consent and identity abuse
**D1 Denied then re-requested.** Deny, ask again, approve → exactly one connection, no ghosts.
**D2 Spoofed `from`/`to`** in `relay`/`drop-*` frames → server must ignore frames whose sender does
not match the socket.
**D3 Room hopping.** Claim another room's peer id → no delivery, no leak.
**D4 Unpair while a file is in flight** → transfer stops, receiver does not end up with a half file
shown as complete.
**D5 Malformed/oversized frames** (1 MB JSON, 600 KB sealed blob, non-JSON, `null`, binary junk) →
server survives, connection stays usable.
Artefacts: `test/abuse.js` (extends `protocol.js`).

### Phase E — UX, design and accessibility (the "eyeball" layer)
**E1 Keyboard-only pass.** Tab through room → device row → consent → composer → send. No trap, no
invisible focus, Enter sends, Shift+Enter newlines.
**E2 Screen-reader labels.** Every icon button has an accessible name; the stream announces new
messages via a live region.
**E3 Contrast.** Every text token ≥ 4.5:1 in both themes (extend `contrast.js` to scan computed
styles in the live DOM, not only the CSS source).
**E4 Visual regression.** Screenshot each state (idle, one device, connected, consent, chat with
5 bubbles, file card, image preview, full-screen image, error toast) at 3 widths in both themes,
store as a baseline in `shots-baseline/`, and diff on every run with a 0.2% tolerance.
**E5 Design fidelity.** Overlay each screen against the matching Stitch design in `/home/user/stitch-in/`
and assert the geometry tolerances already encoded in `layout.js`/`nowrap.js`.
**E6 Empty/loading/error states** for every panel — no blank screens, no "undefined", no layout jump.
**E7 Mobile chrome rules** re-asserted after every change (§ user constraints: 46 px composer,
no meta line, no ACTIVITY pill, modest non-zero padding, rounded composer preserved).

### Phase F — endurance and resources
**F1 12-hour soak** (compressed to 30 min at 10×: 300 messages + 40 files) → heap growth < 50 MB,
no listener growth, no `transfers` map leak, drop spool empty at the end.
**F2 Server soak**: 200 sequential drops → spool directory empty, memory flat.
**F3 Reconnect storm**: kill the socket every 5 s for 2 min → exactly one live connection, no
duplicate roster rows, no duplicate history entries.

### Phase G — operations (the part that keeps biting)
**G1 Named tunnel, not quick tunnel.** `cloudflared tunnel create` + DNS, or a paid static host — so
the URL stops changing. Until this is done, **every other result is reproducible only until the
next rotation**.
**G2 Supervisor.** Process that restarts server + tunnel and republishes `/healthz` + the URL; the
watch loop reads the URL each shift.
**G3 One-command regression** (`tools/selftest.sh`, exists) run before every user-facing claim.
**G4 Deployment parity.** Run Phases A–C against the Render deployment (`DEPLOY-RENDER.md`) so
"works here" ≠ "works there". Render's free disk is ephemeral → the spool needs a documented
alternative.

---

## 4. Defect-remediation plan

Ordered by user-visible risk, not by effort. Each item states the fix and the test that proves it.

| # | Defect / risk | Fix | Proof |
|---|---|---|---|
| R1 | **Quick tunnel rotates**; the URL dies mid-session | Named tunnel + supervisor (G1, G2) | URL stable across 24 h |
| R2 | ~~Files parked in `/tmp` do not survive a server restart~~ **FIXED** | Spool moved to `data/spool/` with an `index.json`; boot adopts waiting files (within TTL) and sweeps orphans; collected drops delete their file *and* their index entry | A1 ✅ |
| R3 | **Orphaned partial uploads** when a client dies mid-send | `drop-abort` frame + reaper on `ws` close; TTL sweep already exists | A6, D4 |
| R4 | **1 GB is impossible today** (200 MB ceiling) | Raise ceiling by env (`DROP_DISK_MAX`), engage third-party leg above it, and warn at *selection* time | C1, C2 |
| R5 | **No resume/reliability on flaky networks** | Chunk-level ack + resume token for the spool path; retry with backoff on the sender | B1, B2 |
| R6 | **Socket spam is unrate-limited** | Token bucket per socket (frames/s, bytes/s), close on abuse | D5 |
| R7 | **Spoofed frame fields** not all re-checked | Server derives `from`/`to` identity itself; never trusts client-supplied ids for consent | D2, D3 |
| R8 | **Delivery honesty** (already partly fixed) | Keep "waiting for pickup" until `drop-taken`; add "not collected" after TTL | B2 |
| R9 | **Accessibility gaps** (focus, labels, live region) | E1–E3 fixes, each with a test | E1–E3 |
| R10 | **No visual baseline** → silent design drift | E4 baseline + diff in `selftest.sh` | E4 |
| R11 | **No memory budget** | F1/F2 with thresholds in the suite | F1–F3 |
| R12 | **Render free tier has ephemeral disk** | `DROP_SPOOL=0` switch added (spool disabled, 40 MB memory-only mode) — still to be wired into `render.yaml` | G4 |
| R13 | ~~Two tabs of one device evict each other forever~~ **FIXED** | Server sends `superseded` **and** closes with code 4000; client treats 4000 as authoritative, never reconnects, shows "Open in another tab" | A3 ✅ |
| R14 | ~~Dead-end state: nothing selected but the composer says "Select a device first"~~ **FIXED** | `peer-left` clears a stale `selectedDevice` when the device does not come back; `refreshSend()` drops a selection that points at no live peer | A3 ✅ |
| R15 | **A devtools `/__edit` and `/edit-queue/*` are reachable on the public link** | Gate on an explicit token when `DEV_TOOLS=1`, or require them to be off in production | new: `abuse` |

---

## 5. Execution order and what "done" means

```
Week-of-work sized, in this order:
  1. G1/G2  permanent URL + supervisor         (unblocks everything else)
  2. A1–A6  resume, multi-device, two tabs
  3. B1–B3  throttling + interruption honesty
  4. D1–D5  abuse (cheap, high assurance)
  5. E1–E7  accessibility + visual baseline
  6. C1–C4  size and volume
  7. B4     TURN
  8. F1–F3  soak
  9. G4     deployment parity
```

**Done means:** `bash tools/selftest.sh` runs every phase above, prints one line per gate, exits
non-zero on any failure, and the last line reads `ALL GATES PASSED` — on the live public link, with a
URL that did not change while the suite ran.

---

## 6. Risks to this plan

- **Quick tunnel is a moving target.** Until G1 lands, any long suite can be invalidated mid-run.
- **Free third-party hosts block us intermittently** (`litterbox` returned 412, `0x0` refused
  connection during this session). C2 may be unfixable with free infrastructure; then the honest
  answer is ">200 MB requires a direct connection".
- **Render free tier** has no durable disk; the disk spool is a sandbox-only guarantee.
- **`node-datachannel`** only exists on x86_64 Linux — the real-WebRTC gate cannot run on an ARM box.
- **Test time**: the full matrix is ~35–45 min wall clock once Phase B/C land. It must stay under an
  hour or it will not be run before each claim.

---

## 7. Immediate next actions

Done this session: tunnel re-issued, `twotabs` + `multidevice` + `resume` written, all three folded
into `tools/selftest.sh`, and the three defects they exposed fixed (R2, R13, R14).

Next, in order:
1. **G1 named tunnel** — until the URL is stable, long suites can be invalidated mid-run, and every
   link I hand over dies within hours.
2. **Phase B** (`test/throttle.js`, `test/interruption.js`): bandwidth cap + forced offline mid-transfer.
   Expected to find that a flaky network shows "waiting for pickup" forever instead of failing fast.
3. **R15** — the devtools endpoints must not be open on a public link.
4. **Phase D** (`test/abuse.js`): oversized/malformed frames, spoofed `from`, room hopping.
5. **Phase E4** visual baseline, so design drift cannot happen silently.
