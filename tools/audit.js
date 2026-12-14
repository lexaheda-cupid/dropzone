#!/usr/bin/env node
/**
 * tools/audit.js — geometry audit.
 *
 * Loads the app in several states at several viewports and reports, mechanically:
 *   - floating elements (position:fixed/absolute with a z-index) that overlap text or controls
 *   - text clipped by its own box (scrollWidth > clientWidth, or an ellipsis on a label that
 *     should fit)
 *   - elements sticking out of their card, or the page scrolling sideways
 * Screenshots land in shots-audit/ so the numbers can be checked against the picture.
 */
const puppeteer = require('../node_modules/puppeteer-core');
const fs = require('fs');
const path = require('path');
// the browser build moves whenever the sandbox is reimaged; find it instead of pinning a revision
const EXE = (() => {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = process.env.HOME + '/.cache/ms-playwright';
  let best = null;
  try {
    for (const d of require('fs').readdirSync(root)) {
      if (!/^chromium-\d+$/.test(d)) continue;
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = root + '/' + d + '/' + sub;
        if (require('fs').existsSync(p)) best = p;
      }
    }
  } catch { /* fall through */ }
  return best || root + '/chromium-1134/chrome-linux/chrome';
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = process.env.AUDIT_URL || 'http://127.0.0.1:3000/';
const OUT = path.join(__dirname, '..', 'shots-audit');
fs.mkdirSync(OUT, { recursive: true });

const VIEWPORTS = [
  { w: 1440, h: 790, tag: 'desktop' },
  { w: 1024, h: 768, tag: 'tablet' },
  { w: 390, h: 844, tag: 'phone390' },
  { w: 360, h: 649, tag: 'phone360' },
];

const PROBE = () => {
  const R = (el) => el.getBoundingClientRect();
  const vis = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = R(el);
    return r.width > 1 && r.height > 1;
  };
  const label = (el) => {
    if (el.ownerSVGElement || el.tagName === 'svg') {
      return 'svg:' + el.tagName + (el.getAttribute && el.getAttribute('class') ? '.' + el.getAttribute('class') : '');
    }
    const id = el.id ? '#' + el.id : '';
    const cls = String(el.className || '').split(/\s+/).filter(Boolean).slice(0, 2).map((c) => '.' + c).join('');
    const t = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 28);
    return el.tagName.toLowerCase() + id + cls + (t ? ' "' + t + '"' : '');
  };
  const inter = (a, b) => {
    const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return x * y;
  };

  const out = { overlaps: [], clipped: [], overflow: [], sideways: null };

  // --- 1. sideways scroll of the document -------------------------------
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    out.sideways = { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth };
  }

  // --- 2. floating layers vs everything else ----------------------------
  const floaters = [].slice.call(document.querySelectorAll('body *')).filter((el) => {
    if (!vis(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
    if (Number(cs.zIndex) < 10 && cs.position !== 'fixed') return false;
    // a pointer-events:none layer cannot block a control; it is grain/backdrop art
    if (cs.pointerEvents === 'none') return false;
    // ignore decorative art inside the orbit diagram
    if (el.closest('#orbit, .orbit, #roomRail svg')) return false;
    if (el.closest('#stage')) return false;          // orbit nodes sit on its own artwork
    // an open dialog legitimately covers the page behind it; its own interior is checked
    // separately by the card/overflow pass below
    if (el.matches('.modal, .modal-backdrop, #pairModal, #scanModal, #consent-overlay')) return false;
    return true;
  });
  const content = [].slice.call(document.querySelectorAll('body *')).filter((el) => {
    if (!vis(el)) return false;
    if (el.children.length) return false;           // leaves only: text nodes, icons, inputs
    if (el.closest('#stage')) return false;
    if (el.ownerSVGElement || el.tagName === 'svg' || el.tagName === 'path' || el.tagName === 'circle'
      || el.tagName === 'rect' || el.tagName === 'line' || el.tagName === 'text') return false;
    if (floaters.indexOf(el) !== -1) return false;
    if (el.closest('[hidden]')) return false;
    return true;
  });
  for (const f of floaters) {
    const fr = R(f);
    for (const c of content) {
      if (c === f || f.contains(c) || c.contains(f)) continue;
      const cr = R(c);
      const area = inter(fr, cr);
      if (!area) continue;
      const cover = area / Math.min(fr.width * fr.height, cr.width * cr.height);
      if (cover > 0.25) out.overlaps.push({ floater: label(f), covered: label(c), pct: Math.round(cover * 100) });
      if (out.overlaps.length > 40) break;
    }
  }

  // --- 3. text clipped by its own box -----------------------------------
  const textish = [].slice.call(document.querySelectorAll('h1,h2,h3,p,span,button,a,label,td,th,li,div'));
  for (const el of textish) {
    if (!vis(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.overflow !== 'hidden' && cs.textOverflow !== 'ellipsis') continue;
    if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
      out.clipped.push({ el: label(el), scroll: el.scrollWidth, client: el.clientWidth });
    }
  }

  // --- 4. children sticking out of their rounded card --------------------
  const cards = [].slice.call(document.querySelectorAll('.card,#roomRail,#workspace,#composer,.item,.dz-file-row,.modal-card,.dz-viewer-bar'));
  for (const card of cards) {
    if (!vis(card)) continue;
    const cr = R(card);
    for (const kid of [].slice.call(card.children)) {
      if (!vis(kid)) continue;
      if (getComputedStyle(kid).display === 'contents') continue;   // no box of its own to measure
      const kr = R(kid);
      if (kr.width === 0 && kr.height === 0) continue;              // collapsed, nothing painted
      if (kr.right > cr.right + 2 || kr.left < cr.left - 2 || kr.bottom > cr.bottom + 2) {
        out.overflow.push({ card: label(card), child: label(kid),
          dx: Math.round(Math.max(kr.right - cr.right, cr.left - kr.left)), dy: Math.round(kr.bottom - cr.bottom) });
      }
    }
  }
  // --- 5. anything painted outside the viewport --------------------------------
  for (const el of [].slice.call(document.querySelectorAll('button,a,input,select')) ) {
    if (!vis(el)) continue;
    if (el.closest('[hidden],[aria-hidden="true"],.sr-only')) continue;   // not shown, not an issue
    const r = R(el);
    if (r.right > window.innerWidth + 2 || r.left < -2 || r.bottom > window.innerHeight + 2) {
      out.overflow.push({ card: 'viewport', child: label(el), dx: Math.round(r.right - window.innerWidth), dy: Math.round(r.bottom - window.innerHeight) });
    }
  }

  return out;
};

(async () => {
  /* The sandbox image ships no GUI libs. They live unpacked under /tmp/root (see
     tools/browser-deps.sh); point the loader at them so a bare `node tools/audit.js` works. */
  const LD = ['/tmp/root/usr/lib/x86_64-linux-gnu', '/tmp/root/usr/lib/x86_64-linux-gnu/nss']
    .filter((d) => require('fs').existsSync(d)).join(':');
  const env = LD ? { ...process.env, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ? LD + ':' + process.env.LD_LIBRARY_PATH : LD } : process.env;
  const browser = await puppeteer.launch({ executablePath: EXE, headless: 'new', args: ['--no-sandbox'], protocolTimeout: 240000, env });
  let problems = 0;

  for (const vp of VIEWPORTS) {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: vp.w, height: vp.h, deviceScaleFactor: 2 });
    await page.goto(BASE, { waitUntil: 'load' });
    await sleep(2600);

    const report = async (state) => {
      const res = await page.evaluate(PROBE);
      const file = path.join(OUT, vp.tag + '-' + state + '.png');
      await page.screenshot({ path: file, animations: 'disabled' });
      const count = res.overlaps.length + res.clipped.length + res.overflow.length + (res.sideways ? 1 : 0);
      problems += count;
      const head = '[' + vp.tag + '] ' + state + (count ? ' — ' + count + ' issue(s)' : ' — clean');
      console.log(head);
      if (res.sideways) console.log('   sideways scroll:', JSON.stringify(res.sideways));
      res.overlaps.slice(0, 8).forEach((o) => console.log('   OVERLAP ' + o.pct + '% ', o.floater, '<->', o.covered));
      res.clipped.slice(0, 8).forEach((o) => console.log('   CLIPPED', o.el, o.scroll + '>' + o.client));
      res.overflow.slice(0, 8).forEach((o) => console.log('   OVERFLOW', o.child, 'out of', o.card, 'dx=' + o.dx, 'dy=' + o.dy));
    };

    await report('room');

    // chat: connect to whatever device is in the room, then talk
    const rows = await page.evaluate(() => [].slice.call(document.querySelectorAll('#roster button[data-peer-id]')).map((r) => r.dataset.peerId));
    if (rows.length) {
      await page.evaluate((id) => { const r = document.querySelector('#roster button[data-peer-id="' + id + '"]'); if (r) r.click(); }, rows[0]);
      await sleep(2500);
      await report('chat-empty');
      for (const t of ['first message', 'a much longer message that has to wrap across several lines on a narrow screen']) {
        await page.evaluate((x) => {
          const i = document.getElementById('textInput');
          if (!i) return;
          i.value = x; i.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('sendBtn').click();
        }, t);
        await sleep(1400);
      }
      await sleep(1200);
      await report('chat-messages');

      // composer with a staged file
      await page.evaluate(() => { const t = document.getElementById('tab-files'); if (t) t.click(); });
      await sleep(500);
      const input = await page.$('#fileInput');
      if (input) { await input.uploadFile('/tmp/dz-test.png'); await sleep(1200); }
      await report('composer-file');

      // pair modal (the real button carries the design's id pairBtn2)
      const opened = await page.evaluate(() => {
        const b = document.getElementById('pairBtn2') || document.getElementById('pairBtn');
        if (!b) return 'no button';
        b.click();
        const m = document.getElementById('pairModal');
        return m && !m.hidden ? 'open' : 'still hidden';
      });
      console.log('   pair modal:', opened);
      await sleep(1200);
      await report('pair-modal');
      await page.evaluate(() => { const c = document.querySelector('#pairModal [data-close], #pairModal .modal-close, #pairModal button'); if (c) c.click(); });
      await page.keyboard.press('Escape');
      await sleep(500);

      // theme switch — the light palette has its own contrast/overlap risks
      await page.evaluate(() => { const t = document.getElementById('theme-toggle-btn'); if (t) t.click(); });
      await sleep(1200);
      await report('theme-switched');
    }
    await ctx.close();
  }
  await browser.close();
  console.log(problems ? '\nTOTAL ISSUES: ' + problems : '\nNO ISSUES FOUND');
})();
