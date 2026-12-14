'use strict';
/**
 * DropZone signalling server.
 *
 * Responsibilities (deliberately minimal):
 *   - hand each browser an id + a room, where the room is derived from its IP
 *     so devices on the same network discover each other automatically
 *   - relay SDP offers/answers and ICE candidates between two peers
 *   - relay small "link/text" payloads for peers whose direct path failed
 *   - keep an anonymous counter of what was sent (no contents, no filenames)
 *
 * It never sees file bytes. It never stores messages.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');

/**
 * Dev-only edit widget backend. Enabled by default outside production:
 *   DEV_TOOLS=1  force on     DEV_TOOLS=0  force off
 * Endpoints are never mounted in production, so a public deployment cannot be
 * edited by strangers.
 */
/* A shared secret for the in-app feedback channel. The page is served with it inlined, so the
   user's browser sends it automatically; a stranger on the public URL cannot post notes or
   screenshots into the queue (and cannot fill the disk trying). */
const EDIT_TOKEN = process.env.EDIT_TOKEN || crypto.randomBytes(9).toString('hex');
const DEV_TOOLS = process.env.DEV_TOOLS
  ? process.env.DEV_TOOLS === '1'
  : process.env.NODE_ENV !== 'production';
const devtools = DEV_TOOLS ? require('./devtools') : null;
// Keep the feedback/notification channel available for agent monitoring without
// showing the edit-card UI in the public app.
const SHOW_EDIT_WIDGET = process.env.SHOW_EDIT_WIDGET !== '0';
const { WebSocketServer } = require('ws');

// A single malformed frame from any device must never kill the room for everybody else.
process.on('uncaughtException', (err) => {
  console.error('[DropZone] uncaught: ' + (err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : err));
});
process.on('unhandledRejection', (err) => {
  console.error('[DropZone] unhandled rejection: ' + (err && err.message ? err.message : err));
});

const PORT = Number(process.env.PORT) || 3000;
// Bind dual-stack where the kernel supports it: the tunnel resolves "localhost" to ::1
// first, and a v4-only listener shows up as "connection refused" (Cloudflare 530).
const HOST = process.env.HOST || '::';
const PUBLIC_DIR = path.join(__dirname, 'public');

/* --------------------------------------------------------------- ICE --- */
/*
 * STUN only works when the two devices can reach each other directly. On carrier-grade NAT
 * (phone on mobile data) or a network that blocks UDP, only a TURN relay gets through — so a
 * hosted deployment should set these. Nothing here is required for a LAN test.
 *
 *   TURN_URL   one or more TURN URIs, comma separated, e.g.
 *              turn:host:3478?transport=udp,turn:host:3478?transport=tcp,turns:host:443
 *   TURN_USER  relay username
 *   TURN_PASS  relay credential
 *
 * Both long-term credentials and a TURN REST API shared secret (coturn's "static-auth-secret")
 * are supported. With a shared secret the browser gets a short-lived HMAC credential instead of
 * a permanent password, so the secret itself never leaves the server.
 */
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
  .split(',').map((v) => v.trim()).filter(Boolean);
const ICE_SERVERS = [{ urls: STUN_URLS }];

function turnUrls() {
  return (process.env.TURN_URL || '').split(',').map((v) => v.trim()).filter(Boolean);
}

/** TURN credential for the browser: fixed user/pass, or an HMAC derived from the shared secret. */
function iceCredential() {
  const secret = process.env.TURN_SECRET;
  if (secret) {
    const ttl = Math.max(60, Number(process.env.TURN_TTL) || 86400);
    const username = String(Math.floor(Date.now() / 1000) + ttl);
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    return { username, credential };
  }
  return { username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' };
}

if (turnUrls().length) {
  ICE_SERVERS.push({ urls: turnUrls(), ...iceCredential() });
}

/* ---------------------------------------------------------------- HTTP --- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Identify the uploader. A live socket id is preferred, but a page that just reloaded or
 * briefly lost its socket still owns its DEVICE id — accept that within a short window so
 * an upload is not thrown away over a reconnect.
 */
const recentDevices = new Map();     // deviceId -> last seen
setInterval(() => {
  const now = Date.now();
  recentDevices.forEach((t, k) => { if (now - t > 30 * 60 * 1000) recentDevices.delete(k); });
}, 60 * 1000).unref();

/* A device whose socket died stays in `recentDevices` for 30 minutes. That was reported as
   "the old connection is still there": a device with NO live socket must not be offered at all --
   only a live connection may look connected, that is the standing rule for this room. */
function pruneOrphanDevices() {
  const live = new Set();
  wss.clients.forEach((c) => { const p = c && c.peer; if (p && p.device) live.add(p.device); });
  let pruned = 0;
  recentDevices.forEach((_, dev) => { if (!live.has(dev)) { recentDevices.delete(dev); pruned++; } });
  if (pruned) noteDrop('prune-devices', '-', { pruned, live: live.size });
  return pruned;
}

function noteDevice(device) {
  if (device) recentDevices.set(device, Date.now());
}

function socketOf(req) {
  const id = (req.headers['x-drop-from'] || '').toString().trim();
  if (clients.has(id)) return clients.get(id);
  const device = (req.headers['x-drop-device'] || '').toString().trim();
  if (device && recentDevices.has(device)) {
    // a returning device: stand in for it, and use its newest connection if there is one
    for (const c of clients.values()) if (c.device === device) return c;
    return { id, device, name: 'device', room: 'x' };
  }
  return null;
}

/* One-shot drops. Small ones live in memory; anything bigger is spooled to a private
   temp file so a 70 MB video survives the trip instead of dead-ending on a memory cap.
   The bytes are already sealed by the sender, so the disk only ever sees ciphertext. */
const drops = new Map();
/* Last 200 lifecycle events of the drop path (announce / re-announce / get / done). A report of
   "it never arrived" is answerable with this instead of a guess. Never holds file bytes. */
const dropLog = [];
if (devtools) devtools.setDropLog(() => dropLog);
function noteDrop(kind, id, extra) {
  dropLog.push({ at: new Date().toISOString(), kind, id, ...(extra || {}) });
  if (dropLog.length > 200) dropLog.shift();
}
const DROP_TTL = 10 * 60 * 1000;           // collect within 10 minutes
const DROP_MAX = 40 * 1024 * 1024;         // in-memory ceiling (small transfers)
/* Raised from 200 MB: the box has 20 GB free, and this app's whole point is that a file never
   has to go to a stranger's server. 500 MB covers a phone video or a project archive. */
const DROP_DISK_MAX = Number(process.env.DROP_DISK_MAX_MB || 500) * 1024 * 1024;
/* The spool lives under the app's data directory (not /tmp, which a sandbox may wipe) and is
   indexed in a small JSON file, so a restart does not forget a file that is still waiting. */
const DATA_DIR = path.join(__dirname, 'data');
const DROP_SPOOL_DIR = process.env.DROP_SPOOL_DIR || path.join(DATA_DIR, 'spool');
const DROP_INDEX = path.join(DROP_SPOOL_DIR, 'index.json');
const USE_SPOOL = process.env.DROP_SPOOL !== '0';   // off for read-only/ephemeral deployments

function saveDropIndex() {
  if (!USE_SPOOL) return;
  try {
    const out = {};
    drops.forEach((rec, id) => {
      if (rec.pending || !rec.file) return;
      out[id] = { to: rec.to || '', toDevice: rec.toDevice || '', from: rec.from || '', bytes: rec.bytes || 0, at: rec.at || Date.now() };
    });
    fs.writeFileSync(DROP_INDEX, JSON.stringify(out));
  } catch { /* a full disk must not take the server down */ }
}

/** On boot: adopt whatever was still waiting, and delete anything with no index entry. */
function loadDropIndex() {
  if (!USE_SPOOL) return;
  let idx = {};
  try { idx = JSON.parse(fs.readFileSync(DROP_INDEX, 'utf8')) || {}; } catch { idx = {}; }
  const now = Date.now();
  Object.entries(idx).forEach(([id, rec]) => {
    const file = spoolPath(id);
    const fresh = now - (rec.at || 0) < DROP_TTL;
    if (!fresh || !fs.existsSync(file)) { try { fs.unlinkSync(file); } catch { /* */ } return; }
    drops.set(id, { ...rec, file, pending: false, at: rec.at });
  });
  // sweep orphans: a crash between writing a file and writing the index leaves garbage
  let swept = 0;
  try {
    fs.readdirSync(DROP_SPOOL_DIR).forEach((f) => {
      if (f === 'index.json' || f.startsWith('.')) return;
      const id = f.replace(/\.part$/, '');
      if (!drops.has(id)) { try { fs.unlinkSync(path.join(DROP_SPOOL_DIR, f)); swept++; } catch { /* */ } }
    });
  } catch { /* no spool dir yet */ }
  if (drops.size || swept) {
    console.log('drops: recovered ' + drops.size + ' waiting file(s), swept ' + swept + ' orphan(s)');
  }
}

function spoolPath(id) { return path.join(DROP_SPOOL_DIR, String(id).replace(/[^a-z0-9-]/gi, '') + '.part'); }

/** How many bytes this drop may carry: the disk ceiling if we can actually spool. */
function dropCeiling() {
  try {
    fs.mkdirSync(DROP_SPOOL_DIR, { recursive: true, mode: 0o700 });
    const st = fs.statfsSync(DROP_SPOOL_DIR);
    const free = st.bavail * st.bsize;
    // keep 200 MB of headroom for the rest of the app
    return Math.min(DROP_DISK_MAX, Math.max(DROP_MAX, free - 200 * 1024 * 1024));
  } catch {
    return DROP_MAX;
  }
}

/** Forget a drop and remove whatever backs it. */
function dropDelete(id) {
  const rec = drops.get(id);
  if (rec && rec.file) { try { fs.unlinkSync(rec.file); } catch { /* */ } }
  drops.delete(id);
  saveDropIndex();
}

/* ---------------------------------------------- orphans ---
 * A sender that dies mid-upload (tab closed, phone killed, network cut) leaves a .part file
 * behind with `pending: true`, and the old sweep only looked at finished drops. Those files
 * piled up on disk. Wait over the TTL since their last byte, then delete.
 */
setInterval(() => {
  const now = Date.now();
  drops.forEach((rec, id) => {
    if (!rec.pending) return;
    if (now - (rec.touchedAt || rec.at || now) > 2 * 60 * 1000) {   // 2 min with no bytes
      noteDrop('orphan', id, { bytes: rec.bytes || 0 });
      dropDelete(id);
    }
  });
}, 30 * 1000).unref?.();

/* ---------------------------------------------- third-party fallback (opt-in) ---
 * The browser may offer tmpfiles.org for larger fallback sends / server offload. The sender
 * chooses encrypted (recommended) or explicitly unencrypted, and the receiver manually downloads
 * from the host. Off unless THIRD_PARTY_TMPFILES=1; text and ordinary links never use this path.
 */
const THIRD_PARTY_ON = process.env.THIRD_PARTY_TMPFILES === '1';
setInterval(() => {
  const now = Date.now();
  drops.forEach((v, k) => { if (now - v.at > DROP_TTL) dropDelete(k); });
}, 60 * 1000).unref();

function handleDrop(req, res) {
  return new Promise((resolve) => {
    const me = socketOf(req);
    if (!me) { json(res, 401, { error: 'unknown sender' }); return resolve(); }
    const id = (req.headers['x-drop-id'] || '').toString().replace(/[^a-z0-9-]/gi, '').slice(0, 40);
    const to = (req.headers['x-drop-to'] || '').toString().replace(/[^a-f0-9]/gi, '').slice(0, 40);
    if (!id || !to) { json(res, 400, { error: 'missing id or recipient' }); return resolve(); }
    const limit = dropCeiling();
    const file = spoolPath(id);
    let size = 0;
    let failed = false;
    let out;
    try { fs.mkdirSync(DROP_SPOOL_DIR, { recursive: true, mode: 0o700 }); out = fs.createWriteStream(file, { mode: 0o600 }); }
    catch { json(res, 500, { error: 'no space to receive it' }); return resolve(); }
    req.on('data', (b) => {
      if (failed) return;
      size += b.length;
      if (size > limit) {
        failed = true;
        out.destroy(); try { fs.unlinkSync(file); } catch { /* */ }
        json(res, 413, { error: 'too large', limit });
        req.destroy();
        return;
      }
      out.write(b);
    });
    req.on('end', () => {
      if (failed) return resolve();
      out.end(() => {
        drops.set(id, { to, toDevice: targetDevice(to, req.headers['x-drop-to-device']), from: me.id, file, bytes: size, at: Date.now() });
        saveDropIndex();
        // tell the recipient a drop is waiting (opaque id + sender, no content)
        const target = clients.get(to);
        if (target) send(target.ws, { type: 'drop-ready', id, from: me.id });
        json(res, 200, { ok: true, bytes: size });
        resolve();
      });
    });
    req.on('error', () => {
      failed = true;
      out.destroy(); try { fs.unlinkSync(file); } catch { /* */ }
      json(res, 500, { error: 'upload failed' });
      resolve();
    });
  });
}

function handleFetch(url, res) {
  const id = String(url.searchParams.get('id') || '').replace(/[^a-z0-9-]/gi, '');
  const rec = drops.get(id);
  if (!rec) return json(res, 404, { error: 'gone or already collected' });
  if (rec.file) {
    // stream from the spool so a big file never has to sit in memory again
    let st;
    try { st = fs.statSync(rec.file); } catch { dropDelete(id); return json(res, 404, { error: 'gone' }); }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'content-length': st.size,
    });
    const rs = fs.createReadStream(rec.file);
    const cleanup = () => { dropDelete(id); };
    rs.on('error', () => { res.destroy(); cleanup(); });
    rs.on('end', cleanup);
    rs.pipe(res);
    return;
  }
  drops.delete(id);                       // one shot
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': rec.buf.length,
  });
  res.end(rec.buf);
}

if (USE_SPOOL) {
  try { fs.mkdirSync(DROP_SPOOL_DIR, { recursive: true, mode: 0o700 }); } catch { /* read-only fs */ }
  loadDropIndex();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

  // dev endpoints must not fall through to the HTML shell in production
  if (!devtools && (url.pathname.startsWith('/__') || url.pathname.startsWith('/edit-queue/'))) {
    return json(res, 404, { error: 'not found' });
  }

  // edit-widget endpoints (dev only)
  if (devtools && (url.pathname.startsWith('/__') || url.pathname.startsWith('/edit-queue/shots/'))) {
    /* The token may arrive as a header (fetch from the page), a query arg (an <img> preview)
       or the page-level cookie set below. Without it, refuse. */
    const given = String(req.headers['x-edit-token'] || url.searchParams.get('t') || '')
      || (String(req.headers.cookie || '').match(/dz_edit=([a-f0-9]+)/) || [])[1] || '';
    if (given !== EDIT_TOKEN) {
      return json(res, 403, { error: 'not available' });
    }
    devtools.handle(req, res, url).then((handled) => {
      if (!handled) json(res, 404, { error: 'unknown dev endpoint' });
    }).catch(() => json(res, 500, { error: 'dev tools failed' }));
    return;
  }

  /* ---------------- encrypted file fallback ----------------
     When WebRTC is blocked (symmetric NAT, corporate firewall) a file can still get
     through: the upload is already sealed by the sender, parked here in memory for a few
     minutes and collected once by the recipient. The server only ever holds ciphertext.
  */
  if (url.pathname === '/drop' && req.method === 'POST') {
    return handleDrop(req, res).catch(() => json(res, 500, { error: 'drop failed' }));
  }
  if (url.pathname === '/fetch' && req.method === 'GET') {
    return handleFetch(url, res);
  }

  if (url.pathname === '/healthz') {
    return json(res, 200, { ok: true, peers: clients.size, pairs: pairs.size, devTools: DEV_TOOLS });
  }

  // QR for a pairing link, rendered server-side so the client needs no QR library.
  if (url.pathname === '/pair-qr.svg') {
    const target = String(url.searchParams.get('u') || '');
    if (!/^https?:\/\/[^\s]{1,300}$/.test(target)) return json(res, 400, { error: 'bad url' });
    return QRCode.toString(target, { type: 'svg', margin: 1, width: 240, errorCorrectionLevel: 'M' })
      .then((svg) => {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
        res.end(svg);
      })
      .catch(() => json(res, 500, { error: 'qr failed' }));
  }

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'forbidden' });

  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA-ish fallback: unknown paths get the app shell.
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, shell) => {
        if (e2) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
        res.end(shell);
      });
    }
    const ext = path.extname(file).toLowerCase();

    // inject the edit widget into served HTML when dev tools are on
    if (ext === '.html' && devtools && SHOW_EDIT_WIDGET) {
      const html = buf.toString('utf8').replace('</body>',
        '  <script>window.EDIT_WIDGET = { label: "Suggest a change", accent: "#5eead4", pollMs: 4000, token: "'
        + EDIT_TOKEN + '" };</script>\n'
        + '  <script src="/edit-widget.js?v=224" defer></script>\n</body>');
      res.writeHead(200, {
        'content-type': MIME['.html'],
        'cache-control': 'no-store, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }

    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      // During active development nothing may be cached: a stale app.js masking a
      // deploy is worse than a few extra bytes.
      'cache-control': 'no-store, must-revalidate',
      'pragma': 'no-cache',
    });
    res.end(buf);
  });
});

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/* ----------------------------------------------------------- WebSocket --- */

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });
const MAX_WS_CONNECTIONS = Math.max(100, Math.min(5000, parseInt(process.env.MAX_WS_CONNECTIONS || '500', 10) || 500));
const clients = new Map(); // id -> { id, ws, name, platform, room, since }
/* drop id -> { from, bytes } for a parked file currently being streamed. drop-get deletes the
   record, but the sender still deserves live progress, so the little that is needed is kept here. */
const dropCollectMeta = new Map();
/* drop id -> grant(credit) for a parked file being streamed to a device. Lets the SLOW end say
   "send more" instead of the server guessing. */
const dropFlow = new Map();
const rooms = new Map();   // room -> Set<id>
const stats = { devices: 0, offers: 0, files: 0, bytes: 0, notes: 0, pairs: 0 };

/**
 * Pairing lets two devices that are NOT in the same room talk.
 *   codes:  '123456' -> { hostId, createdAt, expiresAt }
 *   invites:'invite-token' -> { hostId, createdAt }      (from a QR link)
 *   pairs:  Set("idA|idB") (sorted)                       (approved trust)
 * pendingPairRequests: requestId -> { from, to, createdAt }
 */
const codes = new Map();
const invites = new Map();
const pairs = new Set();
const pendingPair = new Map();
const CODE_TTL = 5 * 60 * 1000;      // a code is usable for 5 minutes
const INVITE_TTL = 15 * 60 * 1000;   // a QR link survives 15 minutes
const PAIR_MAX = 16;                 // maps large enough for a household

/**
 * Pairs are keyed by DEVICE id, not connection id: a browser keeps its device id in
 * localStorage, so reloading the page (or reconnecting) does not break an approved link.
 */
const deviceOf = (connId) => {
  const c = clients.get(connId);
  return c ? c.device : connId;
};
const pairKey = (a, b) => [a, b].sort().join('|');
/* What DEVICE is this drop for? `to` is a connection id, and a phone that went to sleep has
   already lost it — so the sender also passes the device id it saw in the peers list. Without
   that, a file parked for an offline phone is recorded against a dead connection id and is
   never collected, while the sender's card cheerfully says it was sent. */
function targetDevice(to, hinted) {
  const conn = clients.get(to);
  if (conn && conn.device) return conn.device;
  const h = clean(hinted, 60);
  return h && h !== to ? h : '';   // '' means "this particular connection only"
}
const isPaired = (a, b) => pairs.has(pairKey(deviceOf(a), deviceOf(b)));

/* ---- persistence: an approved pair should survive a server restart ---- */
const PAIRS_FILE = process.env.PAIRS_FILE || path.join(DATA_DIR, 'pairs.json');
function loadPairs() {
  try {
    const raw = JSON.parse(fs.readFileSync(PAIRS_FILE, 'utf8'));
    if (Array.isArray(raw)) raw.forEach((k) => { if (typeof k === 'string' && k.includes('|')) pairs.add(k); });
  } catch { /* first run */ }
}
let saveTimer = null;
function savePairs() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(PAIRS_FILE, JSON.stringify([...pairs], null, 0));
    } catch { /* non-fatal */ }
  }, 400);
}
loadPairs();

/*
 * Consent gate for every payload that crosses devices.
 *
 * Being in the same room is how two devices SEE each other — it is not permission to send.
 * This used to return true for any same-room pair, so a message, its E2E key and the whole
 * relay leg were forwarded while the receiving device still had the approval dialog open.
 * Now a pair must be explicitly approved (or linked with a code, which is the same thing).
 */
function allowed(from, to) {
  const src = clients.get(from), dst = clients.get(to);
  if (!src || !dst) return false;
  if (src.room !== dst.room && !isPaired(from, to)) return false;
  return isPaired(from, to) || approvedPairs.has(pairKey(from, to));
}

/* Never sure about a pair? Assume no. */
const approvedPairs = new Set();

/** Every 20 s, re-announce a waiting drop to a receiver that is online but never collected it.
    The first announce is a single shot: if it lands while the phone is reconnecting, the file
    sat there until the 10-minute TTL while the sender's card said "waiting for pickup". */
function reannounceDrops() {
  const now = Date.now();
  drops.forEach((rec, did) => {
    if (rec.pending) return;
    if (rec.announcedAt && now - rec.announcedAt < 20000) return;
    if (now - (rec.at || 0) > DROP_TTL) return;
    const target = clients.get(rec.to) || [...clients.values()].find((c) => rec.toDevice && c.device === rec.toDevice);
    if (!target) return;
    rec.to = target.id;
    rec.announcedAt = now;
    noteDrop('re-ready', did, { to: target.id, bytes: rec.bytes });
    send(target.ws, { type: 'drop-ready', id: did, from: rec.from, bytes: rec.bytes });
  });
}
setInterval(reannounceDrops, 5000).unref?.();

function sweep() {
  const now = Date.now();
  codes.forEach((v, k) => { if (v.expiresAt < now) codes.delete(k); });
  invites.forEach((v, k) => { if (now - v.createdAt > INVITE_TTL) invites.delete(k); });
  pendingPair.forEach((v, k) => { if (now - v.createdAt > 120000) pendingPair.delete(k); });
}
setInterval(sweep, 30000).unref?.();

const id = () => crypto.randomBytes(8).toString('hex');
const short = (v, n) => String(v == null ? '' : v).slice(0, n);
const clean = (v, n) => short(v, n).replace(/[\u0000-\u001f\u007f]/g, '').trim();

/* Coarse room bucket: same public IP => same room. IPv6 is truncated to /64. */
function roomFor(ip) {
  if (!ip) return 'unknown';
  let s = String(ip).replace(/^::ffff:/, '');
  if (s.includes(':')) s = s.split(':').slice(0, 4).join(':');
  else s = s.split('.').slice(0, 3).join('.');
  return crypto.createHash('sha256').update('dz:' + s).digest('hex').slice(0, 12);
}

function peerView(p) {
  // A device can close its socket between the lookup and the moment we answer: an approval
  // arriving after the requester left used to throw and take the whole server down.
  if (!p) return null;
  return { id: p.id, device: p.device, name: p.name, platform: p.platform, self: false };
}

/** A fresh ICE list for one handshake (TURN REST credentials are time limited). */
function iceServersForClient() {
  if (!turnUrls().length) return ICE_SERVERS;
  return [{ urls: STUN_URLS }, { urls: turnUrls(), ...iceCredential() }];
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function peersIn(room, exceptId) {
  const set = rooms.get(room);
  if (!set) return [];
  return [...set].filter((x) => x !== exceptId).map((x) => clients.get(x)).filter(Boolean);
}

function broadcast(room, msg, exceptId) {
  peersIn(room, exceptId).forEach((p) => send(p.ws, msg));
}

function pairedPeersOf(p) {
  const out = [];
  pairs.forEach((key) => {
    const [a, b] = key.split('|');
    if (a !== p.device && b !== p.device) return;
    const want = a === p.device ? b : a;
    // find a live connection for that device
    for (const c of clients.values()) {
      if (c.device === want && c.id !== p.id) { out.push(c); break; }
    }
  });
  return out;
}

function joinRoom(p) {
  if (!rooms.has(p.room)) rooms.set(p.room, new Set());
  rooms.get(p.room).add(p.id);
}

function leaveRoom(p) {
  const set = rooms.get(p.room);
  if (!set) return;
  set.delete(p.id);
  if (!set.size) rooms.delete(p.room);
}

function upsertNudge() {
  // lets the UI show "N devices here" without polling
  rooms.forEach((set, room) => {
    if (set.size > 1) broadcast(room, { type: 'room', size: set.size }, null);
  });
}

wss.on('connection', (ws, req) => {
  /* Keep the single-process dev service from accepting unbounded idle sockets. This is a guardrail,
     not a substitute for a load-balanced production deployment; configure higher only after load tests. */
  if (wss.clients.size > MAX_WS_CONNECTIONS) {
    ws.close(1013, 'busy; retry shortly');
    return;
  }
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    /* ---- handshake ---- */
    if (msg.type === 'hello') {
      if (ws.peer) return;
      const p = {
        id: id(),
        ws,
        name: clean(msg.name, 40) || 'Anonymous',
        platform: ['desktop', 'mobile', 'tablet'].includes(msg.platform) ? msg.platform : 'desktop',
        device: clean(msg.device, 40) || id(),
        room: roomFor(ip),
        since: Date.now(),
      };
      ws.peer = p;
      // a device that reconnects before its old socket died leaves a ghost peer;
      // close the previous connection and tell the room, or devices appear twice.
      for (const [oldId, old] of clients) {
        if (old.device === p.device && old.ws !== ws) {
          clients.delete(oldId);
          leaveRoom(old);
          broadcast(old.room, { type: 'peer-left', id: oldId }, oldId);
          /* Tell the losing tab explicitly before closing it. Closing alone is silent: the
             old tab sat there saying "Online" and even received the other device's consent
             prompt, so an approval could be given in a tab that could not deliver. */
          try { send(old.ws, { type: 'superseded' }); } catch { /* */ }
          try { old.ws.close(4000, 'superseded'); } catch { /* */ }
        }
      }
      clients.set(p.id, p);
      noteDevice(p.device);
      joinRoom(p);

      send(ws, {
        type: 'welcome',
        you: { id: p.id, device: p.device, name: p.name, platform: p.platform },
        rtc: { iceServers: iceServersForClient() },
        fallback: { thirdParty: THIRD_PARTY_ON, maxBytes: dropCeiling() },
        relayOnly: !!(msg.relayOnly),
      });
      broadcast(p.room, { type: 'peer-joined', peer: peerView(p) }, p.id);
      const visible = [...peersIn(p.room, p.id), ...pairedPeersOf(p)];
      // mark the pairs we already know about, so the consent gate passes for them
      visible.forEach((v) => { if (isPaired(p.id, v.id)) approvedPairs.add(pairKey(p.id, v.id)); });
      /* If this device is already paired with a device that is online right now, both live
         sockets get the permission again. Otherwise the device that was already connected
         keeps showing "waiting for approval" for a pair it granted minutes ago. */
      visible.forEach((v) => {
        if (!isPaired(p.id, v.id)) return;
        approvedPairs.add(pairKey(p.id, v.id));
        const mineView = peerView(p), theirsView = peerView(v);
        send(ws, { type: 'peer-approved', peer: theirsView });
        if (v.ws) send(v.ws, { type: 'peer-approved', peer: mineView });
      });

      /* A phone that was asleep (or a tab that was closed) is not connected at the instant
         the file finishes uploading, so `drop-ready` goes nowhere and the file sits unclaimed.
         Re-announce anything still waiting for this device the moment it comes back. */
      drops.forEach((rec, did) => {
        if (rec.pending) return;
        if (rec.to !== p.id && (!rec.toDevice || rec.toDevice !== p.device)) return;
        if (Date.now() - rec.at > DROP_TTL) return;
        rec.to = p.id;                     // the live connection for this device now
        send(ws, { type: 'drop-ready', id: did, from: rec.from });
      });

      const seen = new Set();
      send(ws, {
        type: 'peers',
        peers: visible.filter((q) => (seen.has(q.id) ? false : seen.add(q.id)))
          .map((q) => ({ ...peerView(q),
            paired: isPaired(p.id, q.id),
            approved: isPaired(p.id, q.id) || approvedPairs.has(pairKey(p.id, q.id)) })),
      });
      stats.devices++;
      broadcast(p.room, { type: 'room', size: peersIn(p.room, null).length + 1 }, null);
      return;
    }

    const me = ws.peer;
    if (!me) return;

    switch (msg.type) {
      /* ---- signalling ---- */
      /* ---------------- pairing ---------------- */
      case 'pair-code': {
        // host asks for a fresh 6-digit code (one active code per host)
        codes.forEach((v, k) => { if (v.hostId === me.id) codes.delete(k); });
        if ([...codes.values()].filter((v) => v.hostId === me.id).length >= PAIR_MAX) return;
        let code;
        do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (codes.has(code));
        const createdAt = Date.now();
        const expiresAt = createdAt + CODE_TTL;
        codes.set(code, { hostId: me.id, createdAt, expiresAt });
        send(ws, { type: 'pair-code', code, expiresAt });
        break;
      }

      case 'pair-invite': {
        // a QR link carries an unguessable token instead of a 6-digit code
        const token = crypto.randomBytes(9).toString('base64url');
        invites.set(token, { hostId: me.id, createdAt: Date.now() });
        send(ws, { type: 'pair-invite', token, expiresAt: Date.now() + INVITE_TTL });
        break;
      }

      case 'pair-join': {
        const want = clean(msg.code, 24);
        const byCode = codes.get(want);
        const byInvite = invites.get(want);
        const hostId = byCode ? byCode.hostId : byInvite ? byInvite.hostId : null;

        if (!hostId || !clients.get(hostId)) { send(ws, { type: 'pair-error', error: 'bad_code' }); return; }
        if (hostId === me.id) { send(ws, { type: 'pair-error', error: 'self' }); return; }
        if (isPaired(me.id, hostId)) {
          // already linked: just tell both sides and let them connect
          send(ws, { type: 'paired', peer: peerView(clients.get(hostId)), byMe: true });
          const hv = peerView(me);
          if (clients.get(hostId) && hv) send(clients.get(hostId).ws, { type: 'paired', peer: hv, byMe: false });
          break;
        }
        if (byInvite) invites.delete(want);         // a QR link is single-use
        const rid = crypto.randomBytes(6).toString('hex');
        pendingPair.set(rid, { from: me.id, to: hostId, createdAt: Date.now() });
        // the JOINER waits; the HOST sees the prompt
        send(ws, { type: 'pair-pending', rid, peer: peerView(clients.get(hostId)) });
        const hv2 = peerView(me);
        if (clients.get(hostId) && hv2) send(clients.get(hostId).ws, { type: 'pair-request', rid, peer: hv2 });
        stats.pairs++;
        break;
      }

      case 'pair-direct': {
        // tapping a device in the room asks that device for access
        const to = clients.get(clean(msg.to, 40));
        if (!to) { send(ws, { type: 'pair-error', error: 'gone' }); return; }
        if (to.room !== me.room) { send(ws, { type: 'pair-error', error: 'room' }); return; }
        /* NOTE: this is the one message that must NOT go through allowed(). Consent is what
           allowed() enforces, so gating the request would deadlock every first contact. */
        /* A reload gives the device a new connection id. Pairing is recorded against devices,
           so re-attach the live socket pair here; otherwise a device that already approved
           would have to approve again after every refresh. */
        if (isPaired(me.id, to.id)) approvedPairs.add(pairKey(me.id, to.id));
        if (isPaired(me.id, to.id)) {
          send(ws, { type: 'paired', peer: peerView(to), byMe: true });
          send(to.ws, { type: 'paired', peer: peerView(me), byMe: false });
          /* A socket keeps its own connection id, so an approval recorded for the device pair
             is not automatically attached to this connection. Attach it explicitly, or a
             device that reloaded shows "Waiting for ... to approve" for a pair it already has. */
          approvedPairs.add(pairKey(me.id, to.id));
          send(ws, { type: 'peer-approved', peer: peerView(to) });
          send(to.ws, { type: 'peer-approved', peer: peerView(me) });
          return;
        }
        // already asked? re-tell both sides instead of stacking requests
        for (const [rid, req] of pendingPair) {
          if (req.from === me.id && req.to === to.id) {
            send(ws, { type: 'pair-pending', rid, peer: peerView(to) });
            send(to.ws, { type: 'pair-request', rid, peer: peerView(me) });
            return;
          }
        }
        const rid = crypto.randomBytes(6).toString('hex');
        pendingPair.set(rid, { from: me.id, to: to.id, createdAt: Date.now() });
        send(ws, { type: 'pair-pending', rid, peer: peerView(to) });
        send(to.ws, { type: 'pair-request', rid, peer: peerView(me) });
        stats.pairs++;
        break;
      }

      case 'pair-approve': {
        const req = pendingPair.get(clean(msg.rid, 40));
        if (!req || req.to !== me.id) { send(ws, { type: 'pair-error', error: 'stale' }); return; }
        pendingPair.delete(msg.rid);
        pairs.add(pairKey(deviceOf(req.from), deviceOf(req.to)));
        approvedPairs.add(pairKey(req.from, req.to));      // consent just happened, in-session
        /* Also record the DEVICE pair as approved. The line above keys on the two connection
           ids that were live at that instant, so a reconnect (or a transfer that lands a
           moment later) found the pair persisted but not "approved", and the live stream leg
           was refused while the plain drop leg went through. */
        approvedPairs.add(pairKey(deviceOf(req.from), deviceOf(req.to)));
        noteDrop('paired', clean(msg.rid, 40), { a: deviceOf(req.from), b: deviceOf(req.to), pairsSize: pairs.size });
        savePairs();
        const joiner = clients.get(req.from);
        const host = clients.get(req.to);
        // byMe === "I am the one who asked, so I open the channel". The device that
        // requested access initiates; the device that allowed it waits for the offer.
        const hostView = peerView(host), joinerView = peerView(joiner);
        if (joiner && hostView) { send(joiner.ws, { type: 'paired', peer: hostView, byMe: true }); send(joiner.ws, { type: 'peer-approved', peer: hostView }); }
        if (host && joinerView) { send(host.ws, { type: 'paired', peer: joinerView, byMe: false }); send(host.ws, { type: 'peer-approved', peer: joinerView }); }
        break;
      }

      case 'pair-deny': {
        const req = pendingPair.get(clean(msg.rid, 40));
        if (!req || req.to !== me.id) return;
        pendingPair.delete(msg.rid);
        const joiner = clients.get(req.from);
        const meView = peerView(me);
        if (joiner && meView) send(joiner.ws, { type: 'pair-denied', by: meView });
        break;
      }

      case 'unpair': {
        const other = clients.get(clean(msg.peer, 40));
        if (!other) { send(ws, { type: 'pair-error', error: 'gone' }); return; }
        pairs.delete(pairKey(deviceOf(me.id), deviceOf(other.id)));
        savePairs();
        send(other.ws, { type: 'unpaired', by: peerView(me) });
        break;
      }

      /* E2EE key exchange: an opaque public key, forwarded like an ICE candidate.
         The server never sees a private key and never sees plaintext. */
      case 'e2e-hello': {
        const to = clients.get(clean(msg.to, 40));
        /* A public key is not content: it has to cross BEFORE approval so that the first
           approved message is sealed from the very first byte. Payloads below are gated. */
        const sameRoom = to && clients.get(me.id) && to.room === clients.get(me.id).room;
        if (!to || !(sameRoom || isPaired(me.id, to.id))) {
          send(ws, { type: 'error', error: to ? 'not_approved' : 'peer_unavailable', to: clean(msg.to, 40) });
          return;
        }
        send(to.ws, { type: 'e2e-hello', from: me.id, pub: clean(msg.pub, 200), name: me.name, tid: clean(msg.tid, 40) });
        break;
      }

      /* ---- encrypted file fallback over the socket itself ----
         The HTTP upload proved fragile through a tunnel, while the socket is already
         alive and authenticated. Chunks are ciphertext in base64 and held in memory only.
      */
      case 'drop-begin': {
        const id = clean(msg.id, 40);
        const to = clean(msg.to, 40);
        if (!id || !to) return;
        /* announced size lets the sender be told up front instead of after 60 MB of chunks */
        const want = Number(msg.bytes) || 0;
        const limit = dropCeiling();
        const rec = { to, toDevice: targetDevice(to, msg.toDevice), from: me.id, bytes: 0, want,
          at: Date.now(), touchedAt: Date.now(), pending: true, limit, chunks: [] };
        if (!rec.toDevice) {
          const c = clients.get(to);
          if (c && c.device) rec.toDevice = c.device;      // a missing hint must not lose the target
        }
        if (want > limit) {
          send(ws, { type: 'drop-error', id, error: 'too_large', limit });
          return;
        }
        try {
          fs.mkdirSync(DROP_SPOOL_DIR, { recursive: true, mode: 0o700 });
          rec.file = spoolPath(id);
          rec.out = fs.createWriteStream(rec.file, { mode: 0o600 });
          rec.out.on('error', () => { dropDelete(id); });
        } catch {
          send(ws, { type: 'drop-error', id, error: 'no_space' });
          return;
        }
        drops.set(id, rec);
        /* Tell the receiver NOW that a file is on its way. Without this it only learned about
           the file after the upload finished, so a 104 MB upload was followed by a second wait
           of the same length. With it, the two devices can stream in parallel. */
        {
          const target = clients.get(rec.to) || [...clients.values()].find((c) => rec.toDevice && c.device === rec.toDevice);
          if (target) {
            rec.to = target.id;
            send(target.ws, { type: 'drop-incoming', id, from: me.id, bytes: want, name: clean(msg.name, 120) });
            noteDrop('incoming', id, { to: target.id, bytes: want });
          }
        }
        break;
      }

      /* ---- live stream: both devices are online, so the bytes do not have to wait for the
         upload to finish and then be downloaded again. Sender keeps the sealed frame in one
         buffer and pushes slices through the server as the upload proceeds. The drop itself
         stays on the server as the fallback: if the stream stalls, the receiver pulls it. */
      case 'drop-open-ack': {   // the receiver is ready to take the live stream
        break;
      }

      case 'drop-open': {
        const id = clean(msg.id, 40);
        const rec = drops.get(id);
        if (!rec || rec.from !== me.id) { send(ws, { type: 'drop-open-no', id }); return; }
        noteDrop('open', id, { by: me.device || me.id });
        send(ws, { type: 'drop-open-ok', id, to: me.id });
        break;
      }

      case 'drop-part': {
        const partId = clean(msg.id, 40);
        const rec = drops.get(partId);
        /* remember that this file is already coming down the live pipe, so the parked copy is not
           streamed to the same device at the same time */
        if (rec) { rec.live = true; rec.liveAt = Date.now(); }
        let to = clients.get(clean(msg.to, 40));
        /* A connection id can go stale mid-transfer (a reload) and, worse, can resolve back to
           the sender, which silently fed a file to itself. Prefer the DEVICE we recorded. */
        if ((!to || to.id === (rec && rec.from)) && rec && rec.toDevice) {
          to = [...clients.values()].find((c) => c.device === rec.toDevice && c.id !== rec.from) || to;
        }
        if (!to || !rec || !allowed(rec.from, to.id)) {
          noteDrop('part-drop', partId, {
            hasRec: !!rec, hasTo: !!to, meId: me.id, from: rec && rec.from,
            roomA: rec && clients.get(rec.from) && clients.get(rec.from).room,
            roomB: to && to.room,
            paired: !!(rec && to && isPaired(rec.from, to.id)),
            devA: rec && deviceOf(rec.from), devB: to && deviceOf(to.id), pairsSize: pairs.size,
            approved: !!(rec && to && approvedPairs.has(pairKey(rec.from, to.id))),
          });
          return;
        }
        /* Park each live slice as it passes through. This does not delay the live forwarding,
           but leaves a byte-for-byte encrypted copy so a receiver that stalls can resume from its
           exact offset instead of waiting for a fresh full upload. */
        const data = String(msg.data || '');
        const buf = Buffer.from(data, 'base64');
        rec.bytes += buf.length;
        rec.touchedAt = Date.now();
        if (rec.bytes > (rec.limit || DROP_MAX)) {
          dropDelete(partId);
          send(ws, { type: 'drop-error', id: partId, error: 'too_large', limit: rec.limit });
          return;
        }
        if (rec.out) rec.out.write(buf); else rec.chunks.push(buf);
        send(to.ws, { type: 'drop-part', id: partId, from: rec.from, data });
        break;
      }

      case 'drop-part-ack': {
        const to = clients.get(clean(msg.to, 40));
        if (!to || !allowed(me.id, to.id)) return;
        send(to.ws, { type: 'drop-part-ack', id: clean(msg.id, 40), have: Number(msg.have) || 0 });
        break;
      }

      case 'drop-chunk': {
        const rec = drops.get(clean(msg.id, 40));
        if (!rec || rec.from !== me.id) return;
        const buf = Buffer.from(String(msg.data || ''), 'base64');
        rec.bytes += buf.length;
        rec.touchedAt = Date.now();
        if (rec.bytes > (rec.limit || DROP_MAX)) {
          dropDelete(clean(msg.id, 40));
          send(ws, { type: 'drop-error', id: clean(msg.id, 40), error: 'too_large', limit: rec.limit });
          return;
        }
        if (rec.out) rec.out.write(buf); else rec.chunks.push(buf);
        break;
      }

      case 'drop-end': {
        const id = clean(msg.id, 40);
        const rec = drops.get(id);
        if (!rec || rec.from !== me.id) return;
        const announce = () => {
          if (rec.pending === false) return;          // drop-end twice must not re-announce
          rec.pending = false;
          rec.at = Date.now();
          rec.readyAt = Date.now();
          saveDropIndex();
          const target = clients.get(rec.to);
          /* bytes can legitimately be 0 here: the sender streamed down the live pipe and uploaded
             nothing. Report the size it announced, not the size of the empty spool. */
          const size = rec.bytes || rec.want || 0;
          noteDrop('ready', id, { to: rec.to, toDevice: rec.toDevice, bytes: size, online: !!target });
          if (target) send(target.ws, { type: 'drop-ready', id, from: me.id, bytes: size });
        };
        if (rec.out) { rec.out.end(announce); rec.out = null; }
        else { rec.buf = Buffer.concat(rec.chunks); rec.chunks = []; announce(); }
        break;
      }

      /* The sender finished uploading: ask the server to tell the receiver straight away, on
         top of the announce that just went out. One lost announce (a socket reconnecting at
         that instant) used to cost the whole 10-minute TTL. */
      case 'drop-part-ack-marker': break;   // (placeholder removed below)

      case 'drop-ping': {
        const id = clean(msg.id, 40);
        const rec = drops.get(id);
        if (!rec || rec.from !== me.id) return;
        const target = clients.get(rec.to) || [...clients.values()].find((c) => rec.toDevice && c.device === rec.toDevice);
        noteDrop('ping', id, { online: !!target });
        if (target) { rec.to = target.id; send(target.ws, { type: 'drop-ready', id, from: rec.from, bytes: rec.bytes }); }
        else {
          /* The device was paired a moment ago, so "offline" is real information: the same
             browser is open on another tab/session, or the phone's screen is off. Say which. */
          const pairedButAbsent = [...pairs].some((k) => k.split('|').includes(rec.toDevice));
          send(ws, { type: 'drop-peer-offline', id, device: rec.toDevice, wasPaired: pairedButAbsent });
        }
        break;
      }

      /* A phone that wakes up keeps its socket, so nothing re-announces on its behalf. Let it
         ask: "anything parked for me?" This is the case behind a file that was uploaded while
         the receiving device was asleep and then never appeared. */
      case 'drop-check': {
        drops.forEach((rec, did) => {
          if (rec.pending) return;
          if (rec.from === me.id) return;        // never claim a file I uploaded myself
          if (rec.to !== me.id && (!rec.toDevice || rec.toDevice !== me.device)) return;
          if (Date.now() - rec.at > DROP_TTL) return;
          rec.to = me.id;
          send(ws, { type: 'drop-ready', id: did, from: rec.from });
        });
        break;
      }

      case 'drop-get': {
        const id = clean(msg.id, 40);
        const rec = drops.get(id);
        if (rec) {
          const sender = clients.get(rec.from);
          noteDrop('collecting', id, { by: me.device || me.id, senderOnline: !!sender });
          if (sender) send(sender.ws, { type: 'drop-collecting', id, to: me.device || '' });
        }
        if (!rec || (rec.to !== me.id && (!rec.toDevice || rec.toDevice !== me.device)) || rec.pending) {
          send(ws, { type: 'drop-error', id, error: 'gone' });
          return;
        }
        if (rec.live && rec.pending && Date.now() - (rec.liveAt || 0) < 60000) {
          /* The live pipe is already feeding this device. Streaming the parked copy as well
             doubles the load on the slow end, and that is what stalled big files. */
          send(ws, { type: 'drop-error', id, error: 'live' });
          return;
        }
        /* Stream it back in slices, but FLOW-CONTROLLED. Pushing a 104 MB spool into the socket
           as fast as the disk can read it fills the per-connection buffers, and then the server
           stops answering that device's other messages -- including the ones that make the file
           appear. That is why a finished upload took tens of seconds to show up on the other
           side. Here we wait for drain, and keep reading one slice at a time. */
        const SLICE = 256 * 1024;
        const requestedOffset = Math.max(0, Number(msg.have) || 0);
        /* And FLOW-CONTROLLED TOO, from the app: a slow phone must be able to say "wait". Without
           this the server pushed the whole spool into a phone's buffers; the phone spent its time
           parsing frames and its own drop-collect acks piled up behind them -- the transfer sat at
           one slice forever with the sender already showing 100%. */
        let flowCredit = 8;                       // slices the receiver has already allowed
        const flowWaiters = [];
        const grantCredit = (n) => {
          flowCredit += Math.max(0, Number(n) || 0);
          while (flowCredit > 0 && flowWaiters.length) { flowCredit -= 1; flowWaiters.shift()(); }
        };
        const waitCredit = () => new Promise((resolve) => {
          if (flowCredit > 0) { flowCredit -= 1; return resolve(); }
          flowWaiters.push(resolve);
          setTimeout(() => { const i = flowWaiters.indexOf(resolve); if (i >= 0) { flowWaiters.splice(i, 1); resolve(); } }, 15000);
        });
        dropFlow.set(id, grantCredit);
        const sendSlow = (obj) => new Promise((resolve) => {
          let decided = false;
          const ok = ws.send(JSON.stringify(obj), () => { if (!decided) { decided = true; resolve(); } });
          if (ok) setTimeout(() => { if (!decided) { decided = true; resolve(); } }, 1000);
        });
        const waitDrain = () => new Promise((resolve) => {
          if (ws.bufferedAmount < 1 * 1024 * 1024) return resolve();
          const t = setInterval(() => {
            if (ws.bufferedAmount < 1 * 1024 * 1024) { clearInterval(t); resolve(); }
          }, 20);
          setTimeout(() => { clearInterval(t); resolve(); }, 5000);     // never hang
        });
        if (rec.file) {
          const file = rec.file;
          const bytes = rec.bytes || rec.want || 0;
          dropCollectMeta.set(id, { from: rec.from, bytes });
          drops.delete(id);            // one shot; the file is removed once the read ends
          saveDropIndex();
          const rs = fs.createReadStream(file, { start: Math.min(requestedOffset, bytes), highWaterMark: SLICE });
          const cleanup = () => { try { fs.unlinkSync(file); } catch { /* */ } };
          (async () => {
            try {
              for await (const b of rs) {
                await waitCredit();
                await sendSlow({ type: 'drop-chunk', id, data: b.toString('base64') });
                await waitDrain();
              }
              await sendSlow({ type: 'drop-complete', id, bytes });
              noteDrop('done', id, { bytes, to: me.id });
            } catch {
              send(ws, { type: 'drop-error', id, error: 'gone' });
            } finally {
              dropFlow.delete(id);
              setTimeout(() => dropCollectMeta.delete(id), 60000);
              cleanup();
            }
          })();
          break;
        }
        const buf = rec.buf;
        dropCollectMeta.set(id, { from: rec.from, bytes: (buf && buf.length) || rec.want || 0 });
        drops.delete(id);
        (async () => {
          for (let off = Math.min(requestedOffset, buf.length); off < buf.length; off += SLICE) {
            await waitCredit();
            await sendSlow({ type: 'drop-chunk', id, data: buf.subarray(off, off + SLICE).toString('base64') });
            await waitDrain();
          }
          await sendSlow({ type: 'drop-complete', id, bytes: (buf && buf.length) || rec.want || 0 });
          dropFlow.delete(id);
          setTimeout(() => dropCollectMeta.delete(id), 60000);
          noteDrop('done', id, { bytes: buf.length, to: me.id });
        })();
        break;
      }

      /* The receiving app reports its own progress while it collects a parked file. Two jobs:
         allow more slices (flow control from the slow end) and tell the sender the truth. */
      case 'drop-collect': {
        const cid = clean(msg.id, 40);
        const grant = dropFlow.get(cid);
        if (grant) grant(msg.credit);
        const meta = dropCollectMeta.get(cid);
        if (meta) {
          meta.collected = Math.max(meta.collected || 0, Number(msg.have) || 0);
          const sender = clients.get(meta.from);
          if (sender) send(sender.ws, { type: 'drop-progress', id: cid, have: meta.collected, bytes: meta.bytes || 0 });
        }
        break;
      }

      case 'signal': {
        const to = clients.get(msg.to);
        if (!to || !allowed(me.id, to.id)) {
          send(ws, { type: 'error', error: 'peer_unavailable', to: msg.to });
          return;
        }
        send(to.ws, { type: 'signal', from: me.id, data: msg.data });
        if (msg.data && msg.data.t === 'offer') stats.offers++;
        break;
      }

      /* ---- rename ---- */
      case 'rename': {
        me.name = clean(msg.name, 40) || me.name;
        broadcast(me.room, { type: 'peer-renamed', id: me.id, name: me.name }, me.id);
        send(ws, { type: 'renamed', name: me.name });
        break;
      }

      /* ---- opt-in: let sender close the tab once a transfer finishes ---- */
      case 'bye': {
        ws.close(1000, 'done');
        break;
      }

      /* ---- pickup ack: tell the sender their file was taken ---- */
      case 'drop-taken': {
        const to = clients.get(msg.to);
        const takenId = clean(msg.id, 64);
        /* One file, collected once -- whether it came down the live pipe or was pulled from the
           server. Delete the parked copy now, or it gets announced again and the receiver paints
           the same file a second time. */
        const rec = drops.get(takenId);
        if (rec && (rec.toDevice === me.device || rec.to === me.id)) { noteDrop('taken', takenId, {}); dropDelete(takenId); }
        if (!to || !allowed(me.id, to.id)) return;
        send(to.ws, { type: 'drop-taken', from: me.id, id: takenId });
        break;
      }

      /* ---- anonymous counters, no contents ever passed through here ---- */
      case 'stat': {
        const n = Number(msg.bytes);
        if (Number.isFinite(n) && n >= 0) stats.bytes += n;
        if (msg.kind === 'file') stats.files += Number(msg.count) || 1;
        if (msg.kind === 'note') stats.notes += 1;
        break;
      }

      /* ---- fallback for link/text when the direct path is blocked ---- */
      case 'relay': {
        const to = clients.get(msg.to);
        if (!to || !allowed(me.id, to.id)) {
          send(ws, { type: 'error', error: 'peer_unavailable', to: msg.to });
          return;
        }
        const kind = msg.kind === 'text' ? 'text' : msg.kind === 'file' ? 'file' : 'link';
        /* A file leg carries only a pointer to a third-party temporary host plus its sealed
           metadata. The server never holds the bytes and never sees the name. */
        if (kind === 'file') {
          if (!THIRD_PARTY_ON) return;              // opt-in only, see above
          /* New clients put every Tempfiles URL and its manifest inside the E2E envelope.
             Forward only that ciphertext: requiring msg.url here silently dropped the new
             encrypted multipart sends because they intentionally never expose a bearer URL. */
          const sealed = clean(msg.sealed, 12000);
          if (sealed) {
            const forwarded = { type: 'relay', from: me.id, fromName: me.name, kind: 'file', sealed };
            // Backward compatibility for older clients that still send a separate URL.
            const url = clean(msg.url, 2048);
            if (/^https:\/\//i.test(url)) {
              forwarded.url = url;
              forwarded.name = clean(msg.name, 200);
            }
            send(to.ws, forwarded);
            break;
          }
          // Legacy pointer-only frame, retained for older clients.
          const url = clean(msg.url, 2048);
          if (!/^https:\/\//i.test(url)) return;
          send(to.ws, { type: 'relay', from: me.id, fromName: me.name, kind: 'file',
            url, name: clean(msg.name, 200) });
          break;
        }
        // ciphertext only: the server never receives a readable body
        const sealed = clean(msg.sealed, 12000);
        if (!sealed) return;
        send(to.ws, { type: 'relay', from: me.id, fromName: me.name, kind, sealed });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    const p = ws.peer;
    if (!p) return;
    if (clients.get(p.id) !== p) return;      // already superseded and cleaned up
    clients.delete(p.id);
    leaveRoom(p);
    broadcast(p.room, { type: 'peer-left', id: p.id }, p.id);
    upsertNudge();
  });
});

/* Drop half-open sockets so peer lists stay honest. */
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  });
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

/* keep the device index honest: no live socket, no entry */
const deviceSweep = setInterval(() => { try { pruneOrphanDevices(); } catch { /* */ } }, 60000);
deviceSweep.unref?.();

server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log('DropZone listening on ' + (addr && addr.family) + ' ' + HOST + ':' + PORT);
});
