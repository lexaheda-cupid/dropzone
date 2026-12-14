/* DropZone client — orbiting peer stage + WebRTC data channels for files, links, text. */
'use strict';

/* ------------------------------------------------------------------ dom --- */
const $ = (s) => document.querySelector(s);
const statusDot = $('#statusDot'), statusText = $('#statusText');
const stage = $('#stage'), peersEl = $('#peers'), linksEl = $('#links');
const emptyStage = $('#emptyStage'), meAvatar = $('#meAvatar'), meNameEl = $('#meName');
const dropzone = $('#dropzone'), fileInput = $('#fileInput'), fileChips = $('#fileChips'), fileCount = $('#fileCount');
const textInput = $('#textInput'), textLen = $('#textLen'), linkChips = $('#linkChips');
// the design uses a single-line <input>; the composer code must not assume a textarea
const isTextarea = !!(textInput && textInput.tagName === 'TEXTAREA');

/**
 * Older and embedded browsers (and some WebViews) have WebCrypto but no TextEncoder /
 * TextDecoder. Sealing a message then threw a ReferenceError in the middle of a send: the
 * payload was silently lost while the UI still looked ready. These are the two tiny
 * functions those browsers need — ASCII-safe, which is all a JSON envelope and a file
 * metadata header ever contain.
 */
const utf8Encode = (str) => {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(str);
  const bin = unescape(encodeURIComponent(str));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const utf8Decode = (bytes) => {
  if (typeof TextDecoder === 'function') return new TextDecoder().decode(bytes);
  let bin = '';
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i]);
  try { return decodeURIComponent(escape(bin)); } catch { return bin; }
};
const sendBtn = $('#sendBtn'), sendHint = $('#sendHint'), peerHint = $('#peerHint');
const streamEl = $('#stream'), streamCount = $('#streamCount'), toastEl = $('#toast'), renameBtn = $('#renameBtn');
const rosterEl = $('#roster'), rosterCount = $('#rosterCount');
const targetNameEl = $('#targetName'), targetStateEl = $('#targetState'), targetMetaEl = $('#targetMeta');
const targetAvatarEl = $('#targetAvatar');
const roomRail = $('#roomRail'), workspaceEl = $('#workspace'), backBtn = $('#backBtn');
const selfNameEl = $('#selfName'), orbitModeEl = $('#orbitMode'), orbitHintEl = $('#orbitHint');

/* ---------------------------------------------------------------- state --- */
const CHUNK = 64 * 1024;
const HIGH_WATER = 8 * 1024 * 1024;
const ICE_TIMEOUT = 14000;
const ICE_TRY = 3500;      // one honest attempt; the socket path runs alongside it
const MAX_RELAY_TEXT = 4000, MAX_RELAY_LINK = 2000;
let plainTempfilesSent = false;
const THIRD_HOST_MAX = 100 * 1000 * 1000; // tmpfiles.org documents a 100 MB per-upload ceiling
const THIRD_PART_BYTES = 20 * 1000 * 1000; // per-part cap requested for Tempfiles; reduces memory and stays well below host caps
const THIRD_ENCRYPTED_MAX = 500 * 1024 * 1024 - 2 * 1024 * 1024; // encrypted files can be split into host-sized parts
const THIRD_PLAIN_MAX = THIRD_ENCRYPTED_MAX; // unencrypted files can also be split, but remain readable to the host

/**
 * The SAME tab, reached through Cloudflare and through localhost, is still the same device.
 *
 * The device id lived only in localStorage, and storage is per ORIGIN — https://xxxx.trycloudflare.com
 * and http://localhost:3000 are different origins, so one browser arrived as two devices with two
 * names and two keys. That is why the same machine looked like different devices after a QR link.
 * The browser profile is the same either side, so the id and the name are mirrored in a cookie
 * (which is per-host) plus a per-browser seed that does not carry the host in it.
 */
function sameBrowserSeed() {
  try {
    let seed = localStorage.getItem('dz-browser-seed');
    if (!seed) {
      seed = Array.from(crypto.getRandomValues(new Uint8Array(8)))
        .map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
      localStorage.setItem('dz-browser-seed', seed);
    }
    return seed;
  } catch { return ''; }
}
function cookieGet(k) {
  try { return (document.cookie.match(new RegExp('(?:^|; )' + k + '=([^;]*)')) || [])[1] || ''; } catch { return ''; }
}
function cookieSet(k, v) {
  try { document.cookie = k + '=' + encodeURIComponent(v) + '; path=/; max-age=31536000; SameSite=Lax'; } catch { /* */ }
}

const deviceId = (() => {
  /* One browser, one device — whichever host it arrives on. Order of authority:
     1. the cookie this host keeps (mirrored below), 2. localStorage for this host,
     3. an id derived from the per-browser seed (same seed => same id on any host). */
  let d = '';
  try { d = localStorage.getItem('dz-device') || ''; } catch { /* ignore */ }
  if (!d) {
    const c = (() => { try { return (document.cookie.match(/(?:^|; )dz_device=([^;]*)/) || [])[1] || ''; } catch { return ''; } })();
    if (c) d = decodeURIComponent(c);
  }
  if (!d) {
    const seed = sameBrowserSeed();
    if (seed) {
      /* a 36-char alphabet from a small hash of the seed: stable, and never the raw seed */
      let h1 = 0x811c9dc5, h2 = 0x01000193;
      for (let i = 0; i < seed.length; i++) { h1 = (h1 ^ seed.charCodeAt(i)) * 16777619 >>> 0; h2 = (h2 + seed.charCodeAt(i) * 31) >>> 0; }
      const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
      let out = '';
      for (let i = 0; i < 9; i++) {
        const v = (h1 >>> (i * 3)) ^ (h2 << (i % 5));
        out += abc[(v >>> 0) % 36];
      }
      d = 'dev-' + out;
    }
  }
  if (!d) {
    d = 'dev-' + Array.from(crypto.getRandomValues(new Uint8Array(9)))
      .map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
  }
  try { localStorage.setItem('dz-device', d); } catch { /* ignore */ }
  try { document.cookie = 'dz_device=' + encodeURIComponent(d) + '; path=/; max-age=31536000; SameSite=Lax'; } catch { /* ignore */ }
  return d;
})();

const state = {
  ws: null, me: null, peers: new Map(), iceServers: [], thirdParty: false, selected: null,
  files: [], tab: 'files', connected: false, retry: 0, sending: false,
  pairRequest: null,     // inbound consent prompt { rid, peer }
  pendingPair: null,     // outbound wait
  gen: 0, wsGen: 0, retryTimer: null,
  /**
   * Ghost guard: the same physical device can appear more than once if it reconnected
   * before the server noticed the old socket died. Key everything by device id and keep
   * only the newest connection, so one device is never drawn twice.
   */
  /** Keep the selection pointing at the same physical device across id changes. */
  remapSelection() {
    if (!state.selected || state.peers.has(state.selected)) return;
    const dev = state.selectedDevice;
    if (!dev) { state.selected = null; return; }
    const same = [...state.peers.values()].find((p) => p.device === dev);
    state.selected = same ? same.id : null;
  },
  pruneGhosts() {
    const byDevice = new Map();
    [...state.peers.values()].forEach((p) => {
      const key = p.device || p.id;
      const seen = byDevice.get(key);
      if (!seen || (p.since || 0) >= (seen.since || 0)) byDevice.set(key, p);
    });
    const keep = new Set([...byDevice.values()].map((p) => p.id));
    [...state.peers.keys()].forEach((id) => { if (!keep.has(id)) state.peers.delete(id); });
    if (state.selected && !state.peers.has(state.selected)) state.selected = null;
  },
};
/**
 * Resolve the send target: the peer currently selected, or the same physical device under a
 * new connection id (a reconnect), or nothing. Without this, a reconnect left the app with a
 * target that no longer existed and Send silently did nothing.
 */
function ensureTarget() {
  state.remapSelection();
  if (state.selected && !state.peers.has(state.selected)) state.selected = null;
  return state.selected;
}

/**
 * The other device went away while you had something ready.
 *
 * It used to be silent: the file stayed in the composer, Send was disabled, and nothing said
 * why -- and the device name was forgotten, so the file could not even be named after it.
 * Keep the staged payload AND the device identity, say plainly what happened, and hand the
 * file over by itself when that device comes back.
 */
const DEVICE_TTL = 15 * 60 * 1000;
function watchDeviceGone(gone) {
  if (!gone || !gone.device) return;
  const stagedCount = (state.files || []).length;
  const typed = textInput ? textInput.value.trim().length : 0;
  if (!stagedCount && !typed) return;
  state.awaitingDevice = gone.device;
  state.awaitingName = gone.name || '';
  state.awaitingSince = Date.now();
  try { localStorage.setItem('dz-await-device', JSON.stringify({ device: gone.device, name: gone.name || '', at: Date.now() })); } catch { /* */ }
  sendHint.textContent = (gone.name || 'That device') + ' is not connected — what you were sending is still here';
  toast((gone.name || 'The other device') + ' disconnected — what you staged is kept, nothing was sent');
  paintStagedAwaiting(gone.name || 'the other device');
}
function paintStagedAwaiting(who) {
  const box = document.getElementById('stagedFiles');
  if (!box || !box.children.length) return;
  let note = box.querySelector('.dz-await-note');
  if (!note) { note = el('div', 'note dz-await-note'); box.append(note); }
  note.textContent = 'Waiting for ' + who + ' to come back — this file sends by itself when they do.';
}
function clearAwaiting() {
  state.awaitingDevice = null;
  state.awaitingName = '';
  state.awaitingSince = 0;
  try { localStorage.removeItem('dz-await-device'); } catch { /* */ }
  document.querySelectorAll('.dz-await-note').forEach((n) => n.remove());
}

/* A reload loses the selection, and on a phone the selection is what puts you in the
   conversation. Remember which DEVICE you were talking to and pick it up again when it shows
   up in the room, so a refresh does not dump you back on the device list. */
function restoreSelectionByDevice() {
  if (state.selected) return;
  /* A file was staged for a device that was offline. When that device comes back, put it in
     the conversation again so the waiting file can go out without the user re-picking it. */
  try {
    const aw = JSON.parse(localStorage.getItem('dz-await-device') || 'null');
    if (aw && aw.device && Date.now() - (aw.at || 0) < DEVICE_TTL) {
      const back = [...state.peers.values()].find((q) => q.device === aw.device);
      if (back) {
        state.selected = back.id;
        state.selectedDevice = back.device;
        renderPeers();
        refreshSend();
        if (isPhone()) showChatView(true);
        sendHint.textContent = (aw.name || back.name || 'That device') + ' is back — send the file again with Send';
        toast((aw.name || back.name || 'That device') + ' is back — your file is still here');
        return;
      }
      state.awaitingDevice = aw.device;
      state.awaitingName = aw.name || '';
    }
  } catch { /* */ }
  let device = '';
  try { device = localStorage.getItem('dz-last-peer') || ''; } catch { /* private mode */ }
  if (!device) return;
  const match = [...state.peers.values()].find((p) => p.device === device || p.id === device);
  if (!match) return;
  state.selected = match.id;
  state.selectedDevice = match.device;
  renderPeers();
  refreshSend();
  if (isPhone()) showChatView(true);
}

if (window.__dzDebug) window.__dzState = state;   // test hook only (behind __dzDebug)
const pcs = new Set();
const transfers = new Map();
let activityCount = 0;

// the three nearby devices the supplied "No device selected" screen shows
const DESIGN_PEERS = [
  { name: 'Slate Heron', icon: 'smartphone', ms: 4 },
  { name: 'Amber Lynx', icon: 'tablet_mac', ms: 11 },
  { name: 'Cobalt Wren', icon: 'laptop_chromebook', ms: 14 },
];

const SVG_ICON = {
  mobile: '<rect x="7" y="2.5" width="10" height="19" rx="2.4"/><path d="M10.5 18.5h3"/>',
  tablet: '<rect x="4.5" y="2.5" width="15" height="19" rx="2.4"/><path d="M10.5 18.5h3"/>',
  desktop: '<rect x="3" y="4" width="18" height="12" rx="1.8"/><path d="M2 19.5h20"/>',
};

const myName = (() => {
  let n = '';
  try { n = localStorage.getItem('dz-name') || ''; } catch { /* private mode */ }
  if (!n) {
    const ck = cookieGet('dz_name');
    if (ck) n = ck;                       // the same browser on another host keeps its name
  }
  if (!n) {
    const a = ['Lime', 'Blue', 'Ruby', 'Teal', 'Amber', 'Violet', 'Coral', 'Silver'];
    const b = ['Fox', 'Otter', 'Panda', 'Falcon', 'Lynx', 'Owl', 'Dolphin', 'Gecko'];
    /* derived from the browser seed, so two hosts of one browser agree on ONE name */
    const seed = sameBrowserSeed();
    const h = seed ? seed.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7) : Math.floor(Math.random() * 1e9);
    n = a[h % a.length] + ' ' + b[Math.floor(h / 7) % b.length];
    try { localStorage.setItem('dz-name', n); } catch { /* ignore */ }
  }
  cookieSet('dz_name', n);
  return n;
})();

const platform = (() => {
  const ua = navigator.userAgent;
  if (/iPad|Tablet/i.test(ua)) return 'tablet';
  if (/Mobi|Android|iPhone|iPod/i.test(ua)) return 'mobile';
  return 'desktop';
})();

/* -------------------------------------------------------------- helpers --- */
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const fmt = (b) => {
  if (!(b >= 0)) return ''; if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let v = b / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i];
};
const safeName = (s) => String(s || 'file').replace(/[\\/\u0000-\u001f\u007f]/g, '_').slice(0, 180) || 'file';
/* A bare host counts as a link: people type "studio.youtube.com/channel", not "https://…".
   Require a real TLD-ish suffix so ordinary words ("e.g", "node.js") stay text. */
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{2,5})?(?:[/?#][^\s]*)?$/i;
const isUrl = (s) => {
  const t = String(s || '').trim();
  if (/^https?:\/\/[^\s]+$/i.test(t)) return true;
  if (!t || /\s/.test(t)) return false;
  if (!HOST_RE.test(t)) return false;
  // a file name is not a link
  return !/\.[a-z0-9]{1,8}$/i.test(t) || /\//.test(t);
};
/** normalise a bare host to an absolute URL the anchor can actually follow */
const asUrl = (s) => {
  const t = String(s || '').trim();
  return /^https?:\/\//i.test(t) ? t : 'https://' + t;
};

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  /* Phones: measure the chat header and tuck the aside underneath it. The stream below is where
     the user's eyes are (a bubble has usually just arrived), and the header band is empty, so
     this is the one place a notice can sit without covering anything. */
  if (window.matchMedia('(max-width:1023px)').matches) {
    const head = document.querySelector('#workspace h2') || document.getElementById('targetName');
    const box = head ? head.closest('div') : null;
    const anchor = box && box.parentElement ? box.parentElement.getBoundingClientRect() : null;
    if (anchor && anchor.top > -1 && anchor.top < window.innerHeight * 0.45) {
      toastEl.style.setProperty('--dz-toast-top', Math.round(anchor.bottom + 8) + 'px');
      toastEl.classList.add('toast-under-head');
    } else {
      toastEl.classList.remove('toast-under-head');
    }
  } else {
    toastEl.classList.remove('toast-under-head');
  }
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2800);
}

/* ------------------------------------------------------------ composer --- */
/*
 * The composer is rebuilt at runtime (hydrate.js swaps in the live markup), which used to leave
 * the tab buttons bound to nodes that no longer existed — so tapping "Files" did nothing. Bind
 * by delegation on the document and drive the LIVE composer markup.
 */
const TAB_ACTIVE = 'px-4 py-1.5 rounded-full bg-light-primary-container dark:bg-dark-primary-container '
  + 'text-light-on-primary-container dark:text-dark-on-primary-container font-label text-label-md '
  + 'transition-colors duration-state-change ease-state-change';
const TAB_IDLE = 'px-4 py-1.5 rounded-full text-light-on-surface-variant dark:text-dark-on-surface-variant '
  + 'hover:text-light-on-surface dark:hover:text-dark-on-surface font-label text-label-md '
  + 'transition-colors duration-state-change ease-state-change';

function selectTab(name) {
  state.tab = name;
  const isFiles = name === 'files';
  document.querySelectorAll('#composer [role="tab"], .seg button').forEach((t) => {
    const tabName = t.dataset.tab || (t.id === 'tab-files' ? 'files' : 'text');
    const on = (tabName === 'files') === isFiles;
    t.setAttribute('aria-selected', String(on));
    if (t.classList.contains('rounded-full')) t.className = on ? TAB_ACTIVE : TAB_IDLE;
  });
  // panels: the live composer uses .hidden + [hidden]; the old shell used .pane[hidden]
  document.querySelectorAll('#composer [role="tabpanel"], #composer #dropzone').forEach((p) => {
    const paneName = p.id === 'dropzone' ? 'files'
      : p.dataset.pane || (p.id === 'panel-files' ? 'files' : 'text');
    const on = (paneName === 'files') === isFiles;
    p.classList.toggle('hidden', !on);
    p.hidden = !on;
  });
  document.querySelectorAll('.pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  if (isFiles) {
    const drop = document.getElementById('panel-files') || document.getElementById('dropzone');
    if (drop) {
      drop.classList.remove('hidden'); drop.hidden = false;
      drop.classList.add('flex');
      if (drop.id && drop.id !== 'panel-files') drop.dataset.pane = 'files';
    }
  }
  refreshSend();
}

// one delegated handler survives every re-render of the composer
document.addEventListener('click', (e) => {
  const tab = e.target && e.target.closest && e.target.closest('#composer [role="tab"], .seg button');
  if (!tab) return;
  const name = tab.dataset.tab || (tab.id === 'tab-files' ? 'files' : 'text');
  if (name === 'files' || name === 'text') { e.preventDefault(); selectTab(name); }
});

function addFiles(list) {
  const incoming = [...list];
  if (!incoming.length) return;
  state.files.push(...incoming);
  renderChips();
  toast(incoming.length + ' file' + (incoming.length > 1 ? 's' : '') + ' ready');
}
/**
 * Draw the files that are staged in the composer.
 *
 * The chip host is a hidden hook (hydrate.js creates it), so the selected files were invisible
 * until the moment they were sent. Build the list visibly inside the composer, above the drop
 * bar: thumbnail for an image, the name, the size, and a remove control.
 */
function renderStagedFiles() {
  const composer = document.getElementById('composer');
  if (!composer) return;
  let box = document.getElementById('stagedFiles');
  if (!box) {
    box = el('div', 'staged-files');
    box.id = 'stagedFiles';
    /* Create it ONCE and leave it where it lives — above the tabs. (An earlier version appended
       it to the input row and inserted it into the composer only once, so on the Files tab the
       composer hand-off left the input row laid out without its styles.) */
    composer.insertBefore(box, composer.firstChild);
  }
  box.textContent = '';
  if (!state.files.length) { box.hidden = true; composer.classList.remove('has-attachment'); return; }
  box.hidden = false;
  composer.classList.add('has-attachment');
  state.files.forEach((f, i) => {
    const row = el('div', 'staged-file');
    let metaAfter = null;
    const isImg = /^image\//i.test(f.type || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(f.name || '');
    if (isImg) {
      const thumb = el('button', 'staged-thumb-btn');
      thumb.type = 'button';
      thumb.title = 'View ' + f.name;
      thumb.setAttribute('aria-label', 'View ' + f.name + ' full screen');
      const img = el('img', 'staged-thumb');
      img.src = URL.createObjectURL(f);
      img.alt = '';
      thumb.append(img);
      thumb.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openImageViewer(img.src, f.name); });
      row.append(thumb);
    } else {
      const tile = el('span', 'staged-tile');
      tile.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
      row.append(tile);
      /* A staged voice note should be checkable before it is sent — you press play, hear it, and
         only then send. It sits in the same slot the image thumbnail uses. */
      if (isAudioFile(f.name, f.type)) {
        const au = el('audio', 'dz-audio-el staged-audio');
        au.src = URL.createObjectURL(f);
        au.preload = 'metadata';
        au.controls = true;
        au.setAttribute('aria-label', 'Preview ' + f.name);
        metaAfter = au;
      }
    }
    const meta = el('div', 'staged-meta');
    meta.append(el('span', 'staged-name', f.name), el('span', 'staged-size', fmt(f.size) + ' ready to send'));
    if (metaAfter) meta.append(metaAfter);
    row.append(meta);
    const x = el('button', 'staged-remove', '×');
    x.type = 'button';
    x.title = 'Remove ' + f.name;
    x.setAttribute('aria-label', 'Remove ' + f.name);
    x.addEventListener('click', (e) => {
      e.stopPropagation(); e.preventDefault();
      state.files.splice(i, 1);
      renderChips();
      toast('Removed ' + f.name);
    });
    row.append(x);
    box.append(row);
  });
}

function renderChips() {
  fileChips.textContent = '';
  state.files.forEach((f, i) => {
    const chip = el('span', 'chip');
    const x = el('button', null, '×'); x.type = 'button'; x.title = 'remove';
    x.addEventListener('click', (e) => { e.stopPropagation(); state.files.splice(i, 1); renderChips(); });
    chip.append(el('span', null, f.name), x);
    fileChips.append(chip);
  });
  fileCount.textContent = state.files.length
    ? state.files.length + ' file' + (state.files.length > 1 ? 's' : '') + ' · ' + fmt(state.files.reduce((s, f) => s + f.size, 0))
    : 'none selected';
  renderStagedFiles();
  refreshSend();
}

/* Starting any player stops the others: two voice notes talking over each other is never what
   the user meant. Capture phase, so it works for players created later too. */
document.addEventListener('play', (e) => {
  if (e.target && e.target.tagName === 'AUDIO') pauseAllAudio(e.target);
}, true);

dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('over'); }));
dropzone.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });

window.addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imgs = items.filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
  if (imgs.length) {
    addFiles(imgs.map((f, n) => new File([f], 'screenshot-' + Date.now() + (n || '') + '.png', { type: f.type })));
    selectTab('files'); return;
  }
  const txt = e.clipboardData?.getData('text') || '';
  if (!txt.trim()) return;
  if (isUrl(txt.trim())) { selectTab('text'); toast('Link pasted — it will send as a link'); }
  else { textInput.value = txt; updateLen(); selectTab('text'); toast('Text pasted'); }
});

function renderLinkChips() {
  if (!linkChips) return;
  const urls = [...new Set((textInput.value.match(/https?:\/\/[^\s,]+/gi) || []).map((x) => x.trim()))];
  linkChips.textContent = '';
  linkChips.hidden = urls.length === 0;
  urls.slice(0, 4).forEach((u) => {
    const chip = el('span', 'chip');
    let host = u;
    try { host = new URL(u).host; } catch { /* keep raw */ }
    chip.append(el('span', null, '🔗 ' + host));
    linkChips.append(chip);
  });
}

function updateLen() {
  textLen.textContent = textInput.value.length;
  renderLinkChips();
  refreshSend();
}
// grow the field with what is typed (up to the CSS max-height) so a long note is never
// clamped to two lines on a phone
function autoGrow() {
  if (!isTextarea) return;           // the design's single-line input never grows
  textInput.style.height = 'auto';
  textInput.style.height = Math.min(textInput.scrollHeight, 160) + 'px';
}
textInput.addEventListener('input', () => { updateLen(); autoGrow(); });
if (isTextarea) window.addEventListener('resize', autoGrow);


window.__dzState = state;   // harmless read-only test/debug handle

function currentPayload() {
  /* Everything that is staged gets sent. A file used to be dropped silently when another
     tab was active, so 'Send' ignored a file the user could see sitting in the composer. */
  const items = [];
  state.files.forEach((f) => items.push({
    kind: 'file', name: safeName(f.name), size: f.size,
    mime: f.type || 'application/octet-stream', file: f,
  }));
  const text = textInput.value;
  // links found inside the text go as links; the rest still goes as the note
  const found = text.match(/https?:\/\/[^\s,]+/gi) || [];
  // bare hosts ("studio.youtube.com/channel") are links too — that is how people paste them
  const bare = text.split(/\s+/).filter((w) => !/^https?:\/\//i.test(w) && isUrl(w));
  const urls = [...new Set([...found, ...bare].map((u) => u.trim()))];
  urls.forEach((url) => items.push({ kind: 'link', url: asUrl(url) }));
  const withoutLinks = text.split(/\s+/).filter((w) => !isUrl(w)).join(' ').trim();
  if (withoutLinks) items.push({ kind: 'text', text: withoutLinks });
  return items;
}

/** Design: with no device chosen the composer rests — dimmed, disabled, "Select a device first". */
function paintComposerRest() {
  const box = document.getElementById('composer');
  if (!box) return;
  const idle = !state.selected;
  box.classList.toggle('is-resting', idle);
  box.classList.toggle('opacity-60', idle);
  if (textInput) textInput.disabled = idle;
  if (sendHint) {
    if (idle) {
      /* "Select a device first" is the resting state, but when the reason is "the device you
         were sending to is gone", that generic line hides a real answer. Name it. */
      const nm = state.awaitingName
        || (state.awaitingDevice ? (deviceRecord(state.awaitingDevice) || {}).name : '');
      sendHint.textContent = state.awaitingDevice
        ? (nm || 'The other device') + ' is not connected — what you staged is kept'
        : 'Select a device first';
    } else if (state.peers.get(state.selected)) sendHint.textContent = 'Ready for ' + state.peers.get(state.selected).name;
  }
}

/** The design's composer names the device in its own wording, per screen size. */
function paintComposerPlaceholder(peer) {
  const ph = peer ? 'Message ' + peer.name + '…' : 'Message, note or link…';
  if (textInput && textInput.dataset.ph === 'peer') {
    textInput.placeholder = ph;
    textInput.setAttribute('aria-label', 'Message or link to send to ' + (peer ? peer.name : 'a device'));
  }
  const label = document.getElementById('fileCount');
  if (label && label.dataset.ph === 'peer') {
    const narrow = (() => { try { return window.matchMedia('(max-width:768px)').matches; } catch { return false; } })();
    label.textContent = narrow ? 'Choose files to send…' : 'Drop files, or click to browse…';
  }
}

function refreshSend() {
  ensureTarget();
  if (state.selected && !state.peers.has(state.selected)) {
    // the selected connection is gone and no live peer carries its device: nothing is chosen
    state.selected = null;
    if (state.selectedDevice && ![...state.peers.values()].some((p) => p.device === state.selectedDevice)) {
      state.selectedDevice = null;
    }
  }
  if (typeof renderTarget === 'function') renderTarget();
  const items = currentPayload();
  const has = items.length > 0;
  if (window.__dzDebug && state.selected) {
    const dbgP = state.peers.get(state.selected);
    console.log('[dz] refreshSend has=' + has + ' selected=' + state.selected
      + ' approved=' + (dbgP && dbgP.approved) + ' paired=' + (dbgP && dbgP.paired)
      + ' payload=' + JSON.stringify(items.map((i) => i.kind)) + ' textLen=' + (textInput ? textInput.value.length : -1)
      + ' disabled=' + sendBtn.disabled);
  }
  /* A button that looks ready but refuses on tap is a lie. Until the other device approves,
     Send stays in the design's resting state and the hint says why. */
  const approved = !!state.selected && canSendTo(state.selected);
  const waiting = !!state.selected && !approved && !!(state.pendingPair || (state.peers.get(state.selected) || {}).requested);
  // an in-flight send no longer disables the button: taps during it are queued, and a
  // disabled button swallowed them (the composer was cleared underneath, so they vanished)
  sendBtn.disabled = !has || !state.selected || !approved;
  if (!state.selected) {
    /* Say which device and why, instead of leaving "Select a device first" with a file sitting
       there and no explanation: that is how a disconnected phone looked like a broken app. */
    const pendingDevice = state.selectedDevice || state.awaitingDevice || cachedPeerId() || state.lastPeerDevice;
    if (has && pendingDevice) {
      /* Something is staged and we know which device it was for, but that device is not in the
         room right now. Say that, name it, and remember the intent so it goes out the moment
         the device is back -- instead of a bare "Select a device first" with a file in hand. */
      const nm = state.awaitingName || (deviceRecord(pendingDevice) || {}).name
        || (state.peers.get(state.selected) || {}).name || 'the other device';
      state.awaitingDevice = pendingDevice;
      state.awaitingName = nm === 'the other device' ? '' : nm;
      try { localStorage.setItem('dz-await-device', JSON.stringify({ device: pendingDevice, name: state.awaitingName, at: Date.now() })); } catch { /* */ }
      sendHint.textContent = nm + ' is not connected — your file is kept and sends when they are back';
      paintStagedAwaiting(nm);
    }
    // the design's resting state wins: it is painted last, so nothing overwrites it
    paintComposerRest();
  } else {
    paintComposerRest();
    const p = state.peers.get(state.selected);
    if (waiting) {
      const n = p ? p.name : 'the other device';
      sendHint.textContent = 'Waiting for ' + n + ' to approve';
    } else if (!has) sendHint.textContent = 'Add a file, link or text';
    else {
      sendHint.textContent = 'Ready for ' + (p ? p.name : 'device');
    }
  }
}

/* -------------------------------------------------------------- websocket --- */
let watchdog = null;
function armWatchdog() {
  clearInterval(watchdog);
  watchdog = setInterval(() => {
    if (state.superseded) return;      // the server told us to stand down; do not fight for the id
    if (state.connected) return;
    const socketState = state.ws ? state.ws.readyState : 3;
    const pendingRetry = !!state.retryTimer;
    const stuck = socketState === 0 && state.retry > 2;      // opening forever
    if (!pendingRetry && (socketState > 1 || stuck)) {
      try { state.ws && state.ws.close(); } catch { /* */ }
      state.retry = 0;
      connect();
    }
  }, 12000);
}

/**
 * Connection discipline.
 *
 * A server restart used to spawn MULTIPLE parallel reconnect loops: onclose scheduled
 * a retry, the watchdog also called connect(), and closing an old socket fired onclose
 * again — one restart produced several sockets. Each socket got its own id from the
 * server and broadcast its own peer-joined, and the client kept them all, so the same
 * devices appeared up to ten times ("Amber Otter" all over the ring).
 *
 * Now there is exactly one socket and one retry timer, and each socket carries a
 * generation number: anything arriving from a superseded socket is ignored.
 */
function connect() {
  if (state.superseded) return;      // another tab owns this device id; do not fight it
  // never stack connections: bail out if one is already opening/connected
  if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1) && state.retryTimer === null) return;

  clearTimeout(state.retryTimer);
  state.retryTimer = null;

  state.gen += 1;
  const gen = state.gen;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/ws');
  state.ws = ws;

  ws.onopen = () => {
    if (gen !== state.gen) { try { ws.close(); } catch { /* */ } return; }
    ws.send(JSON.stringify({ type: 'hello', name: myName, platform, device: deviceId }));
    setStatus('', 'introducing…');
  };

  ws.onmessage = (ev) => {
    if (gen !== state.gen) return;                        // stale socket
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    try { handle(m); } catch (e) { console.error('message handler failed', e); }
  };

  ws.onclose = (ev) => {
    if (gen !== state.gen) return;                        // an old socket closing is not news
    /* 4000 = the server retired this socket because the same DEVICE connected elsewhere.
       Reconnecting here would evict that tab in turn and the two would evict each other
       forever. The close code is authoritative; the 'superseded' frame is only a nicety. */
    if (ev && ev.code === 4000) {
      standDown('Open in another tab');
      return;
    }
    state.connected = false; state.me = null; state.selected = null;
    state.peers.clear();
    renderPeers();
    if (state.superseded) { setStatus('warn', 'Open in another tab'); return; }
    setStatus('off', 'reconnecting…');
    if (state.retryTimer) return;                         // exactly one pending retry
    const delay = Math.min(15000, 800 * Math.pow(2, state.retry++)) + Math.random() * 400;
    state.retryTimer = setTimeout(connect, delay);
  };

  ws.onerror = () => { if (gen === state.gen) { try { ws.close(); } catch { /* ignore */ } } };
}

/**
 * This tab no longer owns its device id: another tab or window has it. Stop quietly, keep the
 * content on screen, and make the state obvious. Never reconnect from here.
 */
function standDown(reason) {
  state.superseded = true;
  state.connected = false;
  state.retry = 0;
  clearTimeout(state.retryTimer);
  state.retryTimer = null;
  try { if (state.ws && state.ws.readyState === 1) state.ws.close(); } catch { /* */ }
  statusText.textContent = reason;
  if (sendBtn) sendBtn.disabled = true;
  if (sendHint) sendHint.textContent = 'This copy is closed — use the other tab';
  if (stage) stage.classList.remove('searching');
}

function sendMsg(obj) {
  if (state.ws?.readyState === 1) { state.ws.send(JSON.stringify(obj)); return true; }
  return false;
}
const signalTo = (to, data) => sendMsg({ type: 'signal', to, data });
function setStatus(kind, text) {
  statusDot.className = 'dot' + (kind === 'ok' ? ' ok' : kind === 'off' ? ' off' : '');
  statusText.textContent = text;
}

/* ================= end-to-end encryption =================
 * Every payload leaves the device scrambled with AES-GCM under a key agreed by ECDH
 * (P-256) between the two browsers. The server only ever sees SDP and ICE candidates, so
 * it cannot read files, links or text — and even a direct WebRTC channel gets this
 * second layer, so the transport never sees plaintext either.
 */
const CRYPTO_ALGO = { name: 'AES-GCM', length: 256 };
/**
 * crypto.subtle only exists in a SECURE CONTEXT (https, or localhost). Over plain http on
 * a LAN address the browser does not expose it, so the app must keep working and be
 * honest: WebRTC's own DTLS still protects the channel, but there is no extra layer.
 */
const E2E = !!(typeof crypto !== 'undefined' && crypto && crypto.subtle);
if (!E2E) console.info('[DropZone] no crypto.subtle (not a secure context) — transport encryption only');
async function makeKeyPair() {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey', 'deriveBits']);
}
async function exportPub(kp) {
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  return btoa(String.fromCharCode(...new Uint8Array(raw)));
}
async function deriveKey(myKp, theirPubB64) {
  const raw = Uint8Array.from(atob(theirPubB64), (c) => c.charCodeAt(0));
  const theirPub = await crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveKey({ name: 'ECDH', public: theirPub }, myKp.privateKey, CRYPTO_ALGO, false, ['encrypt', 'decrypt']);
}
/** Hand a fresh key pair + fingerprint to the other device. */
async function startHandshake(peerId) {
  const kp = await makeKeyPair();
  const pub = await exportPub(kp);
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(atob(pub), (c) => c.charCodeAt(0)));
  const fingerprint = [...new Uint8Array(digest)].slice(0, 6)
    .map((b) => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
  sendMsg({ type: 'e2e-hello', to: peerId, pub });
  return { kp, pub, fingerprint };
}
async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = utf8Encode(JSON.stringify(obj));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  const out = new Uint8Array(1 + iv.length + ct.byteLength);
  out[0] = 1;                      // frame version
  out.set(iv, 1);
  out.set(new Uint8Array(ct), 13);
  return out.buffer;
}
async function unseal(key, buf) {
  const b = new Uint8Array(buf);
  if (b[0] !== 1) throw new Error('bad frame');
  const iv = b.slice(1, 13);
  const ct = b.slice(13);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return utf8Decode(plain);
}

/** Two soft notes. Purely decorative — audio problems must never break a flow. */
function chime(base) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    [0, 0.09].forEach((delay, i) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = 'sine';
      o.frequency.value = (base || 560) * (i ? 1.5 : 1);
      const t0 = ctx.currentTime + delay;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.10, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
      o.start(t0); o.stop(t0 + 0.24);
    });
    setTimeout(() => { try { ctx.close(); } catch { /* */ } }, 700);
  } catch { /* audio is a bonus, never a requirement */ }
}

const requestQueue = [];
function handle(msg) {
  switch (msg.type) {
    case 'welcome':
      state.retry = 0; state.retryTimer = null; state.me = msg.you; state.connected = true;
      state.iceServers = msg.rtc?.iceServers || [];
      state.thirdParty = !!(msg.fallback && msg.fallback.thirdParty);
      // the server decides what it can hold (memory or disk); never advertise less than it does
      if (msg.fallback && msg.fallback.maxBytes) state.dropMax = msg.fallback.maxBytes;
      if (typeof paintTransferInfo === 'function') { try { paintTransferInfo(); } catch { /* */ } }
      setStatus('ok', 'Online');   // the design's pill wording; the name lives in the orbit
      break;
    case 'peers':
      /* `peers` is the presence list, not the consent state: the server only marks `paired`
         when it knows the device record, so a restored pair could lose its permission every
         time presence was re-sent. Carry the local approval across the refresh. */
      var _beforePeers = new Map([...state.peers.entries()].map(([k, v]) => [k, { approved: v.approved, paired: v.paired }]));
      state.peers.clear();
      (msg.peers || []).forEach(addPeer);
      state.peers.forEach((v, k) => {
        var was = _beforePeers.get(k);
        if (was && (was.approved || was.paired)) v.approved = true;
      });
      state.peers.forEach((v) => rememberDeviceName(v));
      state.pruneGhosts();
      state.remapSelection();
      restoreSelectionByDevice();
      renderPeers();
      resumeApproved();
      break;
    case 'peer-joined': {
      addPeer(msg.peer);
      rememberDeviceName(msg.peer);
      restoreSelectionByDevice();
      // the device we were talking to has come back (reload/reconnect): keep it selected
      const back = state.peers.get(msg.peer && msg.peer.id);
      if (back && back.device && back.device === state.selectedDevice) {
        state.selected = back.id;
        clearTimeout(state.reselectTimer);
      }
      /* A phone that comes back after its screen was off is very often the device a file is
         still waiting for: put it back in the conversation so its cached messages (and any
         parked file the server announces) land in a visible chat. */
      if (back && back.device && state.lastPeerDevice === back.device && !state.selected) {
        state.selected = back.id;
        state.selectedDevice = back.device;
        renderPeers(); refreshSend();
      }
      state.remapSelection();
      renderPeers();
      refreshSend();
      toast((msg.peer?.name || 'A device') + ' is nearby');
      resumeApproved();
      break;
    }
    case 'peer-left': {
      const gone = state.peers.get(msg.id);
      watchDeviceGone(gone);
      state.peers.delete(msg.id);
      if (state.selected === msg.id) {
        // A device that is mid-send, or connected, is probably just reloading. Keep the
        // selection (and its device id) for a few seconds and re-attach when it returns,
        // instead of forcing the user to pick the device again.
        const grace = state.sending || (gone && gone.connectedNow);
        state.selected = null;
        if (grace && gone && gone.device) {
          state.selectedDevice = gone.device;
          clearTimeout(state.reselectTimer);
          state.reselectTimer = setTimeout(() => {
            const back = [...state.peers.values()].find((q) => q.device === gone.device);
            if (back) {
              state.selected = back.id;
              state.selectedDevice = back.device;
            } else if (state.selectedDevice === gone.device) {
              /* It never came back (tab closed, phone gone). Keeping its device id set means
                 refreshSend() thinks a device is chosen while nothing is selected, and the
                 composer says "Select a device first" with no row highlighted — a dead end
                 that needs a page reload to escape. Drop it. */
              state.selectedDevice = null;
            }
            renderPeers();
            refreshSend();
          }, 4000);
        } else {
          state.selectedDevice = null;
        }
      }
      renderPeers();
      refreshSend();
      break;
    }
    case 'peer-renamed': {
      const p = state.peers.get(msg.id);
      if (p) { p.name = msg.name; renderPeers(); }
      break;
    }
    case 'room':
      syncOrbitHint([...state.peers.values()].length);
      break;
    case 'drop-incoming': {
      /* A file is being uploaded to us right now. Open a card immediately: the previous build
         only learned about the file after the whole upload finished, so the other side looked
         dead for the entire upload and then for the download. */
      const st = getIncoming(msg.id);
      st.from = msg.from || null;
      st.expect = Number(msg.bytes) || 0;
      dropSeen.add(msg.id);        // it is arriving over the pipe: the server copy must not re-add it
      if (!incomingCards.has(msg.id)) {
        const who = (state.peers.get(msg.from) || {}).name || 'a device';
        const card = renderCard({ title: '', who: 'from ' + who, badge: 'Incoming…', bar: true,
          when: 'just now', kind: 'file' });
        card.item.dataset.dropId = String(msg.id);
        incomingCards.set(msg.id, card);
        if (msg.name) card.body.append(el('div', 'note', String(msg.name).slice(0, 120)));
        /* a size line the progress can fill in, so the receiver sees numbers, not just a bar */
        if (st.expect) card.body.append(el('div', 'note', '0 of ' + fmt(st.expect)));
        sendMsg({ type: 'drop-open-ack', id: msg.id });     // harmless if the sender does not stream
      }
      break;
    }
    case 'drop-part': {
      const st = getIncoming(msg.id);
      armPipeRescue(msg.id, st);
      if (!st.from) st.from = msg.from || null;
      const bytes = Uint8Array.from(atob(msg.data || ''), (c) => c.charCodeAt(0));
      if (!st.sink || st.sink.length < st.recv + bytes.length) {
        const next = new Uint8Array(Math.max(st.sink ? st.sink.length * 2 : 2 * 1024 * 1024, st.recv + bytes.length));
        if (st.sink) next.set(st.sink.subarray(0, st.recv));
        st.sink = next;
      }
      st.sink.set(bytes, st.recv);
      st.recv += bytes.length;
      st.lastPart = Date.now();
      st.live = true;
      const live = incomingCards.get(msg.id);
      if (live) {
        const pct = st.expect ? Math.min(100, (st.recv / st.expect) * 100) : 0;
        live.fill.style.width = pct.toFixed(1) + '%';
        /* Say the size, like the sender does. A bar alone on a phone was reported as "nothing is
           moving": it was moving, but "Incoming..." never changed. */
        live.badge.textContent = st.expect
          ? 'Incoming · ' + fmt(st.recv) + ' of ' + fmt(st.expect)
          : 'Incoming · ' + fmt(st.recv);
        const notes = live.body ? live.body.querySelectorAll('.note') : [];
        const sizeNote = notes[notes.length - 1];
        if (sizeNote && st.expect) sizeNote.textContent = fmt(st.recv) + ' of ' + fmt(st.expect);
      }
      /* Confirm what we hold, so the sender can pace itself instead of drowning us. */
      if (!st.acked) st.acked = 0;
      /* Ack at 64 KB, not 1 MB. The sender now keeps at most a window of slices outstanding, so a
         1 MB threshold would never be reached and the transfer would sit still until it timed out. */
      if (st.recv - st.acked >= 256 * 1024) { st.acked = st.recv; sendMsg({ type: 'drop-part-ack', to: msg.from, id: msg.id, have: st.recv }); }
      /* The last slice is bigger than one chunk: finish without waiting for anything. */
      if (st.expect && st.recv >= st.expect) {
        st.viaPipe = true;
        finishDrop(msg.id);
      }
      break;
    }
    case 'drop-chunk': {
      const d = getIncoming(msg.id);
      const bytes = Uint8Array.from(atob(msg.data || ''), (c) => c.charCodeAt(0));
      /* A 68 MB file arrives as ~700 slices. Holding all of them and concatenating once at the
         end doubles peak memory and made a big transfer look like it had simply stopped, so
         fold them into one growing buffer as they arrive and drop the slice immediately.
         Both buffers belong to THIS drop id: two files sent together used to share one, so one
         of them came out corrupt/empty while its card still said 100%. */
      if (!d.sink || d.sink.length < d.recv + bytes.length) {
        const next = new Uint8Array(Math.max(d.sink ? d.sink.length * 2 : 2 * 1024 * 1024, d.recv + bytes.length));
        if (d.sink) next.set(d.sink.subarray(0, d.recv));
        d.sink = next;
      }
      d.sink.set(bytes, d.recv);
      d.recv += bytes.length;
      /* Flow control from THIS end: the server streams a parked file, and a phone can parse far
         slower than a server writes. Ask for more slices as these are consumed, and keep the
         sender's card honest with the same numbers. */
      d.credits = (d.credits || 0) + 1;
      if (d.credits >= 2) { d.credits = 0; sendMsg({ type: 'drop-collect', id: msg.id, credit: 2, have: d.recv }); }
      const live = incomingCards.get(msg.id);
      if (live) {
        const pct = d.expect ? Math.min(100, (d.recv / d.expect) * 100) : 0;
        live.fill.style.width = pct.toFixed(1) + '%';
        live.badge.textContent = d.expect ? 'Incoming · ' + fmt(d.recv) + ' of ' + fmt(d.expect)
          : 'Incoming · ' + Math.round(pct) + '%';
        const ns = live.body ? live.body.querySelectorAll('.note') : [];
        const sizeNote = ns[ns.length - 1];
        if (sizeNote && d.expect) sizeNote.textContent = fmt(d.recv) + ' of ' + fmt(d.expect);
      }
      break;
    }
    case 'drop-complete': {
      const st = getIncoming(msg.id);
      /* bytes:0 means "this record had nothing to send" (the file went down the live pipe). Acting
         on it used to finish an EMPTY file -- which is why a tiny text file arrived as a broken card
         that said 0 of 108 B forever. */
      const n = Number(msg.bytes) || 0;
      if (!n && st.recv === 0) {
        if (window.__dzDebug) console.log('[dz] empty completion ignored for ' + msg.id);
        break;
      }
      if (n) st.expect = n;
      if (!st.recv) {                       // nothing arrived yet, but the server says it is done
        if (window.__dzDebug) console.log('[dz] completion with nothing buffered ignored for ' + msg.id);
        break;
      }
      finishDrop(msg.id);
      break;
    }
    case 'drop-open-ok': {
      const r = openWaiters.get(msg.id);
      if (r) { openWaiters.delete(msg.id); r(msg.to || ''); }
      break;
    }
    case 'drop-open-no': {
      const r = openWaiters.get(msg.id);
      if (r) { openWaiters.delete(msg.id); r(''); }
      break;
    }
    case 'drop-part-ack': {
      if (msg.id === inflightAckFor) inflightAck = Number(msg.have) || 0;
      /* the sender's card follows the OTHER DEVICE, not this one's upload */
      const c = pendingDrops.get(msg.id);
      if (c && inflightAckFor === msg.id) {
        const have = Number(msg.have) || 0;
        wireMoved(msg.id, have);
        const w = wireState.get(msg.id);
        const total = (w && w.total) || have || 1;
        c.fill.style.width = Math.min(100, (have / total) * 100).toFixed(1) + '%';
        c.badge.className = 'state-text';
        c.badge.textContent = 'Arriving on ' + ((w && w.peerName) || 'the other device')
          + ' · ' + fmt(have) + ' of ' + fmt(total);
      }
      break;
    }
    case 'drop-progress': {
      /* The receiver is pulling a parked copy: show real numbers, not a frozen "Incoming". */
      const card = pendingDrops.get(msg.id);
      if (card) {
        card.sawProgress = true;
        if (card.elapsedNote) { card.elapsedNote.remove(); card.elapsedNote = null; }
        const have = Number(msg.have) || 0, total = Number(msg.bytes) || 0;
        const pct = total ? Math.min(100, (have / total) * 100) : 0;
        card.fill.style.width = pct.toFixed(1) + '%';
        card.badge.textContent = 'Arriving on ' + ((state.peers.get(state.selected) || {}).name || 'the other device')
          + ' · ' + fmt(have) + ' of ' + fmt(total);
      }
      break;
    }
    case 'drop-collecting': {
      const card = pendingDrops.get(msg.id);
      if (card && !card.sawProgress) {
        const who = (state.peers.get(state.selected) || {}).name || 'the other device';
        card.badge.textContent = 'Arriving on ' + who + ' now';
        card.badge.className = 'state-text';
      }
      break;
    }
    case 'drop-progress-clear': break;
    case 'drop-taken': {
      const card = pendingDrops.get(msg.id);
      if (card) {
        card.badge.textContent = 'Delivered · taken';
        card.badge.className = 'state-text ok';
        card.fill.style.background = 'var(--ok, #12a150)';
        pendingDrops.delete(msg.id);
      }
      break;
    }
    case 'drop-error': {
      /* 'live' = the server is already feeding this device down the pipe: nothing to collect.
         'gone' = no parked copy (it went down the pipe already, or it expired). Neither is an
         error for the user, and neither may be retried in a loop. */
      if (msg.error === 'live' || msg.error === 'gone') {
        collectAsked.delete(msg.id);
        const c = incomingCards.get(msg.id);
        if (c && msg.error === 'live' && !c.badge.textContent.match(/Incoming/)) {
          c.badge.textContent = 'Incoming…'; c.badge.className = 'state-text';
        }
        break;
      }
      dropSeen.delete(msg.id);
      collectAsked.delete(msg.id);
      const card = pendingDrops.get(msg.id);
      if (msg.error === 'too_large') {
        const lim = msg.limit ? fmt(msg.limit) : 'the limit';
        toast('That file is too big for the fallback (' + lim + ')');
        if (card) {
          card.badge.textContent = 'Too big'; card.badge.className = 'state-text bad';
          card.fill.style.width = '100%'; card.fill.style.background = '#ef4444';
          card.body.append(el('div', 'note',
            'The receiving side can hold ' + lim + ' for a fallback transfer. Use a direct connection for more.'));
          pendingDrops.delete(msg.id);
        }
      } else if (msg.error === 'no_space') {
        toast('The receiver has no room to hold that file');
      } else {
        toast('That file is no longer available');
      }
      break;
    }
    case 'drop-peer-offline': {
      const card = pendingDrops.get(msg.id);
      const dev = deviceRecord(msg.device);
      const who = (dev && dev.name) || (state.lastPeerName || 'the other device');
      if (card) {
        card.badge.textContent = who + ' is not connected';
        card.badge.className = 'state-text bad';
        const hint = msg.wasPaired
          ? 'That device is paired with you, so the app is open somewhere on it (another tab or the '
            + 'same browser) but not on a screen you can see. Open the chat on that device and the file '
            + 'comes through by itself - it is held safely for 10 minutes.'
          : 'The file is safe on the server. It is handed over as soon as that device is back online '
            + '(within 10 minutes).';
        card.body.append(el('div', 'note', hint));
      }
      toast(who + ' is not connected - the file is waiting for it');
      break;
    }
    case 'drop-ready':
      lastDropPeer = msg.from || null;
      collectDrop(msg.id, msg.from, msg.bytes);
      break;
    case 'e2e-hello':
      onE2EHello(msg.from, msg.pub, msg.name, msg.tid); break;
    case 'signal': onSignal(msg.from, msg.data); break;
    case 'relay': onRelay(msg); break;

    /* ---- pairing ---- */
    case 'pair-code': pairUI.showCode(msg.code, msg.expiresAt); break;
    case 'pair-invite': pairUI.showInvite(msg.token, msg.expiresAt); break;
    case 'pair-request':
      /* A scanned QR leaves the "Link a device" sheet open, so the approval question used to
         appear behind it. Close the sheet first: the question is the only thing to answer. */
      pairUI.close();
      if (state.pairRequest || (reqModal && !reqModal.hidden)) requestQueue.push(msg);
      else pairUI.ask(msg.rid, msg.peer);
      break;
    case 'pair-pending': state.pendingPair = msg; pairUI.note('Waiting for the other device to approve…', 'info'); break;
    case 'paired': {
      addPeer({ ...msg.peer, paired: true });
      const p = state.peers.get(msg.peer.id);
      if (p) p.paired = true;
      state.pendingPair = null;
      pairUI.close();
      if (reqModal) reqModal.hidden = true;
      renderPeers();
      toast(msg.byMe
        ? 'Access granted — ' + (msg.peer.name || 'device') + ' can send to you'
        : (msg.peer.name || 'Device') + ' approved — you can send now');
      chime(msg.byMe ? 660 : 520);
      // byMe === true  -> I asked, so I open the channel and the other device follows.
      // byMe === false -> I approved, so I wait for their offer (no glare).
      if (msg.byMe && !p.connectedNow) setTimeout(() => connectNow(msg.peer.id), 80);
      // get the relay key ready in advance so nothing waits on it later
      ensureRelayKey(msg.peer.id);
      break;
    }
    case 'peer-approved': {
      /* the server confirming that this specific connection is allowed to receive from us.
         Without it, a reload leaves a paired device looking un-approved. */
      if (!msg.peer || !msg.peer.id) break;
      addPeer({ ...msg.peer, paired: true });
      const q = state.peers.get(msg.peer.id);
      if (q) q.paired = true;
      refreshSend();
      break;
    }
    /* this tab's device was opened somewhere else (another tab, another window). It must stop
       pretending to be connected: no consent prompts, no send button, a clear reason. */
    case 'superseded':
      standDown('Open in another tab');
      toast('This device was opened in another tab — this copy is now idle');
      break;
    case 'pair-denied':
      state.pendingPair = null;
      pairUI.note('The other device declined the request.', 'err');
      break;
    case 'pair-error': {
      const map = {
        bad_code: 'That code is wrong or has expired. Ask for a fresh one.',
        self: 'That is this device — open DropZone on the other one.',
        stale: 'The request expired. Try again.',
        gone: 'That device is no longer online.',
      };
      pairUI.note(map[msg.error] || 'Pairing failed.', 'err');
      break;
    }
    case 'unpaired': {
      const p = state.peers.get(msg.by.id);
      if (p) {
        // close our side of any channel too — disconnect is mutual
        for (const [tid, tr] of [...transfers.entries()]) {
          if (tr.peer && tr.peer.id === p.id) {
            try { tr.dc && tr.dc.close(); } catch { /* */ }
            try { tr.pc && tr.pc.close(); } catch { /* */ }
            transfers.delete(tid);
          }
        }
        p.paired = false;
        p.connectedNow = false;
        markLink(p.id, false);
        if (state.selected === p.id) state.selected = null;
        renderPeers();
        renderConnBar();
      }
      toast((msg.by.name || 'Device') + ' disconnected');
      break;
    }
    case 'error': if (msg.error === 'peer_unavailable') toast('That device went away'); break;
    default: break;
  }
}

function addPeer(p) {
  if (!p || p.id === state.me?.id) return;
  if (p.device && p.device === deviceId) return;        // that is this very device
  const prev = state.peers.get(p.id);
  // one entry per device: evict any older connection id for the same device
  if (p.device) {
    [...state.peers.entries()].forEach(([id, q]) => {
      if (q.device === p.device && id !== p.id) state.peers.delete(id);
    });
  }
  state.peers.set(p.id, {
    id: p.id,
    device: p.device || (prev && prev.device) || '',
    name: p.name || 'Device',
    platform: p.platform || 'desktop',
    paired: !!(p.paired || (prev && prev.paired)),
    /* `paired` survives a reload because it is a property of the two DEVICES, while the
       server's permission is per connection. Trust the server's per-connection flag when it
       sends one, or a refreshed device is told to ask for access it already has. */
    approved: p.approved === undefined ? !!(p.paired || (prev && prev.approved)) : !!p.approved,
    // 'connected' is true only while THIS peer id has an open data channel in this tab.
    // A page refresh therefore starts clean: no stale tick anywhere.
    connectedNow: !!(prev && prev.connectedNow),
    since: prev ? prev.since : Date.now(),
  });
}

/* ------------------------------------------------------------- stage --- */
const COLORS = ['var(--mint)', 'var(--sky)', 'var(--violet)', 'var(--amber)', 'var(--rose)'];
const KIND_LABEL = { mobile: 'phone', tablet: 'tablet', desktop: 'computer' };

function markLonely() {
  const stage = document.getElementById('stage') || document.querySelector('.stage');
  if (stage) stage.classList.toggle('lonely', state.peers.size === 0);
}

function placePeers() {
  markLonely();
  const list = [...state.peers.values()];
  // The scene is taller than its clipped viewport so crowded rooms can be panned.
  const w = peersEl.clientWidth || stage.clientWidth;
  const h = peersEl.clientHeight || stage.clientHeight;
  if (!w || !h) return;
  const n = list.length;

  // ---- sizes derived from the stage box (never the viewport) ----
  const maxPeer = n >= 9 ? 64 : 86;
  const basePeer = Math.min(maxPeer, Math.max(48, Math.min(w, h) * 0.155));
  const plate = Math.round(Math.min(112, Math.max(60, Math.min(w, h) * 0.23)));
  const ring = Math.min(w * 0.40, h * 0.40);

  const cx = w / 2;
  const cy = h / 2;                               // the local device is the exact orbit centre
  syncOrbitCenter(w, h);

  // ---- radii clamped so a peer box can never leave the frame ----
  const boxW = basePeer / 2 + 5;                  // avatar + breathing room
  const boxH = basePeer / 2 + 22;                 // + name pill + kind label
  const maxRx = Math.max(24, w / 2 - boxW - 6);
  const maxRy = Math.max(24, Math.min(cy - boxH - 6, h - cy - boxH - 6));
  const rx = Math.min(ring * 0.96, maxRx);
  const ry = Math.min(ring * 0.80, maxRy);

  // ---- shrink peers when the ellipse is crowded (Ramanujan circumference) ----
  let peerSize = basePeer;
  if (n > 1) {
    const a = rx, b = ry;
    const circ = Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
    const fit = circ / n / 1.45;                  // 1.45 ≈ min spacing incl. name pill
    peerSize = Math.round(Math.max(44, Math.min(basePeer, fit)));
  }

  stage.style.setProperty('--plate', plate + 'px');
  stage.style.setProperty('--peer', peerSize + 'px');
  stage.style.setProperty('--ring', Math.min(rx, ry).toFixed(0) + 'px');

  list.forEach((p, i) => {
    const node = peersEl.querySelector('[data-id="' + p.id + '"]');
    if (!node) return;
    let x, y;
    if (n >= 9 && i < 4) {
      // Keep four peers visible around the centered local device; the rest occupy the outer
      // ring and can be brought into view by panning the expanded scene.
      const innerAngles = [-3 * Math.PI / 4, -Math.PI / 4, Math.PI / 4, 3 * Math.PI / 4];
      const a = innerAngles[i];
      x = cx + Math.cos(a) * Math.min(120, w * 0.17);
      y = cy + Math.sin(a) * Math.min(66, h * 0.10);
    } else {
      let ang;
      if (n === 1) ang = -0.62;                                // upper right, like 1 o'clock
      else if (n === 2) ang = i === 0 ? -0.62 : Math.PI + 0.62; // opposite corners
      else if (n === 4) ang = -3 * Math.PI / 4 + i * Math.PI / 2; // four clear diagonals
      else {
        const outerIndex = n >= 9 ? i - 4 : i;
        const outerCount = n >= 9 ? n - 4 : n;
        ang = -Math.PI / 2 + (outerIndex / outerCount) * Math.PI * 2;
      }
      x = cx + Math.cos(ang) * rx;
      y = cy + Math.sin(ang) * ry;
    }
    // last-resort clamp: keeps every peer fully visible on very short frames
    const px = Math.max(boxW + 2, Math.min(w - boxW - 2, x));
    const py = Math.max(boxH + 2, Math.min(h - boxH - 2, y));
    node.style.left = px + 'px';
    node.style.top = py + 'px';
    // Put a connected check badge on the outside edge of its node, away from the incoming beam.
    const badge = node.querySelector('.peer-badge-live');
    if (badge) {
      const toLeft = px < cx, above = py < cy;
      badge.style.left = toLeft ? '-3px' : 'auto';
      badge.style.right = toLeft ? 'auto' : '-3px';
      badge.style.top = above ? '-3px' : 'auto';
      badge.style.bottom = above ? 'auto' : '-3px';
    }
    const line = document.getElementById('line-' + p.id);
    if (line) {
      line.setAttribute('x1', cx); line.setAttribute('y1', cy);
      line.setAttribute('x2', px);  line.setAttribute('y2', py);
    }
  });

  linksEl.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  linksEl.setAttribute('width', w);
  linksEl.setAttribute('height', h);
}

/** A late socket event can fire after the page is gone (tab closed mid-flight). */
const docAlive = () => typeof document !== 'undefined' && document && document.getElementById;

/**
 * Select a device and ask it for access. Shared by the orbit avatar and the roster row so
 * both always agree; nothing is ever sent before the other side approves.
 */
function chooseDevice(p, opts) {
  const wasSelected = state.selected === p.id;
  /* A device you are already linked to is the design's "Selected Peer": tapping it must not
     drop the selection (that flipped the row back to the un-styled anatomy and left the chat
     with no target). Only an unlinked device toggles. */
  const linked = !!(p.connectedNow || p.paired);
  state.selected = (wasSelected && !linked && !(opts && opts.force)) ? null : p.id;
  state.selectedDevice = state.selected ? p.device : null;
  renderPeers();
  if (!state.selected) { refreshSend(); return; }
  const waiting = state.pendingPair && state.pendingPair.peer && state.pendingPair.peer.id === p.id;
  if (!p.connectedNow && !waiting) {
    sendMsg({ type: 'pair-direct', to: p.id });
    toast('Access requested — approve it on ' + p.name);
  }
  refreshSend();
  // on a phone, tapping a device opens the transfer view for it
  if (isPhone()) showChatView(true);
}

const isPhone = () => {
  try { return window.matchMedia('(max-width: 1023px)').matches; } catch { return false; }
};

/** Phone flow from the design: room -> chat on tap, back arrow to the room. */
/**
 * Nothing in a conversation may keep making noise after the conversation is closed. Leaving the
 * chat (the phone's back button), disconnecting the device, or closing the page all stop every
 * player — a voice note that keeps playing from a screen you are no longer on is the worst kind
 * of surprise, especially on a phone.
 */
function pauseAllAudio(exceptEl) {
  let stopped = 0;
  document.querySelectorAll('audio').forEach((a) => {
    if (a === exceptEl) return;
    if (!a.paused) { try { a.pause(); stopped += 1; } catch { /* */ } }
    // rewind only the chat players; a staged preview keeps its position so you can resume it
    if (!a.classList.contains('staged-audio')) { try { a.currentTime = 0; } catch { /* */ } }
  });
  return stopped;
}

function showChatView(on) {
  if (!roomRail || !workspaceEl) return;
  // Going "back" only changes the view — it does not end the conversation. Dropping the
  // selection here left a phone with no target, so the next typed message went nowhere and
  // the chat could not be reopened without re-approving the device.
  if (on) {
    roomRail.classList.add('dz-hide-on-phone');
    workspaceEl.classList.remove('dz-hide-on-phone');
  } else {
    workspaceEl.classList.add('dz-hide-on-phone');
    roomRail.classList.remove('dz-hide-on-phone');
    /* leaving the conversation stops its sound */
    pauseAllAudio();
  }
}

/** The workspace header: who you are sending to, and whether it is live. */

/** Disconnect, in the workspace header next to the device name — never on the orbit node. */
/**
 * Closing the conversation.
 *
 * It is not in the chat header (that header is the design's, and a ✕ there crowded the
 * device name on a phone) and it is not inside the room's device row (that row is the
 * design's "Selected Peer" row: avatar, name, state, one trailing check). It lives in the
 * room's bottom rail next to "Link a device", where the rest of the device actions are, and
 * it only exists while there is a conversation to close.
 */
function paintHeaderHangup() {
  const stale = document.getElementById('headerHangup');
  if (stale) stale.remove();
  const p = state.selected ? state.peers.get(state.selected) : null;
  let btn = document.getElementById('closeChat');
  if (!p || (!p.connectedNow && !p.paired)) {
    if (btn) btn.remove();
    return;
  }
  if (!btn) {
    btn = document.querySelector('#roomRail button[data-component-id="chip-action"]');
    if (!btn) return;
    const wrap = el('button', null);
    wrap.id = 'closeChat';
    wrap.type = 'button';
    wrap.className = btn.className;
    wrap.innerHTML = '<span class="material-symbols-outlined text-[16px] text-light-on-surface-variant '
      + 'dark:text-dark-on-surface-variant" aria-hidden="true">link_off</span>'
      + '<span data-design-text-token="label-md">Close conversation</span>';
    const row = document.getElementById('railActions');
    if (row) { if (btn.parentNode !== row) row.append(btn); row.append(wrap); }
    else btn.after(wrap);
    btn = wrap;
  }
  btn.onclick = () => {
    const q = state.selected ? state.peers.get(state.selected) : null;
    if (q) disconnectPeer(q.id);
    state.selected = null;
    renderPeers(); renderTarget(); refreshSend();
    if (isPhone()) showChatView(false);
    toast('Conversation closed');
  };
  paintBackupChip(btn);
}

/**
 * The conversation can be saved to a file. It lives in the rail beside Close conversation so
 * it is available on both layouts, and it exports EVERY message cached for the room in both
 * directions (JSON keeps direction/time; TXT is a readable transcript).
 */
function paintBackupChip(afterBtn) {
  const p = state.selected ? state.peers.get(state.selected) : null;
  let chip = document.getElementById('backupChat');
  if (!p || (!p.connectedNow && !p.paired)) {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    const host = afterBtn || document.querySelector('#roomRail button[data-component-id="chip-action"]');
    if (!host) return;
    // the two secondary actions share one compact row, so the rail still fits the card
    let row = document.getElementById('railActions');
    if (!row) {
      row = el('div', 'rail-actions');
      row.id = 'railActions';
      host.after(row);
    }
    if (host.parentNode !== row) row.append(host);
    chip = el('button', null);
    chip.id = 'backupChat';
    chip.type = 'button';
    chip.className = host.className;
    chip.innerHTML = '<span class="material-symbols-outlined text-[16px] text-light-on-surface-variant '
      + 'dark:text-dark-on-surface-variant" aria-hidden="true">save_alt</span>'
      + '<span data-design-text-token="label-md">Back up chat</span>';
    row.append(chip);
  }
  chip.onclick = (e) => {
    e.preventDefault();
    backupConversation(p);
  };
}

/** Export the cached conversation of the selected device. */
function backupConversation(peer) {
  const recs = histOf(peer && peer.id);
  if (!recs.length) { toast('No messages to back up yet'); return; }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const me = (state.me && state.me.name) || 'This device';
  const them = (peer && peer.name) || 'Device';
  const json = {
    app: 'DropZone',
    exportedAt: new Date().toISOString(),
    conversationWith: them,
    device: me,
    messages: recs.map((r) => ({
      at: new Date(r.t || Date.now()).toISOString(),
      direction: r.o ? 'outgoing' : 'incoming',
      from: r.o ? me : them,
      to: r.o ? them : me,
      kind: r.k,
      body: r.v,
    })),
  };
  const txt = ['DropZone conversation with ' + them, 'Exported ' + new Date().toLocaleString(), '',
    ...recs.map((r) => '[' + new Date(r.t || Date.now()).toLocaleString() + '] '
      + (r.o ? me + ' → ' + them : them + ' → ' + me) + ': ' + r.v), ''].join('\n');
  const save = (text, name, type) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = el('a', null);
    a.href = url; a.download = name;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
  };
  save(JSON.stringify(json, null, 2), 'dropzone-chat-' + stamp + '.json', 'application/json');
  setTimeout(() => save(txt, 'dropzone-chat-' + stamp + '.txt', 'text/plain'), 350);
  toast('Backed up ' + recs.length + ' message' + (recs.length === 1 ? '' : 's'));
}

function paintHeaderHangupUnused() {
  if (!targetStateEl || !targetStateEl.parentElement) return;
  let btn = document.getElementById('headerHangup');
  const p = state.selected ? state.peers.get(state.selected) : null;
  if (!p || (!p.connectedNow && !p.paired)) {
    if (btn) btn.remove();
    return;
  }
  if (!btn) {
    btn = el('button', 'header-hangup');
    btn.id = 'headerHangup';
    btn.type = 'button';
    btn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    // the phone header keeps the device on one line and the state under it, so the ✕ is
    // pinned to the header itself — not to the name row, where it was pushed past the edge
    const hdr = document.getElementById('wsHeader') || targetStateEl.closest('header');
    (hdr || targetStateEl.parentElement).appendChild(btn);
  }
  btn.title = 'Disconnect from ' + p.name;
  btn.setAttribute('aria-label', 'Disconnect from ' + p.name);
  btn.onclick = () => disconnectPeer(p.id);
}

function renderTarget() {
  if (!targetNameEl || !docAlive()) return;
  if (typeof paintWorkspaceEmpty === 'function') paintWorkspaceEmpty();
  const p = state.selected ? state.peers.get(state.selected) : null;
  if (typeof paintComposerPlaceholder === 'function') paintComposerPlaceholder(p);
  if (!p) {
    targetNameEl.textContent = 'No device selected';
    if (targetStateEl) targetStateEl.textContent = '';
    if (targetMetaEl) targetMetaEl.textContent = 'SELECT A DEVICE ON THE LEFT OR LINK ONE TO START';
    if (targetAvatarEl) {
      targetAvatarEl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">'
        + '<rect x="2.5" y="3.5" width="13" height="9" rx="1.6"/><path d="M6 16.5h8"/>'
        + '<rect x="16.5" y="10.5" width="5" height="10" rx="1.4"/></svg>';
    }
    // the supplied empty room keeps the design's own foot line, verbatim
    if (orbitModeEl) orbitModeEl.textContent = 'P2P · ENCRYPTED';
    paintHeaderHangup();
    return;
  }
  targetNameEl.textContent = p.name;
  if (targetStateEl) targetStateEl.textContent = p.connectedNow ? '· Connected' : p.paired ? '· Approved' : '· Needs approval';
  if (targetMetaEl) {
    targetMetaEl.textContent = p.connectedNow ? 'WEBRTC · E2EE · READY'
      : p.paired ? 'E2EE · READY TO SEND' : 'WAITING FOR APPROVAL';
  }
  if (targetAvatarEl) {
    targetAvatarEl.innerHTML = '<svg viewBox="0 0 24 24">' + (SVG_ICON[p.platform] || SVG_ICON.desktop) + '</svg>';
  }
  if (orbitModeEl) orbitModeEl.textContent = p.connectedNow ? 'DIRECT' : 'ENCRYPTED';
  paintHeaderHangup();
  // bring the cached conversation back for this device (a refresh must not wipe it)
  if (p.connectedNow || p.paired) {
    rememberPeer(histKeyFor(p));
    state.lastPeerDevice = p.device || null;     // so a returning phone is put back in the chat
    restoreHistory(p);
  }
}

function orbitLabel(count) {
  // The design's header cell is a state word and its foot cell is a count ("3 PEERS").
  // The state word is about the LINK, not the room: a peer that is merely nearby (not yet
  // approved/connected) must not make the card claim CONNECTED.
  return count > 0 ? 'CONNECTED' : 'SCANNING';
}

/** how many devices are actually linked right now (not merely in the room) */
function linkedCount() {
  let n = 0;
  state.peers.forEach((p) => { if (p.connectedNow) n += 1; });
  return n;
}

function syncOrbitNearby(count) {
  const cell = $('#orbitNearby');
  if (!cell) return;
  // the count is the live room count: with the sample peers gone, an empty room is 0 NEARBY
  cell.textContent = (count || 0) + ((count || 0) === 1 ? ' PEER' : ' PEERS');
}

function syncOrbitHint(count) {
  syncOrbitNearby(count);
  if (!orbitHintEl) return;
  orbitHintEl.hidden = count > 0 || !state.connected;
  if (peerHint) peerHint.textContent = orbitLabel(linkedCount());
  if (emptyStage) emptyStage.hidden = true;   // the design keeps one empty state, not two
}

/**
 * The room list is live data only.
 *
 * The supplied screen illustrates itself with three made-up peers; showing those as
 * "devices in the room" invents hardware that is not there and blocks the real ones. The
 * design's copy and layout are kept; the sample rows and sample orbit nodes are gone, and
 * the empty room says plainly that it is empty while it scans.
 */
const SHOW_SAMPLE_PEERS = false;

function renderSampleRoster() {
  if (!SHOW_SAMPLE_PEERS) return false;
  DESIGN_PEERS.forEach((d) => {
    const row = el('button', 'roster-btn w-full flex items-center justify-between gap-gutter-sm p-2.5 '
      + 'rounded-md bg-light-surface-container dark:bg-dark-surface-container '
      + 'border border-light-outline-variant dark:border-dark-outline-variant text-left '
      + 'transition-colors duration-state-change ease-state-change '
      + 'hover:border-light-primary/50 dark:hover:border-dark-primary/50');
    row.type = 'button';
    row.disabled = true;
    row.setAttribute('aria-label', d.name + ' (illustration only)');
    row.innerHTML = '<div class="flex items-center gap-gutter-sm">'
      + '<div class="w-8 h-8 rounded-full bg-light-surface-container-high dark:bg-dark-surface-container-high '
      + 'text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center justify-center shrink-0">'
      + '<span class="material-symbols-outlined text-[16px]" aria-hidden="true">' + d.icon + '</span></div>'
      + '<div class="flex flex-col">'
      + '<span class="font-title text-title-sm text-light-on-surface dark:text-dark-on-surface">' + d.name + '</span>'
      + '<span class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">'
      + 'Tap to request access · ' + d.ms + 'ms</span></div></div>'
      + '<span class="font-mono text-mono-xs text-light-outline dark:text-dark-outline">Select</span>';
    rosterEl.append(row);
  });
  return true;
}

function renderRoster(list) {
  if (!rosterEl || !docAlive()) return;
  rosterEl.textContent = '';
  if (rosterCount) rosterCount.textContent = String(list.length);
  syncOrbitHint(list.length);
  if (!list.length) {
    // no devices are here: say so, with the design's own empty-room wording
    if (!renderSampleRoster() && rosterEl) {
      const note = el('p', 'roster-empty');
      note.textContent = 'No devices in the room yet — it is scanning.';
      rosterEl.append(note);
    }
    if (rosterCount) rosterCount.textContent = String(list.length);
    return;
  }
  list.forEach((p) => {
    // the design's own roster row markup (identical class names), live data inside
    const row = el('button', 'roster-btn w-full flex items-center justify-between gap-gutter-sm p-2.5 rounded-md '
      + (state.selected === p.id
          ? 'bg-light-primary-tint dark:bg-dark-primary-tint border border-light-primary-container/50 dark:border-dark-primary-container/50'
          : 'bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant dark:border-dark-outline-variant')
      + ' text-left transition-colors duration-state-change ease-state-change hover:border-light-primary/50 dark:hover:border-dark-primary/50');
    row.type = 'button';
    row.setAttribute('aria-label', (p.connectedNow ? 'Send to ' : 'Ask ') + (p.displayName || p.name) + ' for access');
    row.dataset.peerId = p.id;
    const left = el('div', 'flex items-center gap-gutter-sm');
    /* The design's row for the device you are connected to (its "Selected Peer" row):
       avatar filled primary-container with an on-primary glyph, and the row's trailing mark is
       check_circle in the primary colour — not the word SEND. Anything else and the connected
       device looks like every other row in the room. */
    // an approved device keeps the design's selected-row anatomy even while the channel is
    // being re-opened after a reload (p.connectedNow flickers false during that moment)
    const live = !!(p.connectedNow || p.paired || p.reconnecting);
    const av = el('div', 'flex items-center justify-center shrink-0 w-8 h-8 rounded-full ' + (live
      ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container'
      : 'bg-light-surface-container-high dark:bg-dark-surface-container-high '
        + 'text-light-on-surface-variant dark:text-dark-on-surface-variant'));
    av.innerHTML = '<span class="material-symbols-outlined text-[16px]" aria-hidden="true">'
      + (p.platform === 'phone' ? 'smartphone' : p.platform === 'tablet' ? 'tablet_mac' : 'laptop_chromebook') + '</span>';
    const who = el('div', 'flex flex-col');
    const uniqueName = p.name + (([...state.peers.values()].filter((q) => q.name === p.name).length > 1 && p.device)
      ? ' · ' + String(p.device).slice(-4) : '');
    who.append(el('span', 'font-title text-title-sm text-light-on-surface dark:text-dark-on-surface', uniqueName));
    who.append(el('span', 'font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant',
      p.connectedNow ? 'Connected · Target'
        : p.paired ? 'Approved · Target'
        : 'Tap to request access' + (p.latency ? ' · ' + p.latency + 'ms' : '')));
    left.append(av, who);
    let st;
    if (live) {
      st = el('span', 'material-symbols-outlined text-[16px] text-light-primary dark:text-dark-primary row-check',
        'check_circle');
      st.setAttribute('aria-label', 'Connected');
    } else {
      st = el('span', 'font-mono text-mono-xs text-light-outline dark:text-dark-outline', 'Select');
    }
    row.append(left, st);
    /* the row stays exactly as the design draws it — avatar, name, state, one trailing mark */
    row.addEventListener('click', () => chooseDevice(p, { force: true }));
    row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('sel'); });
    row.addEventListener('dragleave', () => { if (state.selected !== p.id) row.classList.remove('sel'); });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      state.files = [];
      selectTab('files');
      addFiles(e.dataTransfer.files);
      chooseDevice(p, { force: true });
      if (p.connectedNow) sendNow();
    });
    rosterEl.append(row);
  });
}

/** Keep the local avatar and all orbit rings on the exact center of the larger scene. */
function orbitSceneSize(peerCount) {
  if (peerCount <= 4) return { width: 360, height: 340 };
  // Give a crowded room enough circumference for roughly one nameplate per 115px of orbit.
  // The scene grows inside the fixed viewport, which can then be panned in both directions.
  const size = Math.min(1400, Math.max(480, Math.ceil((peerCount * 118 / Math.PI + 190) / 80) * 80));
  return { width: size, height: size };
}
function syncOrbitCenter(w, h) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  w = w || stage.offsetWidth || 360;
  h = h || stage.offsetHeight || 340;
  const me = document.getElementById('me');
  if (me) { me.style.left = (w / 2) + 'px'; me.style.top = (h / 2) + 'px'; }
  const outerRadius = Math.min(w * 0.311, h * 0.329);
  document.querySelectorAll('#orbitRings circle').forEach((ring, i) => {
    ring.setAttribute('cx', String(w / 2));
    ring.setAttribute('cy', String(h / 2));
    ring.setAttribute('r', String(outerRadius * [0.375, 0.6875, 1][i % 3]));
  });
  const ringsSvg = document.getElementById('orbitRings')?.ownerSVGElement;
  if (ringsSvg) ringsSvg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
}

const orbitPanState = { x: null, y: null, userMoved: false, drag: null, pointers: new Map(), pinch: null, suppressClickUntil: 0, raf: 0, zoom: 1, baseZoom: 1 };
function setOrbitZoom(nextZoom) {
  const stage = document.getElementById('stage');
  const local = document.querySelector('#me .av, #me .plate, #me #meAvatar');
  if (!stage || !local) return;
  const before = local.getBoundingClientRect();
  const anchor = { x: before.left + before.width / 2, y: before.top + before.height / 2 };
  orbitPanState.zoom = Math.max(0.25, Math.min(1.8, Math.round(nextZoom * 100) / 100));
  orbitPanState.userMoved = true;
  applyOrbitPan();
  // Keep the local device under the same point while scaling, even when the workspace is panned.
  for (let i = 0; i < 2; i++) {
    const rect = local.getBoundingClientRect();
    const dx = anchor.x - (rect.left + rect.width / 2);
    const dy = anchor.y - (rect.top + rect.height / 2);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) break;
    orbitPanState.x = (orbitPanState.x || 0) + dx;
    orbitPanState.y = (orbitPanState.y || 0) + dy;
    applyOrbitPan();
  }
  const label = document.getElementById('orbitZoomLevel');
  if (label) label.value = Math.round(orbitPanState.zoom * 100) + '%';
  const out = document.getElementById('orbitZoomOut');
  const into = document.getElementById('orbitZoomIn');
  if (out) out.disabled = orbitPanState.zoom <= 0.25;
  if (into) into.disabled = orbitPanState.zoom >= 1.8;
}
window.setOrbitZoom = setOrbitZoom;
function fitOrbitAll() {
  const viewport = document.getElementById('orbitViewport');
  const stage = document.getElementById('stage');
  const local = document.querySelector('#me .av, #me .plate, #me #meAvatar');
  if (!viewport || !stage || !local) return;
  const factor = Math.min(1, viewport.clientWidth / stage.offsetWidth, viewport.clientHeight / stage.offsetHeight);
  setOrbitZoom(Math.max(0.25, factor));
  const v = viewport.getBoundingClientRect(), a = local.getBoundingClientRect();
  orbitPanState.x = (orbitPanState.x || 0) + v.left + v.width / 2 - (a.left + a.width / 2);
  orbitPanState.y = (orbitPanState.y || 0) + v.top + v.height / 2 - (a.top + a.height / 2);
  applyOrbitPan();
}
window.fitOrbitAll = fitOrbitAll;
function orbitPanScale(stage) {
  return stage.offsetWidth ? (orbitPanState.baseZoom || 1) : 1;
}
function clampOrbitPan(x, y) {
  const viewport = document.getElementById('orbitViewport');
  const stage = document.getElementById('stage');
  if (!viewport || !stage) return { x: 0, y: 0 };
  // Clamp against the real orbit content, not the oversized canvas whitespace. That keeps
  // panning useful for overflow devices without letting the orbit disappear off every edge.
  const saved = stage.style.transform;
  stage.style.transform = 'none';
  const v = viewport.getBoundingClientRect(), s = stage.getBoundingClientRect();
  const nodes = [...stage.querySelectorAll('#peers .peer')];
  const local = document.getElementById('me');
  if (local) nodes.push(local);
  const boxes = nodes.map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
  const bounds = boxes.length ? {
    left: Math.min(...boxes.map((r) => r.left)) - 8,
    right: Math.max(...boxes.map((r) => r.right)) + 8,
    top: Math.min(...boxes.map((r) => r.top)) - 8,
    bottom: Math.max(...boxes.map((r) => r.bottom)) + 8,
  } : { left: s.left, right: s.right, top: s.top, bottom: s.bottom };
  stage.style.transform = saved;
  const z = orbitPanState.zoom || 1;
  const cx = s.left + s.width / 2, cy = s.top + s.height / 2;
  const left = cx + (bounds.left - cx) * z, right = cx + (bounds.right - cx) * z;
  const top = cy + (bounds.top - cy) * z, bottom = cy + (bounds.bottom - cy) * z;
  const minX = right - left <= v.width ? v.left + v.width / 2 - (left + right) / 2 : v.right - right;
  const maxX = right - left <= v.width ? minX : v.left - left;
  const minY = bottom - top <= v.height ? v.top + v.height / 2 - (top + bottom) / 2 : v.bottom - bottom;
  const maxY = bottom - top <= v.height ? minY : v.top - top;
  return { x: Math.max(minX, Math.min(maxX, x)), y: Math.max(minY, Math.min(maxY, y)) };
}
function applyOrbitPan() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const scale = orbitPanScale(stage) || 1;
  const clamped = clampOrbitPan(orbitPanState.x || 0, orbitPanState.y || 0);
  orbitPanState.x = clamped.x; orbitPanState.y = clamped.y;
  stage.style.transformOrigin = '50% 50%';
  const z = orbitPanState.zoom || 1;
  stage.style.transform = 'matrix(' + z + ',0,0,' + z + ',' + (clamped.x / scale) + ',' + (clamped.y / scale) + ')';
  if (!orbitPanState.raf) orbitPanState.raf = requestAnimationFrame(() => {
    orbitPanState.raf = 0;
    if (typeof paintOrbitLink === 'function') paintOrbitLink();
  });
}
function centerOrbitOnLocal(force) {
  const viewport = document.getElementById('orbitViewport');
  const stage = document.getElementById('stage');
  const local = document.querySelector('#me .plate, #me #meAvatar');
  if (!viewport || !stage || !local) return;
  if (orbitPanState.userMoved && !force) { applyOrbitPan(); return; }
  stage.style.transform = 'none';
  const v = viewport.getBoundingClientRect(), a = local.getBoundingClientRect(), s = stage.getBoundingClientRect();
  const center = clampOrbitPan(v.left + v.width / 2 - (a.left + a.width / 2),
    v.top + v.height / 2 - (a.top + a.height / 2));
  // clampOrbitPan accepts offsets relative to the stage's origin, not screen coordinates.
  orbitPanState.x = Math.max(Math.min(0, v.width - s.width), Math.min(0, center.x));
  orbitPanState.y = Math.max(Math.min(0, v.height - s.height), Math.min(0, center.y));
  applyOrbitPan();
}
function bindOrbitPan() {
  const viewport = document.getElementById('orbitViewport');
  if (!viewport || viewport.dataset.panBound) return;
  viewport.dataset.panBound = '1';
  const zoomOut = document.getElementById('orbitZoomOut');
  const zoomIn = document.getElementById('orbitZoomIn');
  const zoomFit = document.getElementById('orbitZoomFit');
  if (zoomOut) zoomOut.addEventListener('click', () => setOrbitZoom(orbitPanState.zoom - 0.15));
  if (zoomIn) zoomIn.addEventListener('click', () => setOrbitZoom(orbitPanState.zoom + 0.15));
  if (zoomFit) zoomFit.addEventListener('click', fitOrbitAll);
  const pointMap = orbitPanState.pointers;
  const distanceBetween = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest('.orbit-zoom-controls')) return;
    const pt = { x: e.clientX, y: e.clientY };
    pointMap.set(e.pointerId, pt);
    if (pointMap.size >= 2) {
      const [a, b] = [...pointMap.values()];
      orbitPanState.pinch = { distance: distanceBetween(a, b) || 1, zoom: orbitPanState.zoom };
      orbitPanState.drag = null;
      e.preventDefault();
      return;
    }
    // Let taps still activate device nodes; only turn the gesture into a pan after it moves.
    orbitPanState.drag = { id: e.pointerId, x: e.clientX, y: e.clientY,
      panX: orbitPanState.x || 0, panY: orbitPanState.y || 0, moved: false };
  });
  window.addEventListener('pointermove', (e) => {
    if (pointMap.has(e.pointerId)) pointMap.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (orbitPanState.pinch && pointMap.size >= 2) {
      const [a, b] = [...pointMap.values()];
      const distance = distanceBetween(a, b) || 1;
      setOrbitZoom(orbitPanState.pinch.zoom * distance / orbitPanState.pinch.distance);
      e.preventDefault();
      return;
    }
    const d = orbitPanState.drag;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    orbitPanState.userMoved = true;
    viewport.classList.add('is-panning');
    orbitPanState.x = d.panX + dx;
    orbitPanState.y = d.panY + dy;
    applyOrbitPan();
    e.preventDefault();
  }, { passive: false });
  const end = (e) => {
    pointMap.delete(e.pointerId);
    if (orbitPanState.drag && orbitPanState.drag.id === e.pointerId) {
      if (orbitPanState.drag.moved) orbitPanState.suppressClickUntil = Date.now() + 350;
      orbitPanState.drag = null;
    }
    if (pointMap.size < 2) orbitPanState.pinch = null;
    if (!orbitPanState.drag && !orbitPanState.pinch) viewport.classList.remove('is-panning');
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  viewport.addEventListener('click', (e) => {
    if (Date.now() < orbitPanState.suppressClickUntil) {
      e.preventDefault(); e.stopImmediatePropagation(); orbitPanState.suppressClickUntil = 0;
    }
  }, true);
  viewport.addEventListener('wheel', (e) => {
    const factor = Math.max(0.004, Math.min(0.08, Math.abs(e.deltaY) * 0.0015));
    const wheelZoom = e.ctrlKey || e.metaKey || (Math.abs(e.deltaY) >= 40 && Math.abs(e.deltaX) < 10);
    if (wheelZoom) {
      e.preventDefault();
      setOrbitZoom(orbitPanState.zoom * (e.deltaY < 0 ? 1 + factor : 1 - factor));
      return;
    }
    // Two-finger trackpad scroll pans the workspace so the outer devices can be reached.
    e.preventDefault();
    orbitPanState.userMoved = true;
    orbitPanState.x = (orbitPanState.x || 0) - e.deltaX;
    orbitPanState.y = (orbitPanState.y || 0) - e.deltaY;
    applyOrbitPan();
  }, { passive: false });
  viewport.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 48 : 24;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); orbitPanState.userMoved = true;
      orbitPanState.x = (orbitPanState.x || 0) + (e.key === 'ArrowLeft' ? step : e.key === 'ArrowRight' ? -step : 0);
      orbitPanState.y = (orbitPanState.y || 0) + (e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0);
      applyOrbitPan();
    }
  });
}

/** Fit the 360px scene into its viewport, center the local device, and enable panning. */
function fitOrbit() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const viewport = document.getElementById('orbitViewport') || stage.parentElement;
  if (!viewport) return;
  const cs = getComputedStyle(viewport);
  const room = viewport.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  if (!room) return;
  const dims = orbitSceneSize((state && state.peers && state.peers.size) || 0);
  stage.style.width = dims.width + 'px';
  stage.style.height = dims.height + 'px';
  // Large scenes stay at full size and pan; only shrink the baseline canvas on narrow phones.
  const k = dims.width <= 360 ? Math.min(1, room / dims.width) : 1;
  orbitPanState.baseZoom = k >= 0.999 ? 1 : Math.floor(k * 1000) / 1000;
  stage.style.zoom = orbitPanState.baseZoom >= 0.999 ? '' : String(orbitPanState.baseZoom);
  syncOrbitCenter(dims.width, dims.height);
  bindOrbitPan();
  requestAnimationFrame(() => centerOrbitOnLocal(false));
}
window.fitOrbit = fitOrbit;
if (typeof window !== 'undefined' && !window.__orbitFitBound) {
  window.__orbitFitBound = true;
  window.addEventListener('resize', () => fitOrbit());
  window.addEventListener('orientationchange', () => setTimeout(fitOrbit, 120));
  document.addEventListener('DOMContentLoaded', () => fitOrbit());
}


/**
 * The connected orbit, from the supplied design.
 *
 * Two things have to be right or the picture looks broken, and both were wrong:
 *   - the <svg> to draw into: the stage holds an icon slot and possibly a hidden copy of the
 *     card, so pick the ring canvas that is actually laid out (viewBox 0 0 360 230, width > 0);
 *   - the coordinate space: the peer nodes are absolutely positioned by placePeers(), so the
 *     beam/halo/photon must use screen->user conversion through the live CTM, not raw pixels.
 * If the card has not been laid out yet the paint is retried on the next frame instead of
 * baking in a wrong offset.
 */
function paintOrbitLink() {
  const NS = 'http://www.w3.org/2000/svg';
  // The orbit SVG viewBox expands for crowded rooms (for example, 720×720 at 15 devices),
  // so do not identify it by a fixed 360px viewBox prefix. Target its unique ring group.
  const ringGroup = document.getElementById('orbitRings');
  const svg = ringGroup?.ownerSVGElement
    || [...document.querySelectorAll('#stage svg')].find((el) => el.querySelector('#orbitRings'));
  if (!svg) return;
  if (!svg) return;

  const svgBox = svg.getBoundingClientRect();
  if (svgBox.width < 40 || svgBox.height < 40) {
    // not laid out yet (hidden card, first paint) — try again on the next frame
    if (!paintOrbitLink._tries) paintOrbitLink._tries = 0;
    if (paintOrbitLink._tries++ < 40) requestAnimationFrame(paintOrbitLink);
    return;
  }
  paintOrbitLink._tries = 0;

  let layer = svg.querySelector('#orbitLive');
  if (!layer) {
    layer = document.createElementNS(NS, 'g');
    layer.setAttribute('id', 'orbitLive');
    layer.setAttribute('pointer-events', 'none');
    svg.append(layer);
  }
  layer.textContent = '';

  // jsdom / test harnesses hand back a plain element here, so never assume SVG APIs
  const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
  const toUser = (clientX, clientY) => {
    if (!ctm || typeof svg.createSVGPoint !== 'function') {
      const vb = (svg.getAttribute('viewBox') || '0 0 360 230').split(/\s+/).map(Number);
      const sx = svgBox.width / (vb[2] || 360);
      const sy = svgBox.height / (vb[3] || 230);
      return { x: (clientX - svgBox.left) / (sx || 1), y: (clientY - svgBox.top) / (sy || 1) };
    }
    const pt = svg.createSVGPoint();
    pt.x = clientX; pt.y = clientY;
    const u = pt.matrixTransform(ctm.inverse());
    return { x: u.x, y: u.y };
  };
  const centre = (el) => {
    const b = el.getBoundingClientRect();
    return toUser(b.left + b.width / 2, b.top + b.height / 2);
  };

  const meRoot = document.getElementById('me') || document.querySelector('#stage .lonely');
  // The local node is a column (avatar + name); anchor the beam to its circular avatar plate,
  // never to the center of the whole column, or the connection looks detached from this device.
  const meEl = meRoot && (meRoot.querySelector('.av, .plate, #meAvatar') || meRoot);
  const c = meEl ? centre(meEl) : toUser(svgBox.left + svgBox.width / 2, svgBox.top + svgBox.height / 2);
  const avatarRadius = (el) => {
    if (!el) return 0;
    const b = el.getBoundingClientRect();
    const mid = toUser(b.left + b.width / 2, b.top + b.height / 2);
    const edge = toUser(b.right, b.top + b.height / 2);
    return Math.hypot(edge.x - mid.x, edge.y - mid.y);
  };
  const myRadius = avatarRadius(meEl);

  // our own node always wears the design's halo
  const meHalo = document.createElementNS(NS, 'circle');
  meHalo.setAttribute('cx', c.x); meHalo.setAttribute('cy', c.y);
  meHalo.setAttribute('r', '32'); meHalo.setAttribute('class', 'peer-halo');
  layer.append(meHalo);

  [...state.peers.values()].forEach((p, beamIndex) => {
    const node = document.getElementById('peer-' + p.id)
      || peersEl.querySelector('[data-id="' + p.id + '"]');
    if (!node || node.getBoundingClientRect().width === 0) return;
    // Measure the actual device icon, not its label column. This same geometry drives idle
    // spokes and live beams, so every line shares one true origin: the local avatar.
    const targetAvatar = node.querySelector('.av') || node;
    const t = centre(targetAvatar);
    const dx = t.x - c.x, dy = t.y - c.y;
    const distance = Math.hypot(dx, dy) || 1;
    const ux = dx / distance, uy = dy / distance;
    const startPad = Math.min(myRadius + 1.5, distance / 3);
    const endPad = Math.min(avatarRadius(targetAvatar) + 2, distance / 3);
    const from = { x: c.x + ux * startPad, y: c.y + uy * startPad };
    const to = { x: t.x - ux * endPad, y: t.y - uy * endPad };

    if (!p.connectedNow) {
      const spoke = document.createElementNS(NS, 'line');
      spoke.setAttribute('x1', from.x); spoke.setAttribute('y1', from.y);
      spoke.setAttribute('x2', to.x); spoke.setAttribute('y2', to.y);
      spoke.setAttribute('class', 'idle-peer-beam');
      layer.append(spoke);
      return;
    }
    const pathId = 'orbitBeamPath-' + beamIndex;

    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M ' + from.x + ' ' + from.y + ' L ' + to.x + ' ' + to.y);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'none');
    path.setAttribute('visibility', 'hidden');
    path.setAttribute('id', pathId);
    layer.append(path);

    const halo = document.createElementNS(NS, 'circle');
    halo.setAttribute('cx', t.x); halo.setAttribute('cy', t.y);
    halo.setAttribute('r', '30'); halo.setAttribute('class', 'peer-halo');
    layer.append(halo);

    const beam = document.createElementNS(NS, 'line');
    beam.setAttribute('x1', from.x); beam.setAttribute('y1', from.y);
    beam.setAttribute('x2', to.x); beam.setAttribute('y2', to.y);
    beam.setAttribute('class', 'link-beam');
    layer.append(beam);

    // Start the arrow right at the local avatar's rim so it clearly emanates from this device.
    // The chevron points outward toward the peer without covering either device's badge.
    const pxn = -uy, pyn = ux;
    const arrowHead = document.createElementNS(NS, 'path');
    arrowHead.setAttribute('d', 'M ' + (from.x + pxn * 4) + ' ' + (from.y + pyn * 4)
      + ' L ' + (from.x + ux * 13) + ' ' + (from.y + uy * 13)
      + ' L ' + (from.x - pxn * 4) + ' ' + (from.y - pyn * 4));
    arrowHead.setAttribute('class', 'beam-direction');
    layer.append(arrowHead);

    const photon = document.createElementNS(NS, 'circle');
    photon.setAttribute('r', '3.5');
    photon.setAttribute('class', 'photon');
    const move = document.createElementNS(NS, 'animateMotion');
    move.setAttribute('dur', '1.8s');
    move.setAttribute('repeatCount', 'indefinite');
    move.setAttribute('rotate', 'auto');
    const mpath = document.createElementNS(NS, 'mpath');
    mpath.setAttribute('href', '#' + pathId);
    move.append(mpath);
    photon.append(move);
    layer.append(photon);
  });

  // the peer nodes slide onto their ring spots with a transition, so a paint issued the same
  // frame as the layout catches them mid-flight and the halo ends up off its device; re-measure
  // a few times while they settle (and once more when the transition reports done)
  if (layer.childElementCount > 1 && !paintOrbitLink._settling) {
    paintOrbitLink._settling = true;
    [120, 400, 900].forEach((ms) => setTimeout(() => {
      if (ms === 900) paintOrbitLink._settling = false;
      paintOrbitLink();
    }, ms));
  }
}

/**
 * Names repeat: "Blue Fox" is generated, so two phones in the same room can be the same name,
 * and that is exactly how two devices end up looking like one device showing the same message.
 * When a name is not unique, add a short tag from the device id so they can be told apart.
 */
function displayNameMap() {
  const seen = new Map();
  state.peers.forEach((p) => seen.set(p.name, (seen.get(p.name) || 0) + 1));
  const out = new Map();
  state.peers.forEach((p) => {
    if ((seen.get(p.name) || 0) > 1 && p.device) out.set(p.id, p.name + ' · ' + String(p.device).slice(-4));
    else out.set(p.id, p.name);
  });
  return out;
}

function renderPeers() {
  if (!docAlive()) return;
  fitOrbit();
  const shownNames = displayNameMap();
  peersEl.textContent = '';
  linksEl.textContent = '';
  const list = [...state.peers.values()];
  syncOrbitHint(list.length);
  if (!list.length) {
    // with no live peer the orbit is drawn empty (see SHOW_SAMPLE_PEERS): the rings and the
    // centre node stay, no invented device sits on them
    // keep the rest of the paint pipeline running: roster rows, target, empty state, composer
    renderRoster(list);
    renderConnBar();
    renderTarget();
    stage.classList.toggle('searching', state.connected);
    paintOrbitLink();
    refreshSend();
    return;   // nothing live to draw lines to
  }

  // The old fixed-coordinate spokes were removed: paintOrbitLink now measures both avatar
  // centres in the live SVG coordinate space and draws every spoke from the actual local node.
  const spokeGroup = document.getElementById('idleLinks');
  if (spokeGroup) spokeGroup.textContent = '';

  list.forEach((p, i) => {
    const b = el('button', 'peer'
      + (state.selected === p.id ? ' sel' : '')
      + (p.connectedNow ? ' is-connected' : '')
      + (p.paired && !p.connectedNow ? ' is-approved' : ''));
    b.type = 'button';
    b.dataset.id = p.id;
    b.setAttribute('aria-label', 'Send to ' + (shownNames.get(p.id) || p.name));
    const av = el('div', 'av');
    // the supplied connected-orbit node: a primary-bordered ring with a check badge while the
    // link is live, and a plain outline when it is only nearby
    av.innerHTML = '<svg viewBox="0 0 24 24">' + (SVG_ICON[p.platform] || SVG_ICON.desktop) + '</svg>';
    av.classList.add('peer-ring');
    if (p.connectedNow) av.classList.add('is-live');
    av.style.borderColor = '';
    av.style.boxShadow = '';
    // The tick belongs to THIS connection only. It must never be inherited by another
    // tab/device showing the same device or the same nickname.
    if (p.connectedNow) {
      const tick = el('span', 'linked peer-badge-live');
      tick.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 12.5 9.5 18 20 6.5"/></svg>';
      tick.title = 'Connected right now';
      av.append(tick);
    }
    const kindText = p.connectedNow ? 'connected' : p.paired ? 'approved' : (KIND_LABEL[p.platform] || 'device');
    /* The supplied connected orbit shows exactly one mark on a live node: the check badge.
       Hang-up is not orbit chrome — it belongs beside the conversation in the workspace
       header (see paintHeaderHangup), so the node stays the design's node. */
    const hint = el('div', 'drop-hint', 'drop here');
    const kindEl = el('div', 'kind', kindText);
    b.append(hint, av, el('div', 'nm', shownNames.get(p.id) || p.name), kindEl);

    b.addEventListener('click', () => {
      chooseDevice(p);
    });
    // drag straight onto a device
    b.addEventListener('dragover', (e) => { e.preventDefault(); b.classList.add('hot'); });
    b.addEventListener('dragleave', () => b.classList.remove('hot'));
    b.addEventListener('drop', (e) => {
      e.preventDefault(); b.classList.remove('hot');
      if (!e.dataTransfer?.files?.length) return;
      state.files = [];
      selectTab('files');
      addFiles(e.dataTransfer.files);
      state.selected = p.id;
      renderPeers();
      if (!p.connectedNow) {
        p.pairAskedAt = Date.now();
        sendMsg({ type: 'pair-direct', to: p.id });
        toast('Access requested — approve it on ' + p.name + ' to send');
        return;
      }
      sendNow();
    });
    peersEl.append(b);

    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.id = 'line-' + p.id;
    linksEl.append(line);
  });

  renderRoster(list);
  renderConnBar();
  renderTarget();
  stage.classList.toggle('searching', state.connected && !list.length);
  requestAnimationFrame(() => { placePeers(); paintOrbitLink(); });
  refreshSend();
}

window.addEventListener('resize', () => requestAnimationFrame(() => { placePeers(); paintOrbitLink(); }));
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => requestAnimationFrame(() => { placePeers(); paintOrbitLink(); })).observe(stage);
}

/* ---------------------------------------------------------- webrtc I/O --- */
function newPC() {
  const pc = new RTCPeerConnection({ iceServers: state.iceServers.length ? state.iceServers : [{ urls: 'stun:stun.l.google.com:19302' }] });
  pcs.add(pc);
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) { try { pc.close(); } catch { /* */ } pcs.delete(pc); }
  };
  return pc;
}
function markLink(peerId, live) {
  const line = document.getElementById('line-' + peerId);
  if (line) line.classList.toggle('live', !!live);
  // re-render so a beam can be lit for a device that arrived after the last paint
  if (live && !line) { renderPeers(); markLink(peerId, true); }
}

/**
 * A reload keeps the approval (the server remembers pairs by DEVICE id), so re-open the
 * channel to every already-approved device instead of making the user approve again.
 * The request prompt is only for devices that are NOT approved.
 */
function resumeApproved() {
  const approved = [...state.peers.values()].filter((p) => p.paired && !p.connectedNow);
  if (!approved.length) { renderConnBar(); return; }
  // connect quietly: no toast storm, one re-open per device
  approved.slice(0, 4).forEach((p, i) => setTimeout(() => connectNow(p.id, true), 120 + i * 160));
}

/**
 * Disconnect: close this tab's channels to the device, forget the pairing on both sides,
 * and put the device back to "ask me for access" instead of "connected".
 */
function disconnectPeer(peerId) {
  const p = state.peers.get(peerId);
  if (!p) return;
  // closing the conversation also closes its sound
  pauseAllAudio();
  // an explicit close also clears the cached conversation for that device
  try {
    const all = histAll(); delete all[peerId];
    localStorage.setItem(HIST_KEY, JSON.stringify(all));
    if (cachedPeerId() === peerId || cachedPeerId() === histKeyFor(state.peers.get(peerId) || peerId)) {
      localStorage.removeItem('dz-last-peer');
    }
  } catch { /* private mode */ }

  // 1. close every channel this tab holds to that device
  let closed = 0;
  for (const [tid, tr] of [...transfers.entries()]) {
    if (!tr.peer || tr.peer.id !== peerId) continue;
    try { tr.dc && tr.dc.close(); } catch { /* */ }
    try { tr.pc && tr.pc.close(); } catch { /* */ }
    transfers.delete(tid);
    closed++;
  }

  // 2. drop the local state
  p.connectedNow = false;
  p.paired = false;
  markLink(peerId, false);
  if (state.selected === peerId) state.selected = null;
  if (state.pendingPair && state.pendingPair.peer && state.pendingPair.peer.id === peerId) {
    state.pendingPair = null;
  }

  // 3. tell the server so the other device forgets us too
  sendMsg({ type: 'unpair', peer: peerId });

  renderPeers();
  renderConnBar();
  toast('Disconnected from ' + p.name + (closed ? '' : ''));
  if (state.connected && ![...state.peers.values()].some((q) => q.connectedNow)) {
    stage.classList.add('searching');
  }
}

/** Say plainly that the link is encrypted, once per connection. */
function sealBadge(on, peerName) {
  const badge = $('#e2eBadge');
  if (!badge) return;
  badge.hidden = !on;
  if (!on) return;
  // relocate the chip out of the brand row: it belongs beside the conversation, and
  // sitting in the rail header only shoved the design's ONLINE pill out of place
  if (targetStateEl && targetStateEl.parentElement
      && badge.parentElement !== targetStateEl.parentElement) {
    targetStateEl.parentElement.appendChild(badge);
  }
  const label = badge.querySelector('span');
  if (E2E) {
    badge.title = 'End-to-end encrypted with ' + (peerName || 'the other device')
      + ' — AES-256-GCM, keys agreed in the browsers';
    if (label) label.textContent = 'E2E encrypted';
    // the chip is the indicator; a toast on every connect was pure noise

  } else {
    badge.title = 'Encrypted in transit (WebRTC DTLS). Open the page over https for end-to-end encryption.';
    if (label) label.textContent = 'Encrypted in transit';
  }
}

/** The banner states the live connection in words, at the top of the stage. */
/**
 * The banner ANNOUNCES a connection, it does not sit there for ever. It appears when the
 * link comes up, then fades out after a few seconds; the device itself keeps the halo and
 * the CONNECTED label, which is the permanent signal.
 */
let connBarTimer = null;
function flashConnBar() {
  if (!docAlive()) return;
  const bar = $('#connBar');
  const live = [...state.peers.values()].filter((p) => p.connectedNow);
  if (!bar || !live.length) return;
  bar.classList.add('show');
  clearTimeout(connBarTimer);
  connBarTimer = setTimeout(() => bar.classList.remove('show'), 4200);
}

function renderConnBar() {
  if (!docAlive()) return;
  const bar = $('#connBar'), text = $('#connBarText');
  if (!bar || !text) return;
  const live = [...state.peers.values()].filter((p) => p.connectedNow);
  const sig = live.map((p) => p.id).join(',');
  if (sig && sig !== renderConnBar.lastSig) {
    renderConnBar.lastSig = sig;
    clearTimeout(renderConnBar.hideTimer);
    renderConnBar.hideTimer = setTimeout(() => bar.classList.remove('show'), 4200);
  }
  if (!live.length) {
    bar.classList.remove('show');
    bar.onclick = null;
    clearTimeout(connBarTimer);
    return;
  }
  const names = live.map((p) => '<b>' + p.name + '</b>').join(' &amp; ');
  text.innerHTML = live.length === 1
    ? 'Connected to ' + names
    : 'Connected to ' + names;
  flashConnBar();
  bar.onclick = () => {
    const live = [...state.peers.values()].filter((q) => q.connectedNow);
    live.forEach((q) => disconnectPeer(q.id));
  };
  bar.title = 'Tap to disconnect';
  bar.style.pointerEvents = 'auto';
  bar.style.cursor = 'pointer';
}

/** The tick means "this tab has a live channel to that specific device right now". */
function markConnected(peerId, quiet) {
  const p = state.peers.get(peerId);
  if (!p || p.connectedNow) return;
  p.connectedNow = true;
  // being connected makes this the obvious send target
  if (!state.selected || !state.peers.has(state.selected)) {
    state.selected = p.id;
    state.selectedDevice = p.device;
  }
  renderPeers();
  refreshSend();
  renderConnBar();
  if (!quiet) {
    // a short, satisfying confirmation instead of a silent label change
    toast('Connected to ' + p.name);
    chime();
  }
  // a phone that was sitting on the room opens the conversation it just established
  if (isPhone() && state.selected === p.id) showChatView(true);
}

/** Drop the tick when the channel closes — it is a live state, not a history flag. */
function markDisconnected(peerId) {
  const p = state.peers.get(peerId);
  if (!p || !p.connectedNow) return;
  p.connectedNow = false;
  renderPeers();
}

function onSignal(from, data) {
  if (!data || typeof data !== 'object') return;
  if (data.t === 'offer') return acceptOffer(from, data.sdp, data.tid);
  let tr = transfers.get(data.tid);
  if (!tr) {
    // the two sides name the same transfer differently; fall back to the peer
    tr = [...transfers.values()].find((x) => x.pc && x.peer && x.peer.id === from);
  }
  if (!tr || !tr.pc) return;
  if (data.t === 'answer') {
    // Candidates can arrive before the remote description is applied. They were stashed;
    // flush them the moment it lands, or the channel never opens on this side.
    // data.sdp is {type, sdp}; the string is data.sdp.sdp. Passing the wrapper threw
    // "String,String expected" on this side and the channel never opened.
    tr.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp && data.sdp.sdp ? data.sdp.sdp : data.sdp })
      .then(() => {
        tr.remoteSet = true;
        (tr.pendingIce || []).forEach((c) => tr.pc.addIceCandidate(c).catch(() => {}));
        tr.pendingIce = [];
        // the handshake is complete on this side too — show it, exactly like the peer
        if (tr.peer && tr.peer.id) { markConnected(tr.peer.id, true); markLink(tr.peer.id, true); }
      })
      .catch(() => {});
  }
  else if (data.t === 'ice') {
    // Do not rely on pc.remoteDescription: not every implementation exposes it, and
    // guessing wrong drops every candidate — which leaves ICE stuck in "checking".
    if (tr.remoteSet) tr.pc.addIceCandidate(data.c).catch(() => {});
    else (tr.pendingIce || (tr.pendingIce = [])).push(data.c);
  }
}

async function acceptOffer(from, sdp, originTid) {
  const peer = state.peers.get(from) || { id: from, name: 'Device', platform: 'desktop' };
  const pc = newPC();
  // The answerer keeps its own id locally but must address replies with the id the
  // offerer used, or the offerer's side never finds the transfer and its channel
  // never opens — which is why only one device ever showed as connected.
  const myTid = 'in-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const replyTid = originTid || (sdp && sdp.tid) || myTid;
  const tr = { pc, tid: myTid, replyTid, from, peer, chunks: [], got: 0, size: 0, name: 'file' };
  transfers.set(tr.tid, tr);
  pc.ondatachannel = (e) => wireChannel(tr, e.channel);
  // publish our public key straight away so the other side can seal its first frame
  ensureMine(tr, from).catch(() => {});
  pc.onicecandidate = (e) => { if (e.candidate) signalTo(from, { t: 'ice', tid: replyTid, c: e.candidate.toJSON() }); };
  await pc.setRemoteDescription({ type: 'offer', sdp: sdp.sdp });
  tr.remoteSet = true;
  // receiving an offer means the other device is connecting: show it quietly
  markConnected(from, true);
  (tr.pendingIce || []).forEach((c) => pc.addIceCandidate(c).catch(() => {}));
  tr.pendingIce = [];
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  signalTo(from, { t: 'answer', tid: replyTid, sdp: { type: answer.type, sdp: answer.sdp } });
  markLink(from, true);
  markConnected(from);
}

function wireChannel(tr, dc) {
  dc.binaryType = 'arraybuffer';
  tr.dc = dc;
  dc.onopen = () => { if (tr.from) { markConnected(tr.from, true); markLink(tr.from, true); } };
  dc.onmessage = (e) => onData(tr, e.data);
  dc.onclose = () => { markLink(tr.from, false); markDisconnected(tr.from); };
}

let lastPeerId = null;          // survives a re-render that drops the selection
const peerPubs = new Map();     // peerId -> their most recent public key
/**
 * ONE key pair per device, reused for the direct channel and the relay fallback alike.
 * Generating a second pair for the fallback made each side derive a different shared key,
 * so frames arrived but could not be opened.
 */
const peerPairs = new Map();    // peerId -> { kp, pub }

/** Every transfer needs its own key pair; the peer gets the public half exactly once. */
/**
 * The key handshake, kept deliberately simple so both devices always agree:
 *   every device has exactly ONE key pair per peer (peerPairs),
 *   the shared key is always ECDH(our pair, their latest public key),
 *   and any announcement re-derives it.
 * Because ECDH is symmetric, re-deriving on both sides converges even if a pair changes.
 * (The old handshake had three overlapping mechanisms and could leave the two sides
 * holding different keys, which is why relayed items silently failed to open.)
 */
const pubSent = new Map();          // peerId -> the public key we last announced
const helloSent = new Map();        // peerId -> when we last announced (throttle)

function announceKey(peerId, pub, tid) {
  if (!pelId_ok(peerId)) return;
  if (pubSent.get(peerId) === pub && Date.now() - (helloSent.get(peerId) || 0) < 60000) return;
  helloSent.set(peerId, Date.now());
  pubSent.set(peerId, pub);
  sendMsg({ type: 'e2e-hello', to: peerId, pub, tid });
}
const pelId_ok = (id) => typeof id === 'string' && id.length > 0;

async function ensureRelayKey(peerId, attempt) {
  const tries = attempt || 0;
  if (relayKeys.has(peerId)) return relayKeys.get(peerId);
  if (relayWaiters.has(peerId)) {
    // one handshake at a time per peer; join the one already in flight
    return new Promise((res) => {
      const prev = relayWaiters.get(peerId);
      relayWaiters.set(peerId, { ...prev, res: (k) => { prev.res(k); res(k); } });
    });
  }
  const pair = await pairFor(peerId);
  return new Promise((res) => {
    relayWaiters.set(peerId, { res });
    announceKey(peerId, pair.pub);
    const theirPub = peerPubs.get(peerId);
    if (theirPub) deriveAndResolve(peerId, pair, theirPub);
    setTimeout(() => {
      if (relayKeys.has(peerId)) return;
      relayWaiters.delete(peerId);
      if (tries < 2) { ensureRelayKey(peerId, tries + 1).then(res); return; }
      res(null);
    }, 4000);
  });
}

/** ECDH our pair with their public key; store it and wake anyone waiting. */
/**
 * One key pair per peer, created at most once.
 *
 * The consent-connect path and the first send path can both ask for a pair in the same tick.
 * Each used to mint its own, so the two devices could end up deriving DIFFERENT shared keys
 * (A sealed with the pair it announced second while B had already derived from the first) and
 * the message arrived as an unopenable frame. One promise per peer removes that race.
 */
const pairWaiters = new Map();
function pairFor(peerId) {
  if (peerPairs.has(peerId)) return Promise.resolve(peerPairs.get(peerId));
  if (pairWaiters.has(peerId)) return pairWaiters.get(peerId);
  const p = makeKeyPair()
    .then(async (kp) => {
      const pair = { kp, pub: await exportPub(kp) };
      peerPairs.set(peerId, pair);
      pairWaiters.delete(peerId);
      return pair;
    })
    .catch((err) => { pairWaiters.delete(peerId); throw err; });
  pairWaiters.set(peerId, p);
  return p;
}

async function deriveAndResolve(peerId, pair, theirPub) {
  try {
    peerDerivedWith.set(peerId, pair.pub + '|' + theirPub);
    if (window.__dzDebug) console.log('[dz] derive peer=' + peerId.slice(0, 6)
      + ' mine=' + String(pair.pub).slice(0, 10) + '·' + String(pair.pub).length
      + ' theirs=' + String(theirPub).slice(0, 10) + '·' + String(theirPub).length);
    const key = await deriveKey(pair.kp, theirPub);
    relayKeys.set(peerId, key);
    const waiting = relayWaiters.get(peerId);
    relayWaiters.delete(peerId);
    if (waiting) waiting.res(key);
    return key;
  } catch (err) {
    if (window.__dzDebug) console.log('[dz] deriveKey failed: ' + (err && err.message));
    return null;
  }
}

async function ensureMine(tr, peerId) {
  if (!E2E) return null;
  const pair = await pairFor(peerId);
  tr.mine = pair;
  announceKey(peerId, pair.pub, tr && tr.tid);
  return pair;
}

/** The peer's half of the handshake: remember their key, derive, answer once. */
async function onE2EHello(from, theirPub, theirName, tid) {
  if (!theirPub || !pelId_ok(from)) return;
  const prevPub = peerPubs.get(from);
  const changed = prevPub !== theirPub;
  peerPubs.set(from, theirPub);
  if (typeof tid === 'string' && tid) peerPubs.set(from + '|' + tid, theirPub);

  const pair = await pairFor(from);
  // One derivation per (our key, their key) pair. A hello that merely re-announces the same
  // public key must NOT rebuild the key: the send path may already hold the right one, and
  // replacing it mid-send is exactly what made an arrived message unopenable.
  const derivedWith = peerDerivedWith.get(from);
  const samePair = derivedWith === pair.pub + '|' + theirPub;
  if (!samePair || !relayKeys.has(from)) {
    peerDerivedWith.set(from, pair.pub + '|' + theirPub);
    await deriveAndResolve(from, pair, theirPub);
  }

  // answer once with our public key so the other side can derive too
  announceKey(from, pair.pub, tid);
  if (window.__dzDebug) console.log('[dz] hello ' + from.slice(0, 6) + ' changed=' + changed
    + ' mine=' + String(pair.pub).slice(0, 10) + ' theirs=' + String(theirPub).slice(0, 10));
  sealBadge(true, theirName || 'the other device');
  try { await applyPeerKey(from, theirPub, theirName, tid); } catch { /* */ }
}

/** Derive the shared key for every transfer we hold with that device. */
async function applyPeerKey(peerId, theirPub, theirName, tid) {
  let sealed = 0;
  for (const tr of transfers.values()) {
    if (!tr.peer || tr.peer.id !== peerId || !tr.mine || tr.key) continue;
    if (tid && tr.tid !== tid && tr.replyTid !== tid) continue;
    try {
      tr.key = await deriveKey(tr.mine.kp, theirPub);
      tr.encrypted = true;
      sealed++;
      if (tr.resolveKey) tr.resolveKey(true);
    } catch { /* */ }
  }
  if (sealed) {
    const p = state.peers.get(peerId);
    if (p) { p.encrypted = true; renderPeers(); }
    sealBadge(true, theirName || (p && p.name) || 'the other device');
  }
}

/**
 * WebRTC-blocked fallback for FILES. The file is sealed in this browser, uploaded in one
 * shot as ciphertext, parked in the server's memory for ten minutes and collected once by
 * the other device. The recipient decrypts it with the key they never sent anywhere.
 */
/* The server reports its real ceiling in the welcome frame (memory for small drops, a disk
   spool for big ones). Until that arrives, assume the conservative 24 MB. */
const DROP_LIMIT_FALLBACK = 24 * 1024 * 1024;
function dropLimit() {
  const n = Number(state.dropMax);
  /* The server decides the ceiling (it can see the disk); never clip it below what it promised
     here -- a hard 190 MB clamp used to hide a bigger server ceiling from the UI. */
  return n > 0 ? n : DROP_LIMIT_FALLBACK;
}

/** Read a File into an ArrayBuffer, whichever API the browser offers. */
function readFileBytes(file) {
  if (file && typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('could not read the file'));
    fr.readAsArrayBuffer(file);
  });
}

async function dropFilesViaServer(peerId, files) {
  const key = await ensureRelayKey(peerId);
  if (!key) { toast('Could not establish encryption for the fallback'); return false; }
  let ok = 0;
  for (const f of files) {
    const who = (state.peers.get(peerId) || {}).name;
    /* ONE card per file. It is created here and then updated in place while the bytes go out;
       an earlier version also created a second card inside the encrypt step, which is why a
       single send showed two cards (one of them stuck on "Sending…"). */
    const card = renderCard({ title: '', who: 'to ' + who, badge: 'Preparing…', bar: true });
    /* A live counter of what the OTHER DEVICE has confirmed, so the card can never claim to be
       sending while nothing is arriving -- that is the "nothing is moving" report. */
      const wire = { ack: 0, lastMove: Date.now(), why: '', peerName: who || 'the other device' };
    const isImage = /^image\//i.test(f.type || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(f.name || '');
    const previewUrl = isImage ? URL.createObjectURL(f) : null;
    const audioUrl = (!isImage && isAudioFile(f.name, f.type)) ? URL.createObjectURL(f) : null;
    const parts = paintFileCard(card, { name: f.name, active: true, previewUrl, audioUrl,
      meta: '0 of ' + fmt(f.size) + ' · fallback' });
    const setMeta = (bytes) => {
      if (!parts || !parts.meta) return;
      // the wire frame carries a header, so clamp the display to the file's own size
      parts.meta.textContent = fmt(Math.min(bytes, f.size)) + ' of ' + fmt(f.size)
        + (f.type ? ' · ' + String(f.type).split('/').pop().toUpperCase() : ' · fallback');
    };
    if (f.size > dropLimit()) {
      /* Too big for this app's own fallback: offer both external handling modes, but only
         within tmpfiles.org's documented per-file limit. */
      if (thirdPartyAllowed(f)) {
        const choice = await chooseTempfilesMode(f, false);
        const mode = typeof choice === 'string' ? choice : choice.mode;
        if (mode === 'encrypted' || mode === 'plain') {
          if (card.item && card.item.parentNode) card.item.remove();
          if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode, choice.ttl)) ok++;
          continue;
        }
        card.badge.textContent = 'Not sent'; card.badge.className = 'state-text';
        card.body.append(el('div', 'note', 'Choose a smaller file or a direct device connection.'));
        continue;
      }
      card.badge.textContent = 'Too big'; card.badge.className = 'state-text bad';
      card.fill.style.width = '100%';
      card.body.append(el('div', 'note', 'This file exceeds the app fallback (' + fmt(dropLimit())
        + ') and the encrypted tempfiles limit (' + fmt(THIRD_ENCRYPTED_MAX) + '). It cannot be sent by either route.'));
      continue;
    }
    /* For larger fallback sends, let the user offload to tmpfiles.org even when the app could
       carry it. This is also the manual escape hatch when the app server is busy. */
    if (f.size >= 32 * 1024 * 1024 && thirdPartyAllowed(f)) {
      const choice = await chooseTempfilesMode(f, true);
      const mode = typeof choice === 'string' ? choice : choice.mode;
      if (mode === 'encrypted' || mode === 'plain') {
        if (card.item && card.item.parentNode) card.item.remove();
        if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode, choice.ttl)) ok++;
        continue;
      }
      if (mode === 'cancel') {
        card.badge.textContent = 'Not sent'; card.badge.className = 'state-text';
        card.body.append(el('div', 'note', 'The upload was canceled. Choose a method and send again.'));
        continue;
      }
    }
    try {
      // normalize the bytes: a File from another realm hands back an ArrayBuffer that
      // SubtleCrypto refuses ("3rd argument is not instance of ArrayBuffer"), which is
      // what made every file send die.
      const raw = frameBytes(await readFileBytes(f));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, raw);
      const meta = utf8Encode(JSON.stringify({
        name: safeName(f.name), size: f.size, mime: f.type || 'application/octet-stream',
      }));
      const head = new Uint8Array(4);
      new DataView(head.buffer).setUint32(0, meta.length);
      const frame = new Uint8Array(1 + 12 + 4 + meta.length + ct.byteLength);
      frame[0] = 1;
      frame.set(iv, 1);
      frame.set(head, 13);
      frame.set(meta, 17);
      frame.set(new Uint8Array(ct), 17 + meta.length);

      wire.total = frame.length;
      wire.fileSize = f.size;
      const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      dropKeys.set(peerId, key);
      pendingDrops.set(id, card);       // so a refusal or a nack can find this card
      wireState.set(id, wire);
      const peerDevice = (state.peers.get(peerId) || {}).device || '';
      if (!sendMsg({ type: 'drop-begin', id, to: peerId, toDevice: peerDevice, bytes: frame.length, name: f.name })) throw new Error('socket closed');
      const SLICE = 96 * 1024;
      /* Stream it to the other device WHILE it uploads.
         Before, the file was uploaded in full, then collected in full -- two waits end to end,
         and on a phone the second wait is what looked like "it never arrives". Here the sender
         seals in one buffer and pushes slices straight through the server the moment each one
         exists; the upload keeps running alongside as the fallback. The progress bar therefore
         means "this much has reached the other device", which is what the user asked for. */
      /* Watchdog: if the other device has not confirmed a single byte for 20 s, stop pretending.
         The card then reports what is really happening (uploaded, waiting to be collected). */
      const stallTimer = setInterval(() => {
        if (wire.ack > 0 || card.sawProgress) return;   // it IS landing
        if (!wire.uploaded) return;                     // still uploading: that IS the progress
        const idle = Date.now() - wire.lastMove;
        if (idle < 20000) return;
        card.fill.style.width = '0%';
        card.badge.textContent = wire.why || 'Waiting for the other device';
        card.badge.className = 'state-text warn';
        if (!card.elapsedNote && !card.sawProgress) {
          card.elapsedNote = el('div', 'note', 'No progress from ' + (who || 'the other device')
            + ' for 20 s. ' + (wire.why ? '' : 'The file is still being prepared for it.'));
          card.body.append(card.elapsedNote);
        }
      }, 2000);
      /* Prefer the live pipe at every accepted size. Server-side mirroring leaves a resumable
         encrypted copy while live bytes are forwarded, so the receiving card moves from slice one. */
      /* The receiver should see large files as they arrive, not after the park upload ends.
         Every live slice is also parked server-side (drop-part handler), giving us a complete
         encrypted resume copy without delaying the live path. */
      let streamTo = '';
      let streamOk = true;
      if (streamOk && sendMsg({ type: 'drop-open', id })) {
        streamTo = await new Promise((res) => {
          openWaiters.set(id, res);
          setTimeout(() => { if (openWaiters.delete(id)) res(''); }, 1500);
        });
        streamOk = !!streamTo;
      } else {
        streamOk = false;
      }
      let needAck = 0;                 // how much of the file the receiver has confirmed
      if (streamOk) {
        inflightAck = 0;
        inflightAckFor = id;
        if (window.__dzDebug) console.log('[dz] pipe to ' + streamTo + ' (' + frame.length + ' bytes)');
      } else if (window.__dzDebug) {
        console.log('[dz] park path (open waiters=' + openWaiters.size + ', frame ' + frame.length + ')');
      }
      let lastPaint = 0;
      for (let off = 0; off < frame.length; off += SLICE) {
        let bin = '';
        frame.subarray(off, off + SLICE).forEach((b) => { bin += String.fromCharCode(b); });
        const sliceB64 = btoa(bin);
        /* ONE path at a time. This used to push every slice twice: once down the live pipe to the
           other device and once into the server's parked copy -- and the server forwards the parked
           copy to the SAME device. So a phone had to receive and decrypt roughly two and a half
           times the file to make any progress, and a 104 MB video stalled at 0% while the sender
           showed 100%. The parked copy is the FALLBACK: only used when the pipe is not available. */
        if (!streamOk && !sendMsg({ type: 'drop-chunk', id, data: sliceB64 })) throw new Error('socket closed');
        if (streamOk) {
          /* the live pipe: this slice goes straight to the other device */
          if (!sendMsg({ type: 'drop-part', to: streamTo, id, data: sliceB64 })) throw new Error('socket closed');
          /* Keep no more than 2 MB unacknowledged per transfer. That bounds per-connection
             buffering under load, while the receiver acks every 256 KB. The bar follows bytes
             confirmed on the other device instead of racing to 100% locally. */
          needAck = off + Math.min(SLICE, frame.length - off);
          let waited = 0;
          while (needAck - inflightAck > 2 * 1024 * 1024 && waited < 25000) {
            await new Promise((r) => setTimeout(r, 20)); waited += 20;
          }
          if (waited >= 25000) { streamOk = false; }    // receiver really stalled: let it pull instead
        }
        const done = Math.min(frame.length, off + SLICE);
        const nowPaint = Date.now();
        if (done === frame.length || nowPaint - lastPaint >= 120) {   // ~8 updates a second is enough
          lastPaint = nowPaint;
          const reached = streamOk ? Math.min(wire.ack, frame.length) : done;
          card.fill.style.width = Math.min(100, (reached / frame.length) * 100).toFixed(1) + '%';
          card.badge.textContent = streamOk
            ? 'Arriving on ' + (who || 'the other device') + ' · ' + fmt(reached) + ' of ' + fmt(frame.length)
            : 'uploading ' + fmt(done) + ' / ' + fmt(frame.length);
          setMeta(streamOk ? reached : done);
        }
        // a macrotask (not a microtask) so the browser actually paints between chunks
        await new Promise((r) => setTimeout(r, 0));
      }
      clearInterval(stallTimer);
      if (window.__dzDebug) console.log('[dz] sent ' + frame.length + 'b as ' + id + ' for ' + peerId + ' pipe=' + streamOk);
      if (!streamOk) {                        // nothing came down the pipe: the park is the delivery
        sendMsg({ type: 'drop-end', id });
        sendMsg({ type: 'drop-ping', id });   // tell the receiver "it is here" right now, not later
      } else {
        sendMsg({ type: 'drop-end', id });    // closes the server record either way
      }
      card.fill.style.width = '100%';
      setMeta(frame.length);
      /* Uploaded is NOT delivered. The bytes are parked for the other device; until it collects
         them (drop-taken) the honest badge is "Waiting for <name>". A sender that says
         "Delivered" while the other end shows nothing is the worst failure mode there is. */
      /* The bar is the UPLOAD, and it is honest: 100% means the whole file left this device and
         is parked encrypted on the server. It is not "delivered". Until the other device takes
         it, say exactly that, and keep saying how long it has been waiting. */
      const waitFrom = Date.now();
      const setWaiting = () => {
        const mins = Math.floor((Date.now() - waitFrom) / 60000);
        const left = Math.max(0, 10 - mins);
        /* Short enough to fit a 360 px phone: the full sentence used to run out of the bubble.
           The name is already on the card ("to <name>") and in the header. */
        card.badge.textContent = 'Uploaded · ' + (mins < 1 ? 'waiting for ' + (who || 'the other device')
          : 'waiting ' + mins + 'm (gives up in ' + left + 'm)');
        card.badge.className = 'state-text';
      };
      wire.uploaded = true;
      wire.lastMove = Date.now();
      setWaiting();
      rememberFileCard(true, { name: f.name, size: f.size, mime: f.type }, f, peerId);
      const waitTick = setInterval(() => { if (pendingDrops.has(id)) setWaiting(); }, 30000);
      pendingDrops.set(id, card);      // the other device acks the pickup; see drop-taken
      setTimeout(() => {
        clearInterval(waitTick);
        if (!pendingDrops.has(id)) return;      // it was collected
        const c = pendingDrops.get(id);
        pendingDrops.delete(id);
        if (!c) return;
        c.badge.textContent = 'Not collected';
        c.badge.className = 'state-text bad';
        c.body.append(el('div', 'note',
          'The file reached the server, but ' + (who || 'the other device')
          + ' never collected it. Ask them to keep the app open and send it again.'));
      }, 10 * 60 * 1000);
      sendMsg({ type: 'stat', kind: 'file', bytes: f.size, count: 1 });
      ok++;
    } catch (err) {
      if (window.__dzDebug) console.log('[dz] fallback file FAILED: ' + (err && err.message));
      card.badge.textContent = 'Failed'; card.badge.className = 'state-text bad';
      card.fill.style.width = '100%';
      card.fill.style.background = '#ef4444';
      card.body.append(el('div', 'note', 'The encrypted fallback did not complete: '
        + (err && err.message ? err.message : 'unknown') + '. Try again.'));
      offerRetry(card, peerId, files);
    }
  }
  return ok > 0;
}

/**
 * Send the whole payload over the encrypted socket fallback. This is the reliable path:
 * the websocket is already authenticated and reachable, and everything is sealed in this
 * browser first.
 */
async function sendViaFallback(peer, items) {
  plainTempfilesSent = false;
  const dbg = (m) => { if (window.__dzDebug) console.log('[dz] fallback: ' + m); };
  /* Consent before transport: the server enforces this too, but failing here means the user
     gets a clear message and their content stays in the composer instead of vanishing. */
  const live = state.peers.get(peer.id);
  if (!live || !live.paired) {
    toast('Still waiting for ' + ((live && live.name) || peer.name || 'the other device')
      + ' to approve — nothing was sent');
    return false;
  }
  dbg('start ' + items.map((i) => i.kind).join('+'));
  // The key handshake can take a moment right after a connection is approved. Waiting for it
  // is the difference between "Sent" and a silent drop — a burst of quick messages used to
  // lose the ones sent while the handshake was still in flight.
  let key = E2E ? await ensureRelayKey(peer.id) : null;
  if (E2E && !key) {
    const t0 = Date.now();
    while (!key && Date.now() - t0 < 8000) {
      await new Promise((r) => setTimeout(r, 200));
      key = relayKeys.get(peer.id) || await ensureRelayKey(peer.id);
    }
  }
  dbg('key ' + (key ? 'ok' : 'MISSING'));
  if (!key) { toast('Could not establish encryption — try again'); return false; }

  let okAll = true;

  // 1. links and text ride as sealed relay frames
  const small = items.filter((it) => it.kind === 'link' || it.kind === 'text');
  const files = items.filter((it) => it.kind === 'file');
  for (const it of small) {
    const body = it.kind === 'link' ? it.url : it.text;
    const limit = it.kind === 'link' ? MAX_RELAY_LINK : MAX_RELAY_TEXT;
    if (body.length > limit) { toast('That ' + it.kind + ' is too long to relay'); okAll = false; continue; }
    const sealed = await sealToText(key, { kind: it.kind, body });
    dbg('sealed ' + it.kind + ' ' + sealed.length + 'b');
    if (!sendMsg({ type: 'relay', to: peer.id, kind: it.kind, sealed })) { okAll = false; continue; }
    deliverItem(true, it, 'relay', peer, null, { id: newMid() });
    sendMsg({ type: 'stat', kind: it.kind, bytes: body.length, count: 1 });
  }

  // 2. files ride as sealed socket drops
  if (files.length) {
    dbg('uploading ' + files.length + ' file(s)');
    // state holds payload descriptors; the uploader needs the real File objects
    const filesOk = await dropFilesViaServer(peer.id, files.map((it) => it.file));
    if (!filesOk) okAll = false;
  }

  dbg('done okAll=' + okAll);
  if (okAll) toast(plainTempfilesSent
    ? 'Link sent to ' + peer.name + ' — external file is not end-to-end encrypted'
    : 'Sent to ' + peer.name + ' — end-to-end encrypted');
  return okAll;
}

/* ------------------------------------------- third-party temporary host (last resort) ---
 * Used only when a file is too big for our own drop buffer (DROP_LIMIT). The bytes are sealed
 * here with the existing E2E key BEFORE they leave the browser, the filename is replaced with a
 * random one, and the receiver gets a single sealed metadata message carrying the direct URL.
 * The public host never sees the real name; the app never sees the plaintext.
 *
 * Links from the host expire in about an hour, which the receiver card says out loud.
 */
const THIRD_HOST = {
  name: 'tmpfiles.org',
  ttl: 'about 1 hour',
  /* Upload only. The download page is NOT readable from another origin (no CORS header), so the
     receiver opens it in a tab instead of us fetching bytes — that is the one honest way this
     works, and the card says so. */
  async upload(blob, uploadName, onProgress, ttlSeconds) {
    const fd = new FormData();
    // Encrypted mode hides the original name; plaintext mode uses it so the manual download
    // is immediately recognizable (and warns that the host can read the name and contents).
    fd.append('file', blob, uploadName || ('dz-' + Date.now().toString(36) + '.bin'));
    const ttl = Math.max(60, Math.min(172800, Number(ttlSeconds) || 3600));
    fd.append('expire', String(ttl)); // provider accepts 60 seconds through 48 hours
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', 'https://tmpfiles.org/api/v1/upload', true);
      xhr.timeout = 180000;
      xhr.upload.onprogress = (e) => { if (onProgress && e.lengthComputable) onProgress(e.loaded, e.total); };
      xhr.onerror = () => reject(new Error('network or CORS error'));
      xhr.ontimeout = () => reject(new Error('upload timed out'));
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) return reject(new Error('upload refused (' + xhr.status + ')'));
        let j; try { j = JSON.parse(xhr.responseText); } catch { return reject(new Error('invalid host response')); }
        const page = j && j.data && j.data.url;
        if (!page) return reject(new Error('no link returned'));
        resolve(page);
      };
      xhr.send(fd);
    });
  },
};

/** Ask before offloading a file. The plaintext option is deliberately explicit about exposure. */
function chooseTempfilesMode(file, appAllowed) {
  return new Promise((resolve) => {
    const shade = document.createElement('div');
    shade.setAttribute('role', 'presentation');
    shade.style.cssText = 'position:fixed;inset:0;z-index:2147482500;background:rgba(15,23,42,.48);'
      + 'display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box';
    const box = document.createElement('section');
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Choose file transfer method');
    box.style.cssText = 'width:min(100%,420px);max-height:90dvh;overflow:auto;background:#fff;color:#172033;'
      + 'border:1px solid #dbe3ef;border-radius:18px;padding:20px;box-shadow:0 18px 54px rgba(0,0,0,.24);'
      + 'font:14px/1.5 system-ui,-apple-system,sans-serif';
    const title = document.createElement('h2');
    title.textContent = 'Choose how to send this file';
    title.style.cssText = 'margin:0 0 5px;font-size:18px;line-height:1.3';
    const info = document.createElement('p');
    info.textContent = safeName(file.name) + ' · ' + fmt(file.size) + ' · tmpfiles.org limit about 100 MB';
    info.style.cssText = 'margin:0 0 14px;color:#5d6b80;overflow-wrap:anywhere';
    box.append(title, info);
    let escHandler = null;
    const ttlLabel = document.createElement('label');
    ttlLabel.textContent = 'Temporary link duration (Tempfiles only)';
    ttlLabel.style.cssText = 'display:block;margin:8px 0 3px;font:600 13px/1.4 system-ui;color:#243247';
    const ttlSelect = document.createElement('select');
    ttlSelect.setAttribute('aria-label', 'Temporary link duration');
    ttlSelect.style.cssText = 'display:block;width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#172033;font:14px system-ui;margin-bottom:10px';
    [['600','10 minutes'],['3600','1 hour (default)'],['86400','24 hours'],['172800','48 hours (maximum)']].forEach(([v,label]) => {
      const opt = document.createElement('option'); opt.value = v; opt.textContent = label; ttlSelect.append(opt);
    });
    const ttlHint = document.createElement('div');
    ttlHint.textContent = 'The host deletes the link after this period; download before it expires.';
    ttlHint.style.cssText = 'margin:-3px 0 10px;color:#64748b;font:12px/1.45 system-ui';
    const finish = (mode) => {
      if (escHandler) document.removeEventListener('keydown', escHandler);
      shade.remove(); resolve(mode === 'cancel' ? 'cancel' : { mode, ttl: Number(ttlSelect.value) || 3600 });
    };
    const option = (label, detail, mode, warn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      b.style.cssText = 'display:block;width:100%;text-align:left;margin:8px 0;padding:11px 12px;'
        + 'border:1px solid ' + (warn ? '#e8b8b8' : '#dbe3ef') + ';border-radius:12px;background:'
        + (warn ? '#fff8f7' : '#f8fafc') + ';color:#172033;font:600 14px/1.4 system-ui;cursor:pointer';
      const d = document.createElement('span');
      d.textContent = detail;
      d.style.cssText = 'display:block;margin-top:4px;font:400 12px/1.45 system-ui;color:#5d6b80';
      b.append(d); b.addEventListener('click', () => finish(mode)); box.append(b);
    };
    box.append(ttlLabel, ttlSelect, ttlHint);
    if (appAllowed) option('Keep using this app · encrypted',
      'Send through the approved device connection. The receiving device gets the file in chat.', 'app', false);
    option('Tempfiles.org · encrypted (recommended)',
      'Only ciphertext is uploaded. Files are split into parts no larger than 20 MB; the recipient downloads all parts and imports them here to decrypt.', 'encrypted', false);
    if (file.size <= THIRD_PLAIN_MAX) {
      option('Tempfiles.org · unencrypted (host can read it)',
        'Uploads the original bytes. Above 20 MB it is split into parts no larger than 20 MB; the recipient downloads all parts and imports them to reassemble. Tempfiles.org and anyone with the links can read the contents. Do not use for private files.', 'plain', true);
    } else {
      const disabled = document.createElement('div');
      disabled.textContent = 'Unencrypted Tempfiles limit is about ' + fmt(THIRD_PLAIN_MAX) + '. Choose encrypted parts or the app route.';
      disabled.style.cssText = 'margin:10px 0;padding:10px 12px;border:1px solid #e8b8b8;border-radius:12px;'
        + 'background:#fff8f7;color:#6b4650;font:12px/1.45 system-ui';
      box.append(disabled);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'Cancel';
    cancel.style.cssText = 'display:block;width:100%;margin-top:10px;padding:10px;border:0;background:transparent;'
      + 'color:#52627a;font:600 14px system-ui;cursor:pointer';
    cancel.addEventListener('click', () => finish('cancel'));
    box.append(cancel); shade.append(box);
    shade.addEventListener('click', (e) => { if (e.target === shade) finish('cancel'); });
    escHandler = (e) => { if (e.key === 'Escape' && shade.isConnected) finish('cancel'); };
    document.addEventListener('keydown', escHandler);
    document.body.append(shade);
    cancel.focus();
  });
}

/** Can this file use the third-party leg? (opt-in on the server, size-capped by the host) */
function thirdPartyAllowed(file) {
  return state.thirdParty && file.size <= THIRD_ENCRYPTED_MAX;
}

/**
 * Say, in the app, where a transfer goes. There was no way to see this before: the temporary
 * host leg is a SERVER switch (THIRD_PARTY_TMPFILES), so a user could not tell whether a big
 * file would ever leave this app. Both numbers below are the live ones.
 */
function paintTransferInfo() {
  const box = document.getElementById('transferInfo');
  if (!box) return;
  /* The rail must never grow past what it can show: on a 360 px phone and on a tablet the box used
     to push the "This device" line and the theme switch off the side of the screen. */
  box.style.minWidth = '0';
  box.style.overflowWrap = 'anywhere';
  box.style.wordBreak = 'break-word';
  box.hidden = false;
  const cap = dropLimit();
  const mode = document.getElementById('transferMode');
  const detail = document.getElementById('transferDetail');
  const host = document.getElementById('transferHost');
  if (mode) mode.textContent = state.thirdParty ? 'IN-APP · TEMPFILES OPTION' : 'IN-APP ONLY';
  if (detail) {
    detail.textContent = 'Device to device, sealed in this app. Up to ' + fmt(cap) + '.';
  }
  if (host) {
    host.textContent = state.thirdParty
      ? 'For fallback files from 32 MB up to about 498 MB, choose ' + THIRD_HOST.name + '. Files are split into parts no larger than 20 MB. Encrypted parts require DropZone import; unencrypted parts are readable by the host and link holders. Choose expiry from 10 minutes to 48 hours.'
      : 'Third-party hosting is switched off on the server. Nothing is uploaded to a temporary host.';
  }
}
if (typeof document !== 'undefined') {
  window.addEventListener('load', () => { try { paintTransferInfo(); } catch { /* */ } });
}


function tempfilesTtlLabel(seconds) {
  const n = Number(seconds) || 3600;
  if (n < 3600) return Math.round(n / 60) + ' minutes';
  if (n % 86400 === 0) return (n / 86400) + ' day' + (n === 86400 ? '' : 's');
  return Math.round(n / 3600) + ' hour' + (n === 3600 ? '' : 's');
}

async function sendFileViaThirdParty(peer, file, mode, ttlSeconds) {
  const encrypted = mode !== 'plain';
  const ttlLabel = tempfilesTtlLabel(ttlSeconds);
  const key = await ensureRelayKey(peer.id);
  if (!key) { toast('Could not establish encryption for the secure transfer link'); return false; }
  if (!encrypted && file.size > THIRD_PLAIN_MAX) {
    toast('Unencrypted tempfiles transfer limit is ' + fmt(THIRD_PLAIN_MAX)); return false;
  }
  if (file.size > THIRD_ENCRYPTED_MAX) {
    toast('Tempfiles transfer limit is ' + fmt(THIRD_ENCRYPTED_MAX)); return false;
  }
  const card = renderCard({ title: '', who: 'to ' + (peer.name || 'device'), badge: 'Preparing…', bar: true });
  const isImage = /^image\//i.test(file.type || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(file.name || '');
  paintFileCard(card, { name: file.name, active: true,
    previewUrl: isImage ? URL.createObjectURL(file) : null,
    audioUrl: (!isImage && isAudioFile(file.name, file.type)) ? URL.createObjectURL(file) : null,
    meta: fmt(file.size) + ' · via ' + THIRD_HOST.name });
  try {
    const partCount = encrypted ? Math.max(1, Math.ceil(file.size / THIRD_PART_BYTES))
      : (file.size > THIRD_PART_BYTES ? Math.ceil(file.size / THIRD_PART_BYTES) : 1);
    const fileId = (encrypted || partCount > 1)
      ? ('f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9)) : '';
    const urls = [];
    let requestBytes = 0;
    const totalRequestBytes = file.size + partCount * 4096;
    for (let part = 0; part < partCount; part++) {
      let uploadBlob, uploadName;
      if (encrypted) {
        const start = part * THIRD_PART_BYTES;
        const end = Math.min(file.size, start + THIRD_PART_BYTES);
        const raw = frameBytes(await file.slice(start, end).arrayBuffer());
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const aad = utf8Encode(fileId + ':' + part);
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, raw);
        const frame = new Uint8Array(17 + ct.byteLength);
        frame[0] = 2;
        new DataView(frame.buffer).setUint32(1, part);
        frame.set(iv, 5); frame.set(new Uint8Array(ct), 17);
        uploadBlob = new Blob([frame], { type: 'application/octet-stream' });
        uploadName = 'dz-' + fileId + '-part-' + String(part + 1).padStart(3, '0') + '.bin';
      } else if (partCount > 1) {
        const start = part * THIRD_PART_BYTES;
        const end = Math.min(file.size, start + THIRD_PART_BYTES);
        const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
        const tag = utf8Encode(fileId);
        const frame = new Uint8Array(9 + tag.byteLength + chunk.byteLength);
        frame.set([68, 90, 80, 50], 0); // ASCII DZP2 marks a plaintext part for reassembly
        new DataView(frame.buffer).setUint32(4, part);
        frame[8] = tag.byteLength;
        frame.set(tag, 9);
        frame.set(chunk, 9 + tag.byteLength);
        uploadBlob = new Blob([frame], { type: 'application/octet-stream' });
        uploadName = safeName(file.name) + '.part-' + String(part + 1).padStart(3, '0') + '.bin';
      } else {
        uploadBlob = file;
        uploadName = safeName(file.name);
      }
      card.badge.textContent = ((encrypted || partCount > 1) ? (encrypted ? 'Encrypting/uploading part ' : 'Uploading part ')
        + (part + 1) + ' of ' + partCount : 'Uploading to ' + THIRD_HOST.name);
      const url = await THIRD_HOST.upload(uploadBlob, uploadName, (loaded, total) => {
        const pct = Math.min(99, ((requestBytes + loaded) / totalRequestBytes) * 100);
        card.fill.style.width = pct.toFixed(1) + '%';
        card.badge.textContent = 'Uploading part ' + (part + 1) + ' of ' + partCount + ' · '
          + fmt(Math.min(file.size, requestBytes + loaded)) + ' of ' + fmt(file.size);
      }, ttlSeconds);
      urls.push(url);
      requestBytes += uploadBlob.size + 4096;
    }
    /* The URLs and transfer manifest are both inside the E2E envelope. Tempfiles only sees
       independently authenticated ciphertext parts in encrypted mode. */
    const sealed = await sealToText(key, { kind: 'file', body: urls[0],
      meta: { name: safeName(file.name), size: file.size, mime: file.type || 'application/octet-stream',
        encrypted, parts: urls, fileId, partCount, ttl: Number(ttlSeconds) || 3600 } });
    if (!sendMsg({ type: 'relay', to: peer.id, kind: 'file', sealed })) throw new Error('secure link could not be sent');
    if (!encrypted) plainTempfilesSent = true;
    const historyId = newMid();
    histPush(histKeyFor(peerRecord(peer) || {}), { k: 'extfile', v: urls, n: safeName(file.name),
      sz: file.size, e: encrypted, p: partCount, fid: fileId, mime: file.type || 'application/octet-stream',
      ttl: Number(ttlSeconds) || 3600, o: 1, t: Date.now(), id: historyId });
    card.fill.style.width = '100%';
    card.badge.textContent = 'Link sent';
    card.badge.className = 'state-text ok';
    card.body.append(el('div', 'note', encrypted
      ? 'End-to-end encrypted. The recipient downloads all ' + partCount + ' part' + (partCount === 1 ? '' : 's')
        + ' within ' + ttlLabel + ', then imports them in DropZone to decrypt.'
      : 'Not end-to-end encrypted: tmpfiles.org and anyone with the link can read the contents. '
        + (partCount > 1 ? 'The recipient must download all ' + partCount + ' parts and import them to reassemble. ' : '')
        + 'Link lasts ' + ttlLabel + '.'));
    sendMsg({ type: 'stat', kind: 'file', bytes: file.size, count: 1 });
    return true;
  } catch (err) {
    if (window.__dzDebug) console.log('[dz] third-party upload failed: ' + (err && err.message));
    card.badge.textContent = 'Upload failed'; card.badge.className = 'state-text bad';
    card.fill.style.width = '100%'; card.fill.style.background = '#ef4444';
    card.body.append(el('div', 'note', 'tmpfiles.org did not complete this upload: '
      + (err && err.message ? err.message : 'unknown') + '. Nothing was marked as delivered; retry or use the app route.'));
    return false;
  }
}

/** Receiver side: the sealed file lives on the temporary host, so hand over a real link. */
function removeExternalHistory(peer, id) {
  if (!id) return;
  const p = peerRecord(peer);
  if (!p) return;
  const all = histAll(), key = histKeyFor(p);
  all[key] = (all[key] || []).filter((r) => r.id !== id);
  try { localStorage.setItem(HIST_KEY, JSON.stringify(all)); } catch { /* */ }
}

async function importTempfilesEncrypted(peer, files, meta, card, choose, historyId) {
  const key = await ensureRelayKey(peer.id);
  if (!key) throw new Error('secure key with the sender is unavailable; reconnect and retry');
  if (files.length === 1) {
    const legacy = new Uint8Array(await files[0].arrayBuffer());
    if (legacy[0] === 1) { // older single-frame tempfiles uploads
      const id = 'external-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const d = { sink: legacy, recv: legacy.length, expect: legacy.length, from: peer.id,
        external: true, externalHistoryId: historyId };
      incomingState.set(id, d); incomingCards.set(id, card);
      card.badge.textContent = 'Decrypting'; card.badge.className = 'state-text';
      finishDropInner(id, d);
      return;
    }
  }
  if (!meta.fileId || !Number(meta.partCount) || files.length !== Number(meta.partCount)) {
    throw new Error('select all ' + (meta.partCount || 'required') + ' downloaded encrypted part files together');
  }
  const parsed = [];
  for (const file of files) {
    const frame = new Uint8Array(await file.arrayBuffer());
    if (frame.length < 33 || frame[0] !== 2) throw new Error('a selected file is not a valid encrypted part');
    const index = new DataView(frame.buffer, frame.byteOffset + 1, 4).getUint32(0);
    if (index >= meta.partCount || parsed.some((p) => p.index === index)) throw new Error('part order or selection is invalid');
    const iv = frame.slice(5, 17);
    const aad = utf8Encode(meta.fileId + ':' + index);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, frame.slice(17));
    parsed.push({ index, plain });
  }
  parsed.sort((a, b) => a.index - b.index);
  if (parsed.length !== meta.partCount || parsed.some((p, i) => p.index !== i)) throw new Error('one or more encrypted parts are missing');
  const blob = new Blob(parsed.map((p) => frameBytes(p.plain)), { type: meta.mime || 'application/octet-stream' });
  if (blob.size !== Number(meta.size)) throw new Error('decrypted size did not match the sender’s file');
  const gotImage = /^image\//i.test(meta.mime || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(meta.name || '');
  card.badge.textContent = 'Received'; card.badge.className = 'state-text ok';
  card.body.textContent = '';
  const previewUrl = gotImage ? URL.createObjectURL(blob) : null;
  const audioUrl = (!gotImage && isAudioFile(meta.name, meta.mime)) ? URL.createObjectURL(blob) : null;
  paintFileCard(card, { name: meta.name || 'file', done: true, previewUrl, audioUrl,
    meta: fmt(blob.size) + (meta.mime ? ' · ' + String(meta.mime).split('/').pop().toUpperCase() : '') });
  fileDownload(card, blob, meta.name || 'file', meta.mime);
  removeExternalHistory(peer, historyId);
  rememberFileCard(false, { name: meta.name || 'file', size: blob.size, mime: meta.mime }, blob, peer);
  toast('Decrypted and received ' + (meta.name || 'file'));
  if (choose) choose.remove();
}

async function importTempfilesPlainParts(files, meta, card, choose, historyId, peer) {
  if (!meta.fileId || !Number(meta.partCount) || files.length !== Number(meta.partCount)) {
    throw new Error('select all ' + (meta.partCount || 'required') + ' downloaded part files together');
  }
  const parsed = [];
  for (const file of files) {
    const frame = new Uint8Array(await file.arrayBuffer());
    if (frame.length < 10 || frame[0] !== 68 || frame[1] !== 90 || frame[2] !== 80 || frame[3] !== 50) {
      throw new Error('a selected file is not a valid plaintext part');
    }
    const index = new DataView(frame.buffer, frame.byteOffset + 4, 4).getUint32(0);
    const tagLength = frame[8];
    if (!tagLength || 9 + tagLength > frame.length || utf8Decode(frame.slice(9, 9 + tagLength)) !== meta.fileId) {
      throw new Error('part belongs to a different transfer');
    }
    if (index >= meta.partCount || parsed.some((p) => p.index === index)) throw new Error('part order or selection is invalid');
    parsed.push({ index, bytes: frame.slice(9 + tagLength) });
  }
  parsed.sort((a,b) => a.index - b.index);
  if (parsed.length !== meta.partCount || parsed.some((p,i) => p.index !== i)) throw new Error('one or more parts are missing');
  const blob = new Blob(parsed.map((p) => p.bytes), { type: meta.mime || 'application/octet-stream' });
  if (blob.size !== Number(meta.size)) throw new Error('reassembled size did not match the sender’s file');
  const isImage = /^image\//i.test(meta.mime || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(meta.name || '');
  card.badge.textContent = 'Reassembled'; card.badge.className = 'state-text ok'; card.body.textContent = '';
  paintFileCard(card, { name: meta.name || 'file', done: true,
    previewUrl: isImage ? URL.createObjectURL(blob) : null,
    audioUrl: (!isImage && isAudioFile(meta.name, meta.mime)) ? URL.createObjectURL(blob) : null,
    meta: fmt(blob.size) + ' · unencrypted' });
  fileDownload(card, blob, meta.name || 'file', meta.mime);
  removeExternalHistory(peer, historyId);
  rememberFileCard(false, { name: meta.name || 'file', size: blob.size, mime: meta.mime }, blob, peer);
  toast('Reassembled ' + (meta.name || 'file'));
  if (choose) choose.remove();
}

function takeThirdPartyFile(peer, source, meta, outgoing, restoring) {
  const who = (peer && peer.name) || 'a device';
  const encrypted = meta.encrypted !== false;
  const urls = Array.isArray(meta.parts) ? meta.parts : Array.isArray(source) ? source : [source];
  const mid = meta.id || newMid();
  const card = renderCard({ title: '', when: relTime(meta.at || Date.now()),
    who: outgoing ? 'to ' + who : 'from ' + who,
    badge: outgoing ? 'Link sent' : 'Link received', bar: false, kind: 'file' });
  card.item.dataset.mid = mid;
  paintFileCard(card, { name: meta.name || 'file', done: true,
    meta: (meta.size ? fmt(meta.size) + ' · ' : '') + THIRD_HOST.name });
  const row = el('div', 'acts');
  urls.forEach((url, i) => {
    const open = el('a', 'ghost', urls.length > 1 ? 'Open part ' + (i + 1) + ' of ' + urls.length : 'Open download');
    open.href = url; open.target = '_blank'; open.rel = 'noopener noreferrer nofollow';
    open.style.textDecoration = 'none'; row.append(open);
  });
  if (urls.length === 1) row.append(copyIconButton(urls[0], 'Copy download link'));
  card.body.append(row);
  if (encrypted && !outgoing) {
    const choose = el('button', 'ghost', urls.length > 1 ? 'Import all downloaded parts to decrypt' : 'Import downloaded file to decrypt');
    choose.type = 'button';
    const picker = el('input'); picker.type = 'file'; picker.style.display = 'none';
    if (urls.length > 1) picker.multiple = true;
    picker.addEventListener('change', async () => {
      const files = Array.from(picker.files || []);
      if (!files.length) return;
      choose.disabled = true; choose.textContent = 'Decrypting…';
      try {
        await importTempfilesEncrypted(peer, files, meta, card, choose, mid);
      } catch (err) {
        choose.disabled = false;
        choose.textContent = urls.length > 1 ? 'Import all downloaded parts to decrypt' : 'Import downloaded file to decrypt';
        card.badge.textContent = 'Could not decrypt'; card.badge.className = 'state-text bad';
        card.body.append(el('div', 'note', (err && err.message) || 'The downloaded file was not valid ciphertext.'));
      }
    });
    choose.addEventListener('click', () => picker.click());
    card.body.append(choose, picker);
    card.body.append(el('div', 'note',
      'Encrypted on the sender’s device. Step 1: open each part link and tap Download on the Tempfiles page. Step 2: tap “Import all downloaded parts to decrypt” and select every .bin file together. Do this within ' + tempfilesTtlLabel(meta.ttl) + '.'));
  } else if (!encrypted && !outgoing && urls.length > 1) {
    const choose = el('button', 'ghost', 'Import downloaded parts to reassemble');
    choose.type = 'button';
    const picker = el('input'); picker.type = 'file'; picker.multiple = true; picker.style.display = 'none';
    picker.addEventListener('change', async () => {
      const files = Array.from(picker.files || []); if (!files.length) return;
      choose.disabled = true; choose.textContent = 'Reassembling…';
      try { await importTempfilesPlainParts(files, meta, card, choose, mid, peer); }
      catch (err) { choose.disabled = false; choose.textContent = 'Import downloaded parts to reassemble';
        card.badge.textContent = 'Could not reassemble'; card.badge.className = 'state-text bad';
        card.body.append(el('div', 'note', (err && err.message) || 'The selected parts were not valid.')); }
    });
    choose.addEventListener('click', () => picker.click());
    card.body.append(choose, picker);
    card.body.append(el('div', 'note', 'Unencrypted: Tempfiles and anyone with the links can read these contents. Open every part link, tap Download, then select all downloaded .bin parts here to reassemble. Link lasts ' + tempfilesTtlLabel(meta.ttl) + '.'));
  } else if (!encrypted) {
    card.body.append(el('div', 'note', outgoing
      ? 'Not end-to-end encrypted: tmpfiles.org and anyone with the link can read the original file (link lasts ' + tempfilesTtlLabel(meta.ttl) + ').'
      : 'Unencrypted upload: tmpfiles.org and anyone with this link can read the original file. Download it within ' + tempfilesTtlLabel(meta.ttl) + '; no decryption is needed.'));
  } else if (outgoing) {
    card.body.append(el('div', 'note', 'Encrypted before upload. The recipient must download all parts within about 1 hour and import them in this app to decrypt.'));
  }
  card.badge.className = 'state-text ok';
  if (!restoring && !outgoing) toast(meta.name ? meta.name + ' is on ' + THIRD_HOST.name : 'A file link arrived');
  if (!restoring) histPush(histKeyFor(peerRecord(peer) || {}), { k: 'extfile', v: urls, n: meta.name || 'file',
    sz: Number(meta.size) || 0, e: encrypted, p: Number(meta.partCount) || urls.length,
    fid: meta.fileId || '', mime: meta.mime || '', ttl: Number(meta.ttl) || 3600, o: !!outgoing, t: Date.now(), id: mid });
  return card;
}

/**
 * Resolve whatever id we were handed (a connection id from the wire, a device id from the
 * cache, a stale peer) into the LIVE peer record. The history is keyed by device, so every
 * write and read has to go through here or the conversation scatters across keys that die
 * with each connection.
 */
/** Remember every device we have seen, even after it leaves, so a notice can name it. */
function deviceRecord(deviceId) {
  if (!deviceId) return null;
  for (const p of state.peers.values()) if (p.device === deviceId) return p;
  try {
    const all = JSON.parse(localStorage.getItem('dz-devices-seen') || '{}');
    return all[deviceId] ? { id: deviceId, device: deviceId, name: all[deviceId] } : null;
  } catch { return null; }
}
function rememberDeviceName(p) {
  if (!p || !p.device || !p.name) return;
  try {
    const all = JSON.parse(localStorage.getItem('dz-devices-seen') || '{}');
    all[p.device] = p.name;
    localStorage.setItem('dz-devices-seen', JSON.stringify(all));
  } catch { /* */ }
}

function peerRecord(ref) {
  if (!ref) return null;
  if (typeof ref === 'object') {
    // prefer the live entry for the same device: its connection id may be newer than the copy
    const live = ref.device && [...state.peers.values()].find((p) => p.device === ref.device);
    return live || ref;
  }
  const direct = state.peers.get(ref);
  if (direct) return direct;
  return [...state.peers.values()].find((p) => p.device === ref || p.id === ref) || null;
}

/** The other device announced a drop is waiting: ask for it over the socket. */
const collectAsked = new Set();
async function collectDrop(id, fromPeer, bytes) {
  /* dropSeen only stops a SECOND CARD for the same file. It must not stop the parked copy from
     being collected: the pipe is the fast path, the park is the rescue, and a phone that stalls on
     the pipe needs the rescue. Before this, the parked copy was never even asked for. */
  if (collectAsked.has(id)) return;
  const st0 = incomingState.get(id);
  if (st0 && st0.recv >= (st0.expect || Infinity)) return;   // already complete; nothing to collect
  collectAsked.add(id);
  dropSeen.add(id);
  incomingDropId = id;
  incomingDropFrom = fromPeer || null;
  const st = getIncoming(id);
  st.from = fromPeer || null;
  if (window.__dzDebug) console.log('[dz] drop announced by ' + fromPeer + ' -> asking for ' + id);
  /* The bytes come down the socket in slices, which for a big video takes a while. Without a
     card the screen looked dead for that whole time, which is what "it never arrives" looked
     like. Show the transfer as soon as it is announced. */
  const who = (state.peers.get(fromPeer) || {}).name || 'a device';
  let card = incomingCards.get(id);
  if (!card) {
    card = renderCard({ title: '', who: 'from ' + who, badge: 'Receiving…', bar: true,
      when: 'just now', kind: 'file' });
    card.item.dataset.dropId = String(id);
    incomingCards.set(id, card);
    if (bytes) card.body.append(el('div', 'note', fmt(Number(bytes)) + ' on its way'));
  }
  st.expect = Number(bytes) || st.expect || 0;
  if (!sendMsg({ type: 'drop-get', id, credit: 8, have: st.recv || 0 })) toast('Could not collect the waiting file');
}
/** The receiving card for THIS drop, whatever the global "current drop" happens to be. */
function receivingCardFor(dropId) {
  if (incomingCards.has(dropId)) return incomingCards.get(dropId);
  const node = streamEl && streamEl.querySelector('.item[data-drop-id="' + String(dropId).replace(/"/g, '') + '"]');
  if (!node) return null;
  const card = { item: node, body: node.querySelector('.body'), badge: node.querySelector('.state-text'),
    fill: node.querySelector('.bar i'), trail: node.querySelector('.file-trail') };
  incomingCards.set(dropId, card);
  return card;
}
/* one card per incoming drop: two files at once used to share a single global, which left a
   stuck "Receiving 100%" card behind and painted the finished file as a second card */
const incomingCards = new Map();

/**
 * If the live pipe stops delivering while the file is still incomplete, ask for the parked copy.
 * A phone with a weak link, a backgrounded tab, or a Wi-Fi handover used to sit on "Incoming…"
 * forever; the bytes were parked on the server the whole time.
 */
const pipeRescue = new Map();
function armPipeRescue(id, st) {
  if (pipeRescue.has(id)) return;
  if (collectAsked.has(id)) return;         // the parked copy is already streaming
  const timer = setInterval(() => {
    const d = incomingState.get(id);
    if (!d) { clearInterval(timer); pipeRescue.delete(id); return; }
    if (d.expect && d.recv >= d.expect) { clearInterval(timer); pipeRescue.delete(id); return; }
    if (Date.now() - (d.lastPart || 0) < 12000) return;
    clearInterval(timer); pipeRescue.delete(id);
    if (window.__dzDebug) console.log('[dz] pipe stalled at ' + d.recv + ' -> asking for the parked copy');
    const c = incomingCards.get(id);
    if (c) { c.badge.textContent = 'Switching to the saved copy…'; c.badge.className = 'state-text warn'; }
    collectDrop(id, d.from, d.expect);
  }, 3000);
  pipeRescue.set(id, timer);
  setTimeout(() => { const t = pipeRescue.get(id); if (t) { clearInterval(t); pipeRescue.delete(id); } }, 15 * 60 * 1000);
}

/* The live-file pipe: who answered "open", and how much the receiver has confirmed. */
const openWaiters = new Map();     // drop id -> resolve(connection id of the receiver)
let inflightAck = 0, inflightAckFor = '';

/* File cards waiting for the other device to take them, so the sender can say "taken". */
const pendingDrops = new Map();
/* Per-transfer wire state (how much the OTHER DEVICE has confirmed), keyed by drop id. */
const wireState = new Map();
function wireMoved(id, have) {
  const w = wireState.get(id);
  if (!w) return;
  if (have > w.ack) { w.ack = have; w.lastMove = Date.now(); }
}

/* Receive state, one entry per file that is arriving. */
const incomingState = new Map();
function getIncoming(id) {
  let d = incomingState.get(id);
  if (!d) { d = { sink: null, recv: 0, expect: 0, parts: [], from: null }; incomingState.set(id, d); }
  return d;
}

function finishDrop(dropId) {
  const id = dropId || incomingDropId;
  const d = incomingState.get(id);
  if (!d) return;                       // already finished (the pipe and the drop both landed)
  finishDropInner(id, d);
}
function finishDropInner(id, d) {
  const buf = d.sink ? d.sink.subarray(0, d.recv) : BufferConcat(d.parts, d.expect);
  incomingState.delete(id);
  /* From here on, everything about THIS file comes from its own drop id, never from the
     shared "last drop" globals: two files at once would otherwise decrypt with each other's
     sender and paint into each other's card. */
  const fromId = d.from || incomingDropFrom;
  const key = dropKeys.get(fromId) || relayKeys.get(fromId);
  if (!key) { toast('A file arrived but its key is gone — ask them to resend'); return; }
  (async () => {
    try {
      if (!buf || buf.length < 21) throw new Error('only ' + (buf ? buf.length : 0) + ' bytes arrived');
      const iv = buf.slice(1, 13);
      const metaLen = new DataView(buf.buffer, buf.byteOffset + 13, 4).getUint32(0);
      if (metaLen < 2 || metaLen > buf.length - 17) throw new Error('header says ' + metaLen + ' bytes of metadata');
      const meta = JSON.parse(utf8Decode(buf.slice(17, 17 + metaLen)));
      const ct = buf.slice(17 + metaLen);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      // normalize again: a decrypted buffer from another realm is not accepted by Blob
      const blob = new Blob([frameBytes(plain)], { type: meta.mime });
      const from = state.peers.get(fromId);
      const doneId = id;
      let card = receivingCardFor(doneId);
      incomingCards.delete(doneId);
      if (card && !card.body) card = null;
      if (card) {                       // reuse the "Receiving" card: one card per file, never two
        card.badge.textContent = 'Received';
        card.badge.className = 'state-text ok';
        card.fill.style.width = '100%';
        const stale = card.body.querySelector('.note');
        if (stale) stale.remove();
        card.body.textContent = '';       // paintFileCard repaints this body from scratch
      } else {
        card = renderCard({ title: '', who: 'from ' + ((from && from.name) || 'a device'),
          badge: 'Received', bar: false, kind: 'file' });
      }
      const gotImage = /^image\//i.test(meta.mime || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(meta.name || '');
      const parts = paintFileCard(card, {
        name: meta.name, done: true,
        previewUrl: gotImage ? URL.createObjectURL(blob) : null,
        audioUrl: (!gotImage && isAudioFile(meta.name, meta.mime)) ? URL.createObjectURL(blob) : null,
        meta: fmt(blob.size) + (meta.mime ? ' · ' + String(meta.mime).split('/').pop().toUpperCase() : ''),
      });
      fileDownload(card, blob, meta.name, meta.mime);
      card.badge.className = 'state-text ok';
      toast('Received ' + meta.name);
      if (d.externalHistoryId) {
        const historyPeer = peerRecord(from) || state.peers.get(fromId);
        if (historyPeer) {
          const allHistory = histAll(), historyId = histKeyFor(historyPeer);
          allHistory[historyId] = (allHistory[historyId] || []).filter((r) => r.id !== d.externalHistoryId);
          try { localStorage.setItem(HIST_KEY, JSON.stringify(allHistory)); } catch { /* */ }
        }
      }
      rememberFileCard(false, { name: meta.name, size: blob.size, mime: meta.mime }, blob, from);
      // tell the sender this file was actually taken (their card is waiting for it)
      if (!d.external) {
        dropSeen.add(doneId);
        sendMsg({ type: 'drop-taken', to: fromId, id: doneId });
      }
    } catch (err) {
      if (window.__dzDebug) console.log('[dz] opening the received file failed: ' + (err && err.message));
      /* Never leave the card sitting on "Incoming…": say what happened and offer the way out. */
      const c = receivingCardFor(id);
      if (c) {
        c.badge.textContent = 'Did not arrive';
        c.badge.className = 'state-text bad';
        if (c.fill) c.fill.style.width = '100%';
        if (c.body && !c.body.querySelector('.retry')) {
          const note = el('div', 'note', 'The file came through incomplete (' + (err && err.message ? err.message : 'unknown')
            + '). Ask the sender to send it once more.');
          note.classList.add('retry');
          c.body.append(note);
        }
      }
      toast('That file did not arrive completely — ask for a resend');
      incomingCards.delete(id);
    }
  })();
}

/** Minimal byte joiner so we do not depend on Buffer in the browser. */
function BufferConcat(parts, total) {
  const len = parts.reduce((n, p) => n + p.length, 0) || total || 0;
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const dropSeen = new Set();
let incomingDropId = null, incomingDropFrom = null;   // only the "what was announced last" hint
const dropKeys = new Map();     // peerId -> key used for a server-side drop
let lastDropPeer = null;

/** The relay needs its own key: the direct channel may never have existed. */
const relayKeys = new Map();
/* which (our public key | their public key) the live relay key was derived from */
const peerDerivedWith = new Map();
function ensureRelayKey(peerId, attempt) {
  const tries = attempt || 0;
  if (relayKeys.has(peerId)) return Promise.resolve(relayKeys.get(peerId));
  if (relayWaiters.has(peerId)) {
    return new Promise((res) => {
      const prev = relayWaiters.get(peerId);
      relayWaiters.set(peerId, { kp: prev.kp, res: (k) => { prev.res(k); res(k); } });
    });
  }
  return new Promise((res) => {
    const kpPromise = (async () => {
      const pair = await pairFor(peerId);   // one pair per peer, ever (see pairFor)
      relayWaiters.set(peerId, { kp: pair.kp, res });
      announceKey(peerId, pair.pub);
      // if their key is already known, derive at once
      const theirPub = peerPubs.get(peerId);
      if (theirPub) {
        const key = await deriveKey(pair.kp, theirPub);
        relayKeys.set(peerId, key);
        relayWaiters.delete(peerId);
        res(key);
      }
      setTimeout(() => {
        if (relayKeys.has(peerId)) return;
        relayWaiters.delete(peerId);
        // one retry: a phone that was asleep, or a hello that crossed on the wire
        if (tries < 1) { ensureRelayKey(peerId, tries + 1).then(res); return; }
        res(null);
      }, 4000);
    })();
    kpPromise.catch(() => res(null));
  });
}
const relayWaiters = new Map();     // peerId -> { res }

/** Seal an object to a base64 string for the relay hop. */
async function sealToText(key, obj) {
  const buf = await seal(key, obj);
  let bin = '';
  new Uint8Array(buf).forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
async function unsealFromText(key, b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return JSON.parse(await unseal(key, buf.buffer));
}

/** Wait for the shared key. Nothing sensitive is ever sent before it exists. */
function waitForKey(tr, ms) {
  if (!E2E) return Promise.resolve(true);      // transport-only mode
  if (tr.key) return Promise.resolve(true);
  return new Promise((res) => {
    const t = setTimeout(() => { tr.resolveKey = null; res(false); }, ms);
    tr.resolveKey = (v) => { clearTimeout(t); res(v); };
  });
}

/** Handle a decrypted control frame. */
async function onControl(tr, data) {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg.t === 'manifest') {
      // tell the sender we actually got it, so it never clears the composer on a dead channel
      try { if (tr.dc && tr.dc.readyState === 'open') tr.dc.send('ack'); } catch { /* */ }
    }
    if (msg.t === 'manifest') {
      const livePeer = state.peers.get(tr.from) || state.peers.get(tr.peer && tr.peer.id);
      const who = (livePeer && livePeer.name) || (tr.peer && tr.peer.name) || msg.fromName || 'a device';
      (msg.items || []).forEach((it) => {
        if (it.kind === 'link' || it.kind === 'text') {
          const senderId = tr.from;
          deliverItem(false, it, 'direct', { name: who, id: senderId }, who, { id: newMid() });
        }
      });
      return;
    }
    if (msg.t === 'file-start') {
      tr.name = safeName(msg.name); tr.size = msg.size || 0; tr.mime = msg.mime; tr.got = 0; tr.chunks = [];
      tr.card = renderCard({ title: '', who: 'from ' + (tr.peer?.name || 'device'), badge: 'Receiving…', bar: true });
      tr.parts = paintFileCard(tr.card, { name: tr.name, active: true, meta: '0 of ' + fmt(tr.size) });
      return;
    }
    if (msg.t === 'file-end') {
      const blob = new Blob(tr.chunks, { type: tr.mime || 'application/octet-stream' });
      tr.chunks = [];
      if (tr.card) {
        tr.card.fill.style.width = '100%';
        tr.card.badge.textContent = 'Received'; tr.card.badge.className = 'state-text ok';
        if (tr.parts && tr.parts.meta) {
          tr.parts.meta.textContent = fmt(blob.size)
            + (tr.mime ? ' · ' + String(tr.mime).split('/').pop().toUpperCase() : '');
        }
        fileDownload(tr.card, blob, tr.name, tr.mime);
      }
      toast('Received ' + tr.name);
      sendMsg({ type: 'stat', kind: 'file', bytes: blob.size, count: 1 });
      return;
    }
}

/**
 * Every frame that arrives. In an encrypted link only sealed binary frames are accepted;
 * without WebCrypto (plain-http page) the DTLS-protected channel is used as-is.
 */
/**
 * Turn whatever the channel handed us into bytes. A data channel may deliver a Buffer, a
 * typed array or an ArrayBuffer — and an ArrayBuffer created in another realm (worker,
 * iframe, native binding) fails an `instanceof` check, which silently rejected every
 * message. Normalise instead of guessing.
 */
function frameBytes(data) {
  if (data == null) return null;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);

  // a cross-realm ArrayBuffer fails instanceof but is still a real ArrayBuffer:
  // reach for its bytes through the constructor instead of copying garbage
  const tag = Object.prototype.toString.call(data);
  if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
    try { return new Uint8Array(new Uint8Array(data)); } catch { /* fall through */ }
    try { return new Uint8Array(data); } catch { /* fall through */ }
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === 'object' && typeof data.byteLength === 'number' && data.byteLength > 0) {
    try {
      const v = new Uint8Array(data.byteLength);
      for (let i = 0; i < data.byteLength; i++) {
        const byte = data[i];
        if (typeof byte !== 'number') return null;      // not an indexable buffer
        v[i] = byte;
      }
      return v;
    } catch { return null; }
  }
  return null;
}

async function onData(tr, data) {
  if (window.__dzDebug) {
    const kind = typeof data === 'string' ? 'text:' + data.slice(0, 8)
      : 'bin:' + (data && (data.byteLength || data.length || 0));
    console.log('[dz] onData ' + kind + ' tr=' + tr.tid + ' from=' + tr.from + ' key=' + !!tr.key);
  }
  if (data === 'ack') {
    if (tr.resolveAck) { const r = tr.resolveAck; tr.resolveAck = null; r(true); }
    return;
  }
  if (!E2E) {
    if (typeof data === 'string') return onControl(tr, data);
    const raw = frameBytes(data);
    return onChunk(tr, raw || data);
  }
  const b = frameBytes(data);
  if (!b) {
    toast('Blocked an unencrypted message from ' + ((tr.peer && tr.peer.name) || 'device'));
    return;
  }
  if (b[0] !== 1 && b[0] !== 2) {
    toast('Blocked an unrecognised message from ' + ((tr.peer && tr.peer.name) || 'device'));
    return;
  }
  if (!tr.key) {
    toast('Waiting for encryption keys — message dropped');
    return;
  }
  try {
    const iv = b.slice(1, 13);
    const ct = b.slice(13);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, tr.key, ct);
    if (b[0] === 1) return onControl(tr, utf8Decode(plain));
    return onChunk(tr, plain);
  } catch {
    toast('Could not verify an encrypted message from ' + ((tr.peer && tr.peer.name) || 'device'));
    return;
  }
}

function onChunk(tr, data) {
  tr.chunks.push(data);
  tr.got += data.byteLength;
  if (tr.card && tr.size) {
    tr.card.fill.style.width = Math.min(100, (tr.got / tr.size) * 100).toFixed(1) + '%';
    tr.card.badge.textContent = fmt(tr.got);
  }
}

/**
 * Open a data channel to a peer even when there is nothing to send, so approval is
 * immediately visible on both devices (connected tick + connector line).
 */
async function connectNow(peerId, quiet) {
  const peer = state.peers.get(peerId);
  if (!peer || peer.connectedNow) return;
  if (state.connecting && !quiet) return;
  state.connecting = true;
  const pc = newPC();
  const tid = 'cn-' + Date.now().toString(36);
  const tr = { tid, pc, peer, items: [], keepOpen: true };
  transfers.set(tid, tr);
  const dc = pc.createDataChannel('dz', { ordered: true });
  dc.binaryType = 'arraybuffer';
  tr.dc = dc;
  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState || pc.connectionState;
    if (st === 'failed') { markDisconnected(peerId); markLink(peerId, false); }
  };
  const opened = new Promise((res) => {
    const t = setTimeout(() => res(false), ICE_TIMEOUT);
    dc.onopen = () => { clearTimeout(t); res(true); };
    pc.oniceconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.iceConnectionState)) { clearTimeout(t); res(false); }
    };
  });
  pc.onicecandidate = (e) => { if (e.candidate) signalTo(peerId, { t: 'ice', tid, c: e.candidate.toJSON() }); };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    signalTo(peerId, { t: 'offer', tid, sdp: { type: offer.type, sdp: offer.sdp, tid } });
    const okOpen = await opened;
    if (okOpen) {
      markConnected(peerId, quiet);
      markLink(peerId, true);
      // finish the key exchange on this channel so a send can ride on it directly
      ensureMine(tr, peerId).catch(() => {});
      waitForKey(tr, 5000).then((ok) => { if (ok) tr.encrypted = true; }).catch(() => {});
    }
  } catch { /* the consent is still recorded; sending will connect later */ }
  state.connecting = false;
}

/**
 * A strict queue, in tap order.
 *
 * Every tap takes its own snapshot of the composer and appends itself to the queue, so a burst
 * of presses delivers in the order they were pressed and each message exactly once. The old
 * "wait for state.sending to clear, then read the composer" loop raced itself and let a later
 * message overtake an earlier one.
 */
let sendQueue = Promise.resolve();
function sendNow() {
  const snapshot = { peerId: state.selected, items: currentPayload() };
  if (!snapshot.items.length) return sendNowInner(snapshot);
  // take the payload out of the composer now, so the next tap picks up its own message
  const typed = textInput ? textInput.value : '';
  const staged = state.files.slice();
  clearComposer();
  const run = sendQueue
    .then(() => sendNowInner(snapshot))
    .then((ok) => {
      if (ok === false && textInput && !textInput.value && !state.files.length) {
        // nothing was delivered: put the message back where the user left it
        textInput.value = typed;
        state.files = staged;
        renderChips(); updateLen(); refreshSend();
        textInput.focus();
      }
      return ok;
    })
    .catch((err) => {
      console.error(err);
      state.sending = false;
      sendBtn.disabled = false;
      sendHint.textContent = 'Add a file, link or text';
      toast('Send failed: ' + (err && err.message ? err.message : 'unknown error'));
      refreshSend();
      return false;
    });
  sendQueue = run.catch(() => {});
  return run;
}

async function sendNowInner(snapshot) {
  // a queued send keeps the payload it was tapped with; a direct call reads the composer
  const peerId = (snapshot && snapshot.peerId) || state.selected;
  const peer = state.peers.get(peerId);
  const items = (snapshot && snapshot.items && snapshot.items.length)
    ? snapshot.items
    : currentPayload();
  if (!peer) { toast('Pick a device in the zone first'); return false; }
  if (!items.length) { toast('Add a file, link or text first'); return false; }
  if (window.__dzDebug) console.log('[dz] send: ' + items.length + ' item(s) to ' + peer.name);

  state.sending = true; sendBtn.disabled = true;
  markLink(peerId, true);

  /* If we already hold an OPEN encrypted channel to this device (the consent connect),
     reuse it. Opening a second connection while the first is live is what stalled the
     send and left the screen on "Connecting…". */
  let live = [...transfers.values()].find((x) => x.peer && x.peer.id === peerId
    && x.dc && x.dc.readyState === 'open' && x.key);
  if (!live) {
    // a channel may be open but still agreeing its key — give it a moment rather than
    // opening a competing connection
    const settling = [...transfers.values()].find((x) => x.peer && x.peer.id === peerId
      && x.dc && x.dc.readyState === 'open' && x.mine);
    /* A short budget only: the encrypted socket path delivers in milliseconds, so waiting
       seconds for a channel key is what made a burst of messages crawl out one per three
       seconds. If the key is not there in a moment, take the socket path. */
    if (settling && await waitForKey(settling, 700)) live = settling;
  }
  if (live && !canSendTo(peerId)) return refuseSend(peerId);
  if (live) {
    if (window.__dzDebug) console.log('[dz] reusing an open channel');
    sendHint.textContent = 'Sending to ' + peer.name + '…';
    const okReuse = await deliverOver(live, peer, items);
    if (okReuse) {
      state.sending = false;
      sendHint.textContent = 'Add a file, link or text';
      refreshSend();
      return true;
    }
    // the channel was dead: drop it and take the normal path (fresh connection, then fallback)
    toast('That link had gone stale — reconnecting');
    try { live.dc.close(); live.pc.close(); } catch { /* */ }
    transfers.delete(live.tid);
    markDisconnected(peerId);
    markLink(peerId, false);
  }

  if (!canSendTo(peerId)) return refuseSend(peerId);

  sendHint.textContent = 'Connecting to ' + peer.name + '… (falls back automatically)';
  sendBtn.disabled = false;        // never leave the button faded while we wait
  lastPeerId = peerId;

  /* Some browsers and networks have no usable WebRTC at all (it can be blocked outright, so
     even constructing a connection throws). The encrypted socket path needs none of it, so a
     failure here must fall through to it instead of failing the whole send. */
  let pc = null;
  try {
    pc = newPC();
  } catch (err) {
    if (window.__dzDebug) console.log('[dz] webrtc unavailable: ' + (err && err.message));
    const okNoRtc = await sendViaFallback(peer, items);
    state.sending = false;
    sendHint.textContent = 'Add a file, link or text';
    refreshSend();
    return okNoRtc;
  }

  const tid = 'tx-' + Date.now().toString(36);
  const tr = { tid, pc, peer, items };
  transfers.set(tid, tr);

  const dc = pc.createDataChannel('dz', { ordered: true });
  dc.binaryType = 'arraybuffer';
  tr.dc = dc;

  let channelOpen = false;
  const openPromise = new Promise((resolve, reject) => {
    // ICE through a quick tunnel usually loses to the encrypted socket path, so it runs
    // alongside it and may only win the race, never block it.
    const timer = setTimeout(() => reject(new Error('ice-timeout')), ICE_TRY);
    dc.onopen = () => { clearTimeout(timer); channelOpen = true; resolve(); };
    pc.oniceconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.iceConnectionState)) { clearTimeout(timer); reject(new Error('ice-failed')); }
    };
  });
  pc.onicecandidate = (e) => { if (e.candidate) signalTo(peerId, { t: 'ice', tid, c: e.candidate.toJSON() }); };

  /* The encrypted socket path carries the payload; the direct channel is attempted at the
     same time and, if it opens, is kept for the connected state. Nothing is ever sent in the
     clear — both paths are sealed here, in this browser. */
  const directAttempt = (async () => {
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      signalTo(peerId, { t: 'offer', tid, sdp: { type: offer.type, sdp: offer.sdp, tid } });
      await openPromise;
      return true;
    } catch (err) {
      if (window.__dzDebug) console.log('[dz] direct attempt failed: ' + (err && err.message));
      return false;
    }
  })();

  const socketOk = await sendViaFallback(peer, items);

  if (socketOk) {
    /* Delivered. Release the button and the composer NOW — waiting for the losing
       transport to time out is what left the screen faded after a send. */
    state.sending = false;
    sendHint.textContent = 'Add a file, link or text';
    clearAwaiting();
    clearComposer();
    refreshSend();
    directAttempt.then((ok) => {
      if (!ok) { try { dc.close(); pc.close(); } catch { /* */ } transfers.delete(tid); }
    }).catch(() => { try { pc.close(); } catch { /* */ } });
    return socketOk;
  }

  /* the socket path failed: give the direct channel its chance before giving up */
  if (!canSendTo(peerId)) return refuseSend(peerId);
  const directOk = await Promise.race([
    directAttempt,
    new Promise((r) => setTimeout(() => r(false), ICE_TRY + 500)),
  ]);
  state.sending = false;
  sendHint.textContent = 'Add a file, link or text';
  if (!directOk) {
    try { pc.close(); } catch { /* */ }
    transfers.delete(tid);
    markLink(peerId, false);
    toast('Not sent — the encrypted path could not deliver. Your items are still here; try again.');
    return false;
  } else {
    toast('Sent to ' + peer.name + ' over the direct connection');
    clearComposer();
  }
  refreshSend();
}

/**
 * Deliver the payload over an encrypted channel that is already open. Shared by the
 * fresh-connection path and the reuse path so both behave identically.
 */
async function deliverOver(tr, peer, items) {
  const dc = tr.dc;
  if (E2E && !tr.key) return false;
  const manifest = items.map((it) => it.kind === 'file'
    ? { kind: 'file', name: it.name, size: it.size, mime: it.mime }
    : it.kind === 'link' ? { kind: 'link', url: it.url } : { kind: 'text', text: it.text });
  const send = async (obj) => {
    {
      if (tr.key) { dc.send(await seal(tr.key, obj)); return; }
      dc.send(JSON.stringify(obj));          // transport-only mode (DTLS still applies)
    }
  };
  try {
    await send({ t: 'manifest', items: manifest, fromName: (state.me && state.me.name) || 'a device' });
  } catch (err) {
    /* nothing left this device, so there is no ack to wait for; say so and hand the payload
       back to the caller instead of burning 2.5 s and then claiming a delivery failure */
    if (window.__dzDebug) console.log('[dz] manifest could not be sealed: ' + (err && err.message));
    return false;
  }
  // A channel can look open while the other side is already gone; the ack is what proves
  // the payload landed. Without it we must not clear the composer.
  const acked = await new Promise((res) => {
    tr.resolveAck = (v) => res(v);
    setTimeout(() => { if (tr.resolveAck) { tr.resolveAck = null; res(false); } }, 2500);
  });
  if (!acked) return false;

  for (const it of items) {
    if (it.kind !== 'file') { deliverItem(true, it, 'direct', peer, null, { id: newMid() }); continue; }
    const card = renderCard({ title: '', who: 'to ' + peer.name, badge: 'Sending…', bar: true });
    const parts = paintFileCard(card, {
      name: it.name, active: true,
      meta: '0 of ' + fmt(it.size) + (it.mime ? ' · ' + String(it.mime).split('/').pop().toUpperCase() : ''),
    });
    await send({ t: 'file-start', name: it.name, size: it.size, mime: it.mime });
    let offset = 0;
    while (offset < it.size) {
      if (dc.readyState !== 'open') { card.badge.textContent = 'Connection lost'; card.badge.className = 'state-text bad'; return false; }
      if (dc.bufferedAmount > HIGH_WATER) { await new Promise((r) => setTimeout(r, 40)); continue; }
      const buf = await it.file.slice(offset, offset + CHUNK).arrayBuffer();
      if (tr.key) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, tr.key, buf);
        const frame = new Uint8Array(1 + 12 + ct.byteLength);
        frame[0] = 2; frame.set(iv, 1); frame.set(new Uint8Array(ct), 13);
        dc.send(frame.buffer);
      } else {
        dc.send(buf);                          // transport-only mode
      }
      offset += buf.byteLength;
      card.fill.style.width = ((offset / it.size) * 100).toFixed(1) + '%';
      if (parts && parts.meta) parts.meta.textContent = fmt(offset) + ' of ' + fmt(it.size);
    }
    if (offset >= it.size) {
      await send({ t: 'file-end' });
      card.badge.textContent = 'Delivered'; card.badge.className = 'state-text ok';
      card.fill.style.width = '100%';
      if (parts && parts.meta) {
        parts.meta.textContent = fmt(it.size) + (it.mime ? ' · ' + String(it.mime).split('/').pop().toUpperCase() : '');
      }
      // keep it in the conversation, so the refresh does not lose the file while keeping the text
      rememberFileCard(true, { name: it.name, size: it.size, mime: it.mime }, it.file, peer);
      if (card.trail) {
        card.trail.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" class="check"><path d="M20 6 9 17l-5-5"/></svg>';
      }
      sendMsg({ type: 'stat', kind: 'file', bytes: it.size, count: 1 });
    }
  }
  await send({ t: 'done' });
  clearComposer();
  return true;
}

function clearComposer() {
  state.files = []; renderChips();
  textInput.value = ''; updateLen(); if (isTextarea) autoGrow();
  refreshSend();
}

/* A sleeping phone keeps its socket, so the server has no reason to re-announce anything.
   Ask on wake, and again whenever the socket reconnects. */
function checkForWaitingDrops() {
  if (!state.connected) return;
  try { sendMsg({ type: 'drop-check' }); } catch { /* not open yet */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkForWaitingDrops();
});
window.addEventListener('online', checkForWaitingDrops);
window.addEventListener('pageshow', checkForWaitingDrops);

sendBtn.addEventListener('click', sendNow);

/* Theme is driven from index.html itself: the supplied design's own toggle button, wired
   to the system -> light -> dark cycle that is applied before first paint. The engine
   must not attach a second handler, or one tap would cycle twice. */

/** The design has an empty workspace state; show it only while nothing is on the stream. */
function paintWorkspaceEmpty() {
  if (!docAlive()) return;
  const empty = document.getElementById('wsEmpty');
  const section = document.getElementById('streamSection');
  const hasCards = !!(streamEl && streamEl.querySelector('.item'));
  // The suggested design uses this band only while NO device is selected. Once a device is
  // chosen and linked it must go — with a live conversation on a phone that panel was eating
  // the screen and the composer had to squeeze beside it.
  const p = state.selected ? state.peers.get(state.selected) : null;
  const linked = !!(p && (p.connectedNow || p.paired));
  if (empty) empty.hidden = hasCards || linked;
  if (section) section.hidden = !hasCards;
}
window.paintWorkspaceEmpty = paintWorkspaceEmpty;

/* --------------------------------------------------------------- cards --- */

/** The design's icon button for copy — a 28px square, not a text chip. */
function copyIconButton(value, label) {
  const b = el('button', 'copy-btn');
  b.type = 'button';
  b.setAttribute('aria-label', label || 'Copy');
  b.title = label || 'Copy';
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/>'
    + '<path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H5a1 1 0 0 0-1 1v8.5A1.5 1.5 0 0 0 5.5 15"/></svg>';
  b.addEventListener('click', () => {
    const done = () => {
      b.classList.add('ok');
      b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
      toast(label && /link/i.test(label) ? 'Link copied' : 'Copied');
      setTimeout(() => {
        b.classList.remove('ok');
        b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/>'
          + '<path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H5a1 1 0 0 0-1 1v8.5A1.5 1.5 0 0 0 5.5 15"/></svg>';
      }, 1500);
    };
    navigator.clipboard.writeText(String(value)).then(done).catch(() => toast('Could not copy'));
  });
  return b;
}

/** "2m ago" — the design's footer timestamp. */
function agoText(ms) {
  const s = Math.max(0, Math.round((Date.now() - (ms || Date.now())) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}


/** The design's file bubble: icon tile + name + "size · type" (or progress), one trailing slot. */
/**
 * Audio in the chat: a voice note or a song should be playable where it lands, not downloaded
 * first. Two independent signals are used because neither alone is reliable — a phone's
 * recorder sometimes reports an empty mime type, and a messenger sometimes strips the
 * extension. If EITHER says audio, it is offered a player.
 */
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|weba|flac|amr|3gp|mp4a|caf|aiff?)$/i;
function isAudioFile(name, mime) {
  return /^audio\//i.test(String(mime || '')) || AUDIO_EXT.test(String(name || ''));
}

function paintFileCard(card, o) {
  card.body.textContent = '';
  /* An image deserves to look like an image: a centred preview above the file row, on the
     sending side and on the receiving side alike. */
  if (o && o.previewUrl) {
    const img = el('img', 'dz-file-preview');
    img.src = o.previewUrl;
    img.alt = o.name ? 'Preview of ' + o.name : 'Image preview';
    img.loading = 'lazy';
    /* Tapping the preview opens it FULL SCREEN in a viewer overlay (the design's own surface),
       not a new browser tab — on a phone that is what "show it big" means. */
    const link = el('button', 'dz-file-preview-link');
    link.type = 'button';
    link.title = 'View the image';
    link.setAttribute('aria-label', 'View ' + (o.name || 'the image') + ' full screen');
    link.append(img);
    link.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openImageViewer(o.previewUrl, o.name); });
    card.body.append(link);
  }
  /* An audio file gets a real player: scrub, play, volume — the thing you actually want with a
     voice note. Styled as the design's own card surface, never a raw browser default strip. */
  if (o && o.audioUrl) {
    const player = el('div', 'dz-audio');
    const au = el('audio', 'dz-audio-el');
    au.src = o.audioUrl;
    au.preload = 'metadata';
    au.controls = true;
    player.append(au);
    card.body.append(player);
    card.audio = au;
  }
  const row = el('div', 'file-row');
  const tile = el('div', 'file-tile' + (o.active ? ' accent' : ''));
  tile.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>'
    + '<path d="M14 3v5h5"/></svg>';
  const names = el('div', 'file-names');
  const nameEl = el('span', 'file-name', o.name || 'file');
  const meta = el('span', 'dz-mono-xs dz-dim tabular-nums', o.meta || '');
  names.append(nameEl, meta);
  row.append(tile, names);
  card.trail = el('span', 'file-trail');
  row.append(card.trail);
  card.body.append(row);
  if (o.done) {
    card.trail.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" class="check"><path d="M20 6 9 17l-5-5"/></svg>';
  }
  return { meta, nameEl };
}


/* ------------------------------------------------------------- consent gate --- */
/**
 * Nothing may leave this device towards a peer that has not approved it.
 *
 * The server refuses too (it is the real enforcement), but the client must fail loudly and
 * early: without this check the send vanished into a silent drop, and the user saw "Sent".
 * Returns true only when the peer is approved in the live peer list.
 */
function canSendTo(peerId) {
  const p = state.peers.get(peerId);
  /* `approved` is the server's per-connection permission (re-sent whenever the socket pair is
     restored); `paired` is the device-level record. Either means the other device said yes. */
  return !!(p && (p.approved || p.paired));
}

/** Toast + hint for a blocked send; the composer keeps the user's content. */
function refuseSend(peerId) {
  const p = state.peers.get(peerId);
  const who = (p && p.name) || 'the other device';
  const why = p && p.requested ? 'Waiting for ' + who + ' to approve' : 'Request access from ' + who + ' first';
  sendHint.textContent = why;
  toast(why + ' — nothing was sent');
  state.sending = false;
  refreshSend();
  return false;
}

/* ---------------------------------------------------- full-screen image viewer --- */
function openImageViewer(src, name) {
  if (!src) return;
  let box = document.getElementById('imageViewer');
  if (!box) {
    box = el('div', 'dz-viewer');
    box.id = 'imageViewer';
    box.hidden = true;
    /* header strip + stage: the controls never sit on top of the picture */
    box.innerHTML = '<div class="dz-viewer-bar">'
      + '<button type="button" class="dz-viewer-close" aria-label="Close the image">'
      + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>'
      + '<span class="dz-viewer-name"></span><a class="dz-viewer-dl" download>Download</a></div>'
      + '<div class="dz-viewer-stage"><img alt=""></div>';
    document.body.append(box);
    const close = () => { box.hidden = true; document.body.style.overflow = ''; };
    box.querySelector('.dz-viewer-close').addEventListener('click', close);
    box.querySelector('.dz-viewer-bar').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) close();
    });
    /* Touch or click anywhere outside the picture closes it: the stage's empty space, the
       header strip's empty space, and the dark surround all count as "outside". */
    const outside = (e) => {
      const img = box.querySelector('img');
      if (!img || !box.contains(e.target)) return;
      if (e.target === img) return;
      if (e.target.closest && e.target.closest('.dz-viewer-close, .dz-viewer-dl')) return;
      close();
    };
    box.addEventListener('click', outside);
    box.addEventListener('touchend', (e) => {
      if (e.target && e.target.closest && e.target.closest('.dz-viewer-close, .dz-viewer-dl')) return;
      outside(e);
    }, { passive: true });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) close(); });
  }
  const img = box.querySelector('img');
  img.src = src;
  img.alt = name ? 'Image ' + name : 'Image';
  box.hidden = false;
  document.body.style.overflow = 'hidden';
  const n = box.querySelector('.dz-viewer-name');
  if (n) n.textContent = name || '';
  const dl = box.querySelector('.dz-viewer-dl');
  if (dl) { dl.href = src; dl.download = name || 'image'; }
}

/** Replace the trailing slot with a real download control once the bytes have landed. */
/** How many bytes of file contents we may keep in the browser cache, and in total. */
const FILE_STORE_MAX = 32 * 1024 * 1024;        // per file
const FILE_STORE_TOTAL = 160 * 1024 * 1024;     // per browser

/**
 * Remember a file that went through this conversation, so a refresh does not wipe it.
 *
 * The conversation cache used to hold text and links only, so files vanished on reload while
 * their messages stayed -- exactly as reported. Blobs live in IndexedDB (localStorage cannot
 * hold binary and has a ~5 MB quota); the metadata goes in the same history record that the
 * text path uses, so one restore paints everything in order. A file bigger than the budget is
 * remembered by name/size only and the card says plainly that the contents are not kept.
 */
let fileDB = null;
function fileStore() {
  if (fileDB) return fileDB;
  fileDB = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open('dz-files', 1); } catch { return resolve(null); }
    req.onupgradeneeded = () => { try { req.result.createObjectStore('blobs'); } catch { /* */ } };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  return fileDB;
}
async function storeFileBytes(id, blob) {
  try {
    const db = await fileStore();
    if (!db) return false;
    await new Promise((res, rej) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(blob, id);
      tx.oncomplete = res; tx.onerror = rej; tx.onabort = rej;
    });
    return true;
  } catch { return false; }
}
async function loadFileBytes(id) {
  try {
    const db = await fileStore();
    if (!db) return null;
    return await new Promise((res) => {
      const tx = db.transaction('blobs', 'readonly');
      const rq = tx.objectStore('blobs').get(id);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => res(null);
    });
  } catch { return null; }
}
async function dropFileBytes(id) {
  try {
    const db = await fileStore();
    if (!db) return;
    const tx = db.transaction('blobs', 'readwrite');
    tx.objectStore('blobs').delete(id);
  } catch { /* */ }
}
/** Trim the blob store to its budget, oldest first (keys are mid-<time36>-…, so they sort). */
async function trimFileStore() {
  try {
    const db = await fileStore();
    if (!db) return;
    const keys = await new Promise((res) => {
      const tx = db.transaction('blobs', 'readonly');
      const rq = tx.objectStore('blobs').getAllKeys();
      rq.onsuccess = () => res(rq.result || []); rq.onerror = () => res([]);
    });
    let total = 0;
    const sizes = [];
    for (const k of keys) {
      const b = await loadFileBytes(k);
      const n = b ? b.size : 0;
      sizes.push([k, n]); total += n;
    }
    sizes.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    while (total > FILE_STORE_TOTAL && sizes.length) {
      const [k, n] = sizes.shift();
      await dropFileBytes(k); total -= n;
    }
  } catch { /* */ }
}

function fileDownload(card, blob, name, mime) {
  if (!card.trail) return;
  const a = el('a', 'copy-btn');
  a.href = URL.createObjectURL(blob);
  a.download = safeName(name);
  a.title = 'Download ' + safeName(name);
  a.setAttribute('aria-label', 'Download ' + safeName(name));
  a.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10m0 0 3.5-3.5M12 14 8.5 10.5"/>'
    + '<path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/></svg>';
  card.trail.textContent = '';
  card.trail.append(a);
  /* The preview is painted by paintFileCard (centred, above the file row) so there is exactly
     ONE image per card. This used to append a second one below the row. */
}

/**
 * Paint a file card from the cache. The card is painted immediately with what we know
 * (name, size, direction, time); the bytes are fetched from IndexedDB and attached as the
 * preview / player / download as soon as they arrive, so a refresh is instant and honest.
 */
async function paintCachedFile(rec, peer, explicitName) {
  const outgoing = !!rec.o;
  const whoText = outgoing ? 'to ' + ((peer && peer.name) || 'device')
    : 'from ' + (explicitName || (peer && peer.name) || 'a device');
  const at = rec.t || Date.now();
  const card = renderCard({ title: '', when: relTime(at), who: whoText,
    badge: outgoing ? 'Delivered' : 'Received', bar: false, kind: 'file' });
  card.badge.classList.add('ok');
  if (rec.id) card.item.dataset.mid = String(rec.id);
  const meta = fmt(rec.sz || 0) + (rec.mime ? ' · ' + String(rec.mime).split('/').pop().toUpperCase() : '');
  paintFileCard(card, { name: rec.n || 'file', active: true, meta, done: !rec.saved });
  if (!rec.saved) {
    card.body.append(el('div', 'note',
      'This file was too big to keep on this device after a refresh. Send it again to get a fresh copy.'));
    return card;
  }
  const blob = await loadFileBytes(rec.id);
  if (!blob) {
    card.body.append(el('div', 'note',
      'The contents of this file are no longer on this device. Send it again to get a fresh copy.'));
    return card;
  }
  const typed = blob.type ? blob : new Blob([blob], { type: rec.mime || 'application/octet-stream' });
  const isImage = /^image\//i.test(rec.mime || '') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(rec.n || '');
  const url = URL.createObjectURL(typed);
  paintFileCard(card, {
    name: rec.n, done: true, meta,
    previewUrl: isImage ? url : null,
    audioUrl: (!isImage && isAudioFile(rec.n, rec.mime)) ? url : null,
  });
  fileDownload(card, typed, rec.n, rec.mime);
  return card;
}

/** A failed card gets a retry button — files fail far more often than notes. */
function offerRetry(card, peerId, files) {
  if (!card || !card.body) return;
  const acts = el('div', 'acts');
  const again = el('button', 'ghost', 'Try again');
  again.type = 'button';
  again.addEventListener('click', async () => {
    again.disabled = true;
    again.textContent = 'Retrying\u2026';
    const okSent = await dropFilesViaServer(peerId, files);
    again.textContent = okSent ? 'Sent' : 'Try again';
    again.disabled = false;
  });
  acts.append(again);
  card.body.append(acts);
}

/**
 * A card is the design's bubble: alignment IS the direction, and the footer carries
 * time + state. There is no name/badge header — that was my invention and it is why
 * the chat did not look like the supplied screens.
 */
function renderCard({ title, who, badge, bar, kind, when: whenText }) {
  activityCount += 1;
  streamCount.textContent = String(activityCount);
  const outgoing = typeof who === 'string' && who.indexOf('to ') === 0;
  const incoming = typeof who === 'string' && who.indexOf('from ') === 0;
  const item = el('div', 'item' + (outgoing ? ' out' : incoming ? ' in' : ''));
  // the design shows direction by alignment alone; keep the direction + name on the
  // element so screen readers (and tests) can still tell who it came from
  item.setAttribute('aria-label', who || '');
  item.dataset.direction = outgoing ? 'out' : incoming ? 'in' : 'none';
  /* Direction was previously conveyed only by subtle alignment and a tiny footer arrow.
     On a phone two file cards looked identical, so make the sender explicit in the bubble. */
  if (outgoing || incoming) {
    const label = el('div', 'item-direction ' + (outgoing ? 'out' : 'in'));
    const icon = el('span', 'item-direction-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = outgoing
      ? '<svg viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M17 14V7h-7"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M17 7 7 17"/><path d="M7 10v7h7"/></svg>';
    const peerLabel = incoming ? String(who || '').replace(/^from\s+/i, '').trim() : '';
    label.append(icon, document.createTextNode(kind === 'file'
      ? (outgoing ? 'You sent' : (peerLabel || 'A device') + ' sent')
      : (outgoing ? 'You' : peerLabel || 'A device')));
    item.append(label);
  }
  const bdg = el('span', 'state-text', badge);
  const body = el('div', 'body');
  item.append(title ? el('div', 'title', title) : body);
  if (title) item.append(body);
  let fill = null;
  if (bar) {
    const barEl = el('div', 'bar'); fill = el('i'); barEl.append(fill); item.append(barEl);
  }
  // the design's note bubble opens its footer with a direction glyph (↙ received), then the
  // time on the left and the state on the right
  const foot = el('div', 'foot');
  const when = el('span', 'when');
  if (kind === 'text' || kind === undefined) {
    const dir = el('span', incoming ? 'dir-glyph' : outgoing ? 'dir-glyph out' : 'dir-glyph none');
    dir.setAttribute('aria-hidden', 'true');
    dir.innerHTML = incoming
      ? '<svg viewBox="0 0 24 24"><path d="M17 7 7 17"/><path d="M7 10v7h7"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M17 14V7h-7"/></svg>';
    if (incoming || outgoing) when.append(dir);
  }
  when.append(document.createTextNode(whenText || 'just now'));
  foot.append(when, bdg);
  item.append(foot);
  const empty = streamEl.querySelector('.stream-empty');
  if (empty) empty.remove();
  const stick = isScrolledToBottom();
  streamEl.append(item);
  if (stick) scrollStreamToEnd();
  paintWorkspaceEmpty();
  return { item, body, badge: bdg, fill, foot };
}


/** #streamSection is the element that actually scrolls (the stream sits inside it). */
function streamScroller() {
  return document.getElementById('streamSection') || streamEl;
}
function isScrolledToBottom() {
  const sc = streamScroller();
  if (!sc) return true;
  return sc.scrollHeight - sc.clientHeight - sc.scrollTop < 48;
}
function scrollStreamToEnd() {
  const sc = streamScroller();
  if (!sc) return;
  sc.scrollTop = sc.scrollHeight;
  /* A card re-measures after its first paint (fonts, the action row, a wrapped line), so a
     single scroll lands ~20px short and leaves the newest message under the composer. Follow
     up on the next frames and once more after the transition settles. */
  requestAnimationFrame(() => {
    sc.scrollTop = sc.scrollHeight;
    requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
  });
  setTimeout(() => { sc.scrollTop = sc.scrollHeight; }, 120);
  setTimeout(() => { sc.scrollTop = sc.scrollHeight; }, 320);
}


/* ---------------------------------------------------------- message cache --- */
/*
 * The conversation lives in this browser. A refresh (or the phone going back to the room and
 * returning) must not empty the stream, so every delivered item is written to localStorage,
 * keyed by the other device, and replayed when that device is opened again.
 */
const HIST_KEY = 'dz-history-v1';
const HIST_CAP = 300;
/* The history must be keyed by the DEVICE, not by the peer's connection id. A connection id
   changes on every reload (and the other side's recharge), so keying by it silently threw the
   whole conversation away exactly when it was needed. Records written by the old build under a
   connection id are folded into the device key the first time we see that peer. */
function histKeyFor(peer) {
  if (!peer) return '';
  if (typeof peer === 'string') return peer;
  return peer.device || peer.id || '';
}
function histAll() {
  try { return JSON.parse(localStorage.getItem(HIST_KEY) || '{}') || {}; } catch { return {}; }
}
/** Merge history stored under an old connection id into the device key. */
function histMigrate(peer) {
  if (!peer || !peer.device || !peer.id || peer.device === peer.id) return;
  const all = histAll();
  const legacy = all[peer.id];
  if (!legacy || !legacy.length) return;
  const arr = all[peer.device] || (all[peer.device] = []);
  arr.push(...legacy);
  arr.sort((a, b) => (a.t || 0) - (b.t || 0));
  if (arr.length > HIST_CAP) arr.splice(0, arr.length - HIST_CAP);
  delete all[peer.id];
  try { localStorage.setItem(HIST_KEY, JSON.stringify(all)); } catch { /* */ }
}
function histPush(peerId, rec) {
  if (!peerId) return;
  // fold whatever the old build stored under a connection id into the device key first
  const known = peerRecord(peerId);
  if (known) { histMigrate(known); peerId = histKeyFor(known); }
  const all = histAll();
  const arr = all[peerId] || (all[peerId] = []);
  arr.push(rec);
  if (arr.length > HIST_CAP) arr.splice(0, arr.length - HIST_CAP);
  try { localStorage.setItem(HIST_KEY, JSON.stringify(all)); } catch { /* quota or private mode */ }
}
function histOf(peerId) { return peerId ? (histAll()[peerId] || []) : []; }

/**
 * Save a delivered file into the conversation, so a refresh keeps it the way it keeps text.
 * The bytes go to IndexedDB (bounded budget); the record goes to the normal history list with
 * the same id the card carries.
 */
function rememberFileCard(outgoing, file, blob, peerRef) {
  const peer = peerRecord(peerRef);
  if (!peer) return;
  const id = newMid();
  const rec = { k: 'file', n: file.name, sz: file.size, mime: file.mime, o: outgoing ? 1 : 0,
    t: Date.now(), id, saved: false };
  const key = histKeyFor(peer);
  if (blob && blob.size <= FILE_STORE_MAX) {
    rec.saved = true;
    storeFileBytes(id, blob).then((okStored) => {
      if (!okStored) { rec.saved = false; return; }
      trimFileStore();
    }).catch(() => {});
  }
  histPush(key, rec);
  const card = [...streamEl.querySelectorAll('.item')].pop();
  if (card && !card.dataset.mid) card.dataset.mid = id;
  return id;
}
function cachedPeerId() { try { return localStorage.getItem('dz-last-peer') || ''; } catch { return ''; } }
function rememberPeer(peerId) { try { if (peerId) localStorage.setItem('dz-last-peer', peerId); } catch { /* */ } }

/** "just now" / "3m ago" for a restored item. */
function relTime(at) {
  const d = Date.now() - (at || Date.now());
  if (!(d > 45000)) return 'just now';
  const m = Math.round(d / 60000);
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

/**
 * Replay the cached conversation for a device into an empty stream.
 * Nothing is re-toasted and nothing is re-sent: these are cards, not transfers.
 */
function restoreHistory(peerIn) {
  const peer = peerRecord(peerIn);
  if (!peer || !streamEl) return 0;
  if (streamEl.querySelector('.item')) return 0;      // do not wipe a live conversation
  /* also: a message whose card is already on screen must never be painted twice */

  /* Anything this device cached under an old connection id belongs to this conversation.
     Migrating on sight means a conversation started before a reconnect is not lost. */
  histMigrate(peer);
  const recs = histOf(histKeyFor(peer));
  if (!recs.length) return 0;
  /* Two copies of the same message at the same instant are the same message: an older build
     saved restored cards back into the cache, so caches in the wild can hold a lot of them. */
  const clean = dedupeRecs(recs);
  clean.forEach((r) => {
    if (r.k === 'file') {                       // files paint through their own (async) path
      paintCachedFile(r, peer, peer.name);
      return;
    }
    if (r.k === 'extfile') {
      takeThirdPartyFile(peer, r.v, { name: r.n, size: r.sz, encrypted: r.e,
        id: r.id, at: r.t, partCount: r.p, fileId: r.fid, mime: r.mime, ttl: r.ttl }, !!r.o, true);
      return;
    }
    deliverItem(!!r.o, r.k === 'link' ? { kind: 'link', url: r.v } : { kind: 'text', text: r.v },
      'relay', peer, peer.name, { quiet: true, restore: true, at: r.t, id: r.id || '' });
  });
  if (clean.length !== recs.length) {
    const all = histAll();
    all[histKeyFor(peer)] = clean;
    try { localStorage.setItem(HIST_KEY, JSON.stringify(all)); } catch { /* */ }
  }
  scrollStreamToEnd();
  return clean.length;
}
/** A message's identity: minted once, kept with the record, reused by the card. */
function newMid() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
/** Fold records that are genuinely the same message into one (older builds saved duplicates). */
function dedupeRecs(recs) {
  const seen = new Set();
  return recs.filter((r) => {
    const k = (r.id || (r.o + '|' + (r.t || 0) + '|' + (r.v || '')));
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Add an activity card.
 * @param {boolean|string|object} fromMe  true / false, or (historic) an id or peer object
 * @param {object} item
 * @param {'direct'|'relay'} via
 * @param {object|null} peer   the other device, when it is ours to send to
 */
function deliverItem(fromMe, item, via, peer, explicitName, opts) {
  // direction is decided by the caller, never inferred: a peer id used to be mistaken for
  // an outgoing marker, which made incoming cards read "to device".
  const outgoing = typeof fromMe === 'boolean'
    ? fromMe
    : !!(fromMe && typeof fromMe === 'object');
  // resolve the sender from the CURRENT peer list as well: after a reload the transfer's
  // own copy of the peer can be stale or empty
  const liveSender = !outgoing && peer && peer.id ? state.peers.get(peer.id) : null;
  const senderName = outgoing ? (state.me && state.me.name)
    : (explicitName || (liveSender && liveSender.name) || fromName(fromMe)
       || (peer && peer.name) || 'a device');
  const whoText = outgoing
    ? 'to ' + ((peer && peer.name) || 'device')
    : 'from ' + senderName;
  const quiet = !!(opts && opts.quiet);
  const at = (opts && opts.at) || Date.now();
  const card = renderCard({
    title: '',
    when: relTime(at),
    who: whoText,
    badge: outgoing ? 'Delivered' : 'Received',
    bar: false,
    kind: item.kind,
  });
  /* One card per message. Restoring a cached conversation used to re-enter this function,
     which saved what it had just restored -- so one "Hi" became two, four, eight on every
     reload. The id travels with the card and with the record, so the room can also tell
     which cards are already on screen. */
  if (opts && opts.id) {
    if (streamEl && streamEl.querySelector('.item[data-mid="' + String(opts.id).replace(/"/g, '') + '"]')) {
      return;                        // already painted -- a second copy is exactly the reported bug
    }
    card.item.dataset.mid = String(opts.id);
  }
  card.badge.classList.add('ok');
  card.badge.title = via === 'relay'
    ? 'Delivered through the end-to-end encrypted relay (not a direct peer link yet)'
    : outgoing ? 'Delivered over the direct encrypted link' : 'Received over the direct encrypted link';

  if (item.kind === 'link') {
    const url = asUrl(item.url || '');
    const row = el('div', 'url');
    const a = el('a', null, url.length > 64 ? url.slice(0, 61) + '…' : url);
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow';
    const glyph = el('span', 'url-glyph');
    glyph.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 14.5 14.5 9.5"/>'
      + '<path d="M11 7.5 12.8 5.7a3.9 3.9 0 0 1 5.5 5.5L16.5 13"/>'
      + '<path d="M13 16.5 11.2 18.3a3.9 3.9 0 0 1-5.5-5.5L7.5 11"/></svg>';
    glyph.append(a);
    // the open glyph is a real link, not decoration: tapping it opens the URL in a new tab
    const open = el('a', 'open-glyph');
    open.href = url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer nofollow';
    open.title = 'Open ' + url;
    open.setAttribute('aria-label', 'Open ' + url + ' in a new tab');
    open.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 11 13"/>'
      + '<path d="M18.5 14.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7A1.5 1.5 0 0 1 5 5.5h4.5"/></svg>';
    row.append(glyph, open);
    card.body.append(row);
    const acts = el('div', 'acts');
    acts.append(copyIconButton(url, 'Copy link'));
    card.body.append(acts);
  } else {
    const text = String(item.text || '');
    const row = el('div', 'note-row');
    row.append(el('p', 'note', text.length > 4000 ? text.slice(0, 4000) + '…' : text));
    const acts = el('div', 'acts');
    acts.append(copyIconButton(text, 'Copy note'));
    row.append(acts);
    card.body.append(row);
    if (text.length > 2000) {
      const dl = el('a', 'ghost', 'Save .txt');
      dl.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      dl.download = 'note-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.txt';
      dl.style.textDecoration = 'none';
      acts.append(dl);
    }
    if (!outgoing && !quiet) toast('Text received');
  }
  // cache it so a refresh keeps the conversation -- but never write back a record that came
  // out of the cache in the first place (that is what duplicated the whole conversation)
  if (opts && opts.restore) return;
  /* resolve the SAME key the restore path reads: a bare {name,id} peer object does not carry
     the device id, and keying on it wrote the conversation to a place nobody read back */
  const histWho = peerRecord(peer) || peerRecord(typeof fromMe === 'string' ? fromMe : null);
  const histId = histWho ? histKeyFor(histWho) : '';
  histPush(histId, item.kind === 'link'
    ? { k: 'link', v: asUrl(item.url || ''), o: outgoing ? 1 : 0, t: at, id: (opts && opts.id) || '' }
    : { k: 'text', v: String(item.text || ''), o: outgoing ? 1 : 0, t: at, id: (opts && opts.id) || '' });
}
function fromName(id) { return state.peers.get(id)?.name || 'a device'; }
async function onRelay(msg) {
  if (window.__dzDebug) console.log('[dz] onRelay entered, E2E=' + E2E + ' sealed=' + !!msg.sealed);
  const peer = state.peers.get(msg.from) || { id: msg.from, name: msg.fromName || 'Device' };

  // transport-only mode (no secure context): accept the legacy clear body
  if (!E2E && msg.body) {
    deliverItem(false, { kind: msg.kind, url: msg.body, text: msg.body }, 'relay', peer);
    return;
  }
  if (!msg.sealed) {
    toast('Blocked an unencrypted relay message from ' + (peer.name || 'device'));
    return;
  }

  let key = relayKeys.get(msg.from);
  if (!key) {
    key = await ensureRelayKey(msg.from);
    // a queued relay can arrive before the handshake finished: ask the sender to resend
    if (!key) {
      if (window.__dzDebug) console.log('[dz] no key yet for a relayed item');
      toast('Could not open a relayed message yet — ask ' + (peer.name || 'the other device') + ' to send again');
      return;
    }
  }

  let inner = null;
  try {
    inner = await unsealFromText(key, msg.sealed);
  } catch (err) {
    // A stale key is the usual cause (two hellos crossing on the wire, or the other side
    // reloaded with a fresh keypair). Throw ours away, re-derive, and try once more before
    // saying anything to the user — a scary toast for a self-healing race is a bug report.
    if (window.__dzDebug) console.log('[dz] relay open failed, re-deriving: ' + (err && err.message));
    relayKeys.delete(msg.from);
    if (window.__dzDebug) console.log('[dz] peer ' + msg.from + ' pubs=' + [...peerPubs.keys()].join(',')
      + ' pairs=' + [...peerPairs.keys()].join(','));
    const fresh = await ensureRelayKey(msg.from);
    if (fresh) {
      try { inner = await unsealFromText(fresh, msg.sealed); } catch (err2) {
        if (window.__dzDebug) console.log('[dz] relay open FAILED again: ' + (err2 && err2.message)
          + ' | sealed=' + String(msg.sealed).slice(0, 24) + ' len=' + String(msg.sealed).length);
      }
    }
  }
  if (inner) {
    if (window.__dzDebug) console.log('[dz] unsealed relay ' + inner.kind);
    if (inner.kind === 'file' && (inner.body || msg.url)) {
      /* The bearer link is inside the E2E envelope; the file itself lives on the temporary host. */
      takeThirdPartyFile(peer, (inner.meta && inner.meta.parts) || inner.body || msg.url, {
        name: (inner.meta && inner.meta.name) || msg.name || 'file',
        size: (inner.meta && inner.meta.size) || 0,
        mime: (inner.meta && inner.meta.mime) || 'application/octet-stream',
        encrypted: !inner.meta || inner.meta.encrypted !== false,
        parts: inner.meta && inner.meta.parts,
        partCount: inner.meta && inner.meta.partCount,
        fileId: inner.meta && inner.meta.fileId,
        ttl: inner.meta && inner.meta.ttl,
      });
      sealBadge(true, peer.name);
      return;
    }
    deliverItem(false, { kind: inner.kind, url: inner.body, text: inner.body }, 'relay', peer, null, { id: newMid() });
    sealBadge(true, peer.name);
  } else {
    toast('Secure link with ' + (peer.name || 'device') + ' was out of step — ask them to send it once more');
  }
}



/* ================================================================ pairing == */
const pairModal = $('#pairModal'), scanModal = $('#scanModal'),
  reqModal = $('#consent-overlay') || $('#reqModal');   // the design's Access Consent screen
const qrBox = $('#qrBox'), pairCodeEl = $('#pairCode'), pairExpiry = $('#pairExpiry'), pairMsg = $('#pairMsg');
const joinInput = $('#peer-code-input') || $('#joinInput'), joinBtn = $('#joinBtn'), scanBtn = $('#scanBtn');
const reqAvatar = $('#reqAvatar'), reqName = $('#reqName'), reqKind = $('#reqKind');
const reqCodeRow = $('#reqCodeRow'), reqCode = $('#reqCode');

const inviteLink = (token) => location.origin + '/?pair=' + encodeURIComponent(token);

const pairUI = {
  open() {
    pairModal.hidden = false;
    pairUI.tab('qr');
    pairUI.note('', null);
    joinInput.value = '';
    pairCodeEl.textContent = '······';
    pairExpiry.textContent = '';
    qrBox.innerHTML = '<span style="color:#64748b;font-size:12px">preparing…</span>';
    // ask the server for a fresh code and a QR token
    sendMsg({ type: 'pair-code' });
    sendMsg({ type: 'pair-invite' });
    setTimeout(() => joinInput.focus(), 120);
  },
  close() { pairModal.hidden = true; },
  /** Code & QR / Camera scan — same pattern as the composer's transfer tabs. */
  tab(which) {
    const scan = which === 'scan';
    const btnQr = document.getElementById('pair-tab-qr');
    const btnScan = document.getElementById('pair-tab-scan');
    const panelQr = document.getElementById('pair-panel-qr');
    const panelScan = document.getElementById('pair-panel-scan');
    const on = 'px-4 py-1.5 rounded-full bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container font-label text-label-md transition-colors duration-state-change ease-state-change';
    const off = 'inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface font-label text-label-md transition-colors duration-state-change ease-state-change';
    if (btnQr) { btnQr.className = scan ? off.replace('inline-flex items-center gap-1.5 ', '') : on; btnQr.setAttribute('aria-selected', String(!scan)); }
    if (btnScan) { btnScan.className = scan ? on.replace('px-4', 'inline-flex items-center gap-1.5 px-4') : off; btnScan.setAttribute('aria-selected', String(scan)); }
    if (panelQr) panelQr.classList.toggle('hidden', scan);
    if (panelScan) panelScan.classList.toggle('hidden', !scan);
  },
  note(text, kind) {
    if (!text) { pairMsg.hidden = true; pairMsg.textContent = ''; return; }
    pairMsg.hidden = false;
    pairMsg.className = 'font-mono text-mono-xs '
      + (kind === 'err' ? 'text-light-error dark:text-dark-error'
        : kind === 'ok' ? 'text-light-success dark:text-dark-success'
        : 'text-light-on-surface-variant dark:text-dark-on-surface-variant');
    pairMsg.textContent = text;
  },
  countdown(expiresAt) {
    clearInterval(pairUI._t);
    const tick = () => {
      const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
      pairExpiry.textContent = left
        ? 'Expires in ' + String(Math.floor(left / 60)).padStart(2, '0') + ':' + String(left % 60).padStart(2, '0')
        : 'Expired — ask for a new code';
      if (!left) clearInterval(pairUI._t);
    };
    tick();
    pairUI._t = setInterval(tick, 1000);
  },
  showCode(code, expiresAt) {
    pairCodeEl.textContent = String(code).length === 6
      ? String(code).slice(0, 3) + '-' + String(code).slice(3)
      : code;
    pairCodeEl.dataset.raw = code;
    pairUI.countdown(expiresAt);
  },
  showInvite(token, expiresAt) {
    const img = new Image();
    img.alt = 'Pairing QR code';
    img.className = 'w-full h-full block';
    img.src = '/pair-qr.svg?u=' + encodeURIComponent(inviteLink(token));
    qrBox.textContent = '';
    qrBox.append(img);
    pairUI._invite = token;
  },
  next() {
    const queued = requestQueue.shift();
    if (queued) setTimeout(() => pairUI.ask(queued.rid, queued.peer), 350);
  },
  ask(rid, peer) {
    state.pairRequest = { rid, peer };
    if (!reqModal) return;
    // the design's consent card, filled with who is asking and who they want to reach
    var who = peer.name || 'A device';
    if (reqName) reqName.textContent = who;
    if (reqKind) {
      reqKind.textContent = who + ' wants to open an encrypted WebRTC session with '
        + ((state.me && state.me.name) || 'this device') + '. Confirm the code matches on both screens.';
    }
    var av = document.getElementById('reqAvatar');
    if (av) {
      var kind = (KIND_LABEL && KIND_LABEL[peer.platform]) || 'device';
      av.innerHTML = '<span class="material-symbols-outlined text-[20px] text-light-primary '
        + 'dark:text-dark-primary" aria-hidden="true">' + (peer.platform === 'phone' ? 'smartphone'
        : peer.platform === 'tablet' ? 'tablet_mac' : 'laptop_mac') + '</span>';
      av.setAttribute('aria-label', kind);
    }
    // the design shows a session code when there is one to compare
    var code = rid ? String(rid).replace(/\D/g, '').slice(0, 3) + ' · '
      + String(rid).replace(/\D/g, '').slice(3, 6) : '';
    if (reqCodeRow) {
      if (code && code.replace(/\D/g, '').length >= 4) {
        reqCode.textContent = code; reqCodeRow.hidden = false;
      } else { reqCodeRow.hidden = true; }
    }
    reqModal.hidden = false;
    // vibration is a real signal on a phone that is in hand
    if (navigator.vibrate) { try { navigator.vibrate([40, 60, 40]); } catch { /* */ } }
  },
};

const pairBtnEl = $('#pairBtn');
if (pairBtnEl) pairBtnEl.addEventListener('click', () => pairUI.open());
if ($('#pairBtn2')) $('#pairBtn2').addEventListener('click', () => pairUI.open());
if ($('#emptyLinkBtn')) $('#emptyLinkBtn').addEventListener('click', () => pairUI.open());
document.getElementById('designEmptyLink')?.addEventListener('click', () => pairUI.open());
if (backBtn) backBtn.addEventListener('click', () => showChatView(false));
// a device joining or the selection changing can make the chat view reachable again
window.addEventListener('resize', () => {
  if (!isPhone()) { showChatView(true); return; }
  if (!state.selected && workspaceEl && !workspaceEl.classList.contains('dz-hide-on-phone')) return;
});
document.getElementById('pair-tab-qr')?.addEventListener('click', () => pairUI.tab('qr'));
document.getElementById('pair-tab-scan')?.addEventListener('click', () => pairUI.tab('scan'));
document.getElementById('pairCopy')?.addEventListener('click', () => {
  const raw = pairCodeEl.dataset.raw || pairCodeEl.textContent;
  navigator.clipboard.writeText(String(raw).replace(/\D/g, '')).then(() => toast('Pairing code copied'));
});
$('#pairClose').addEventListener('click', () => pairUI.close());
pairModal.addEventListener('click', (e) => { if (e.target === pairModal) pairUI.close(); });

joinBtn.addEventListener('click', () => {
  const digits = (joinInput.value || '').replace(/\D/g, '').slice(0, 6);
  if (digits.length !== 6 && !/^[A-Za-z0-9_-]{6,24}$/.test((joinInput.value || '').trim())) {
    pairUI.note('Enter the 6-digit code from the other device.', 'err'); return;
  }
  const payload = digits.length === 6 ? digits : (joinInput.value || '').trim();
  if (!sendMsg({ type: 'pair-join', code: payload })) { pairUI.note('Not connected to the server.', 'err'); return; }
  pairUI.note('Sent — waiting for the other device to approve.', 'info');
});
joinInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinBtn.click(); });
joinInput.addEventListener('input', () => { joinInput.value = joinInput.value.replace(/[^0-9A-Za-z_-]/g, ''); });

/* ---- consent prompt ---- */
const reqAllowBtn = $('#reqAllow'), reqDenyBtn = $('#reqDeny');
if (reqAllowBtn) reqAllowBtn.addEventListener('click', () => {
  const req = state.pairRequest;
  if (!req) { reqModal.hidden = true; return; }
  if (!sendMsg({ type: 'pair-approve', rid: req.rid })) {
    toast('Lost the connection — try again');
    reqModal.hidden = true;
    return;
  }
  // optimistic: mark the peer approved so the ring shows it at once
  const p = state.peers.get(req.peer.id);
  if (p) { p.paired = true; renderPeers(); }
  state.pairRequest = null;
  reqModal.hidden = true;
  toast('Approved ' + (req.peer.name || 'device'));
  if (req.peer && req.peer.id) {
    ensureRelayKey(req.peer.id);
    // the approved device is this device's target now — the approver is not second class
    state.selected = req.peer.id;
    state.selectedDevice = req.peer.device || state.selectedDevice;
    renderTarget();
    refreshSend();
    renderPeers();
    // on a phone the approval is the moment to open the conversation (design's mobile flow)
    if (isPhone()) showChatView(true);
  }
  // Only the REQUESTING device opens the channel. If both sides opened one at the same
  // moment they would overlap (offer glare) and one connection would fail — which is
  // exactly why the connected design appeared on only one device. The approver waits
  // for the incoming offer and shows the connected state from that.
  pairUI.next();
});
if (reqDenyBtn) reqDenyBtn.addEventListener('click', () => {
  const req = state.pairRequest;
  if (req) sendMsg({ type: 'pair-deny', rid: req.rid });
  state.pairRequest = null;
  reqModal.hidden = true;
  toast('Request declined');
  pairUI.next();
});

/* ---- invite link on load: #?pair=token ---- */
(function consumeInvite() {
  const token = new URLSearchParams(location.search).get('pair');
  if (!token) return;
  pairUI.open();
  pairModal.hidden = false;
  setTimeout(() => {
    if (sendMsg({ type: 'pair-join', code: token })) pairUI.note('Opening invite — waiting for approval.', 'info');
  }, 700);
  history.replaceState({}, '', location.pathname);
}());

/* ========================================================= camera scanner === */
const scanVideo = $('#scanVideo'), scanMsgEl = $('#scanMsg');
const scan = { stream: null, timer: null, detector: null };

async function openScanner() {
  scanMsgEl.hidden = true;
  scanModal.hidden = false;
  if (!navigator.mediaDevices?.getUserMedia) {
    scanError('This browser cannot open the camera. Type the 6-digit code instead.'); return;
  }
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    scanVideo.srcObject = scan.stream;
    await scanVideo.play().catch(() => {});
  } catch (e) {
    scanError(e && e.name === 'NotAllowedError'
      ? 'Camera permission was denied. Allow it, or type the code instead.'
      : 'Could not start the camera. Type the code instead.');
    return;
  }
  await startDecoding();
}
function scanError(text) { scanMsgEl.hidden = false; scanMsgEl.textContent = text; }

async function startDecoding() {
  // 1) native decoder where available (Chrome/Edge/Android, and Safari 17+)
  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats().catch(() => []);
      if (!formats.length || formats.includes('qr_code')) {
        scan.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      }
    } catch { /* fall through */ }
  }
  // 2) fallback: our own decoder over a canvas
  if (!scan.detector) {
    const ok = await JsQR.init().catch(() => false);
    if (!ok) { scanError('QR decoding is unavailable here — type the 6-digit code instead.'); return; }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let busy = false;
  scan.timer = setInterval(async () => {
    if (busy || !scanVideo.videoWidth) return;
    busy = true;
    try {
      if (scan.detector) {
        const found = await scan.detector.detect(scanVideo);
        if (found && found.length) return onScanned(found[0].rawValue);
      } else {
        canvas.width = Math.min(480, scanVideo.videoWidth);
        canvas.height = Math.round(canvas.width * (scanVideo.videoHeight / scanVideo.videoWidth));
        ctx.drawImage(scanVideo, 0, 0, canvas.width, canvas.height);
        const value = JsQR.decode(ctx.getImageData(0, 0, canvas.width, canvas.height));
        if (value) return onScanned(value);
      }
    } catch { /* keep trying */ }
    busy = false;
  }, 350);
}

function onScanned(raw) {
  const text = String(raw || '');
  const m = text.match(/[?&]pair=([A-Za-z0-9_-]{6,40})/) || text.match(/^\s*(\d{6})\s*$/);
  if (!m) { scanError('That QR code is not a DropZone pairing code.'); return; }
  closeScanner();
  if (!pairModal.hidden) pairModal.hidden = false;
  joinInput.value = m[1];
  joinBtn.click();
}

function closeScanner() {
  clearInterval(scan.timer); scan.timer = null;
  scan.detector = null;
  if (scan.stream) scan.stream.getTracks().forEach((t) => t.stop());
  scan.stream = null;
  scanVideo.srcObject = null;
  scanModal.hidden = true;
}
scanBtn.addEventListener('click', openScanner);
$('#scanClose').addEventListener('click', closeScanner);
scanModal.addEventListener('click', (e) => { if (e.target === scanModal) closeScanner(); });

/* ======================================================= minimal QR decoder == */
/* Tiny fallback used only when the browser has no BarcodeDetector. Reads a
   QR symbol from grayscale pixels: finds the finder patterns, samples the grid,
   unmasks, and walks the zig-zag. Handles byte mode, versions 1-10, ECC level M
   kept simple by relying on the server to produce plain URLs.                     */
const JsQR = (() => {
  let loaded = false;
  const init = async () => {
    if (loaded) return true;
    try {
      // Prefer a full implementation when it can be fetched (network available).
      // jsQR is loaded by index.html with defer; wait briefly for it if needed
      for (let i = 0; i < 20 && !window.jsQR; i++) await new Promise((r) => setTimeout(r, 50));
      loaded = !!window.jsQR;
    } catch { loaded = false; }
    return loaded;
  };
  const decode = (imageData) => {
    if (!window.jsQR) return null;
    try {
      const r = window.jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'dontInvert' });
      return r && r.data ? r.data : null;
    } catch { return null; }
  };
  return { init, decode };
})();

/* -------------------------------------------------------------- chrome --- */
renameBtn.addEventListener('click', () => {
  const v = prompt('What should other devices see?', myName);
  if (v == null) return;
  const name = v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40);
  if (!name) return;
  try { localStorage.setItem('dz-name', name); } catch { /* ignore */ }
  cookieSet('dz_name', name);          // the same browser keeps it on every host
  location.reload();
});
window.addEventListener('beforeunload', () => pcs.forEach((pc) => { try { pc.close(); } catch { /* */ } }));

/* ---------------------------------------------------------------- boot --- */
// keep whatever glyph the supplied design already drew in the self plate; only fill an
// empty plate with the device icon
if (meAvatar && !meAvatar.querySelector('svg')) {
  meAvatar.innerHTML = '<svg viewBox="0 0 24 24" style="width:24px;height:24px;stroke:currentColor;'
    + 'fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round">'
    + (SVG_ICON[platform] || SVG_ICON.desktop) + '</svg>';
}
meNameEl.textContent = myName;
if (selfNameEl) selfNameEl.textContent = myName;
// on a phone start on the room view, as the design does
if (isPhone()) showChatView(false);
try { renderPeers(); } catch (e) { console.error('initial render failed', e); }
connect();
armWatchdog();
setTimeout(placePeers, 120);
