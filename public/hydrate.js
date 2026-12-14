/**
 * hydrate.js — attaches the live app to the supplied design markup, from the outside.
 *
 * The page keeps the design's own HTML exactly as written (their ids: #tab-text, #panel-text,
 * #theme-toggle-btn, #peer-halo, #active-beam, #miniBeam, #composer-input, #composer-target-label,
 * #note-text, #copy-note-btn ...). This file adds the ids/logic the engine needs, then app.js
 * runs unchanged. Nothing here changes the look: it only names elements.
 */
(function () {
  'use strict';
  var byText = function (sel, re) {
    var list = Array.prototype.slice.call(document.querySelectorAll(sel));
    for (var i = 0; i < list.length; i++) if (re.test(list[i].textContent || '')) return list[i];
    return null;
  };
  var set = function (el, id) { if (el && !document.getElementById(id)) el.id = id; return el; };

  /* ---------------- the shell the engine expects ---------------- */
  var shell = document.querySelector('div.relative.z-10.w-full.max-w-\\[1280px\\]')
    || document.querySelector('.relative.z-10');
  set(shell, 'appShell');
  set(document.querySelector('aside[aria-label="Room and devices"]'), 'roomRail');
  set(document.querySelector('main'), 'workspace');

  /* status pill + brand row */
  var online = document.querySelector('#roomRail span[role="status"], aside span[role="status"]') || byText('aside span', /^\s*online\s*$/i);
  if (!online) {
    // the pill text may already have been replaced; fall back to the badge-dot component
    online = document.querySelector('aside [data-component-id="badge-dot"]');
  }
  set(online, 'statusPill');
  if (online) {
    var txt = online.querySelector('span[data-design-text-token="label-sm"]') || online.lastElementChild;
    set(txt, 'statusText');
    if (txt && !txt.textContent.trim()) txt.textContent = 'online';
  }
  /* the engine also wants a dot, an E2E chip and a few hidden hosts */
  if (!document.getElementById('statusDot')) {
    var dot = document.createElement('span');
    dot.id = 'statusDot';
    dot.hidden = true;
    if (online) online.insertBefore(dot, online.firstChild); else document.body.appendChild(dot);
  }

  /* orbit header: the right-hand label */
  var orbitWrap = document.querySelector('.rounded-lg.bg-light-surface-container-lowest, .rounded-lg');
  var nodesLabel = document.getElementById('orbitState')
    || byText('span', /^\s*(\d+\s*(NEARBY|PEERS)|SCANNING|\d+ms)\s*$/i);
  set(nodesLabel, 'peerHint');

  /* orbit stage + the self node */
  var stage = document.querySelector('.relative.w-\\[360px\\].h-\\[230px\\]')
    || document.querySelector('[data-stitch-vh] .relative[class*="w-[360px]"]')
    || document.querySelector('aside .relative[class*="w-[360px]"]');
  set(stage, 'stage');
  var meWrap = null;
  var meNameSpan = byText('span.whitespace-nowrap', /^\s*(Cedar Hawk)\s*$/);
  if (meNameSpan) {
    set(meNameSpan, 'meName');
    meWrap = meNameSpan.parentElement;
    set(meWrap, 'me');
    var plate = meWrap.querySelector('div');
    set(plate, 'meAvatar');
    // rename affordance, in the design's own label style
    if (!document.getElementById('renameBtn')) {
      var rn = document.createElement('button');
      rn.id = 'renameBtn';
      rn.type = 'button';
      rn.textContent = 'Rename';
      rn.className = 'absolute top-full left-1/2 -translate-x-1/2 mt-6 px-2 py-0.5 rounded-full '
        + 'bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant '
        + 'dark:border-dark-outline-variant font-label text-[10px] leading-[14px] '
        + 'text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap';
      meWrap.appendChild(rn);
    }
  }
  /* the design ships three placeholder peers; the live layer replaces them */
  if (stage) {
    Array.prototype.slice.call(stage.children).forEach(function (child) {
      if (child.id === 'me' || child.id === 'links' || child.tagName.toLowerCase() === 'svg') return;
      if (child.classList && child.classList.contains('absolute')) child.remove();
    });
  }
  /* the peer layer lives inside the stage, over the sample nodes */
  if (stage && !document.getElementById('peers')) {
    var layer = document.createElement('div');
    layer.id = 'peers';
    layer.setAttribute('aria-live', 'polite');
    stage.appendChild(layer);
  }
  if (stage && !document.getElementById('links')) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'links';
    svg.setAttribute('class', 'absolute inset-0 w-full h-full pointer-events-none');
    svg.setAttribute('aria-hidden', 'true');
    stage.insertBefore(svg, stage.firstChild);
  }
  ['emptyStage', 'statusDot', 'orbitHint', 'connBar'].forEach(function (id) {
    if (!document.getElementById(id)) {
      var d = document.createElement('div');
      d.id = id;
      d.hidden = true;
      if (id === 'connBar') d.innerHTML = '<span class="pip"></span><span id="connBarText"></span>';
      document.body.appendChild(d);
    }
  });

  /* E2E badge — the design has no such chip, so it stays out of the way until encryption is on */
  if (!document.getElementById('e2eBadge')) {
    var b = document.createElement('span');
    b.id = 'e2eBadge';
    b.hidden = true;
    b.className = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full '
      + 'bg-light-success-container dark:bg-dark-success-container '
      + 'text-light-on-success-container dark:text-dark-on-success-container font-label text-label-sm';
    b.innerHTML = '<span class="material-symbols-outlined text-[13px]" aria-hidden="true">lock</span>'
      + '<span data-design-text-token="label-sm">E2E</span>';
    // parked hidden: app.js moves it beside a live conversation (never into the brand row)
    b.style.display = 'none';
    if (online && online.parentElement) online.parentElement.appendChild(b);
  }

  /* ---------------- access-consent prompt ----------------
     The supplied "Access Consent" screen, used as the prompt itself: access request eyebrow,
     "Allow <device> to connect?", the "Nothing sends before approval" panel, Decline and
     Approve access. The old modal chrome is removed, not restyled. */
  var oldReq = document.getElementById('reqModal');
  if (oldReq && !document.getElementById('consent-overlay')) {
    var overlay = document.createElement('div');
    overlay.id = 'consent-overlay';
    overlay.className = 'fixed inset-0 z-50 flex items-center justify-center p-gutter-lg '
      + 'bg-black/60 backdrop-blur-[2px]';
    overlay.hidden = true;
    overlay.innerHTML = ''
      + '<div role="dialog" aria-modal="true" aria-labelledby="consent-title" '
      + 'class="w-full max-w-[420px] rounded-xl bg-light-surface-container-low '
      + 'dark:bg-dark-surface-container-low border border-light-outline-variant '
      + 'dark:border-dark-outline-variant p-gutter-xl flex flex-col gap-gutter-lg shadow-2xl">'
      + '  <div class="flex items-start justify-between gap-gutter-md">'
      + '    <div class="flex items-center gap-gutter-md">'
      + '      <div id="reqAvatar" class="w-11 h-11 rounded-full bg-light-primary-tint '
      + 'dark:bg-dark-primary-tint border-2 border-light-primary-container '
      + 'dark:border-dark-primary-container flex items-center justify-center shrink-0">'
      + '        <span class="material-symbols-outlined text-[20px] text-light-primary '
      + 'dark:text-dark-primary" aria-hidden="true">smartphone</span>'
      + '      </div>'
      + '      <div class="flex flex-col">'
      + '        <span class="font-mono text-mono-xs uppercase tracking-wider text-light-primary '
      + 'dark:text-dark-primary" data-design-text-token="mono-xs">Access request</span>'
      + '        <h2 id="consent-title" class="font-headline text-title-md text-light-on-surface '
      + 'dark:text-dark-on-surface" data-design-text-token="title-md">Allow '
      + '<span id="reqName">this device</span> to connect?</h2>'
      + '      </div>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rounded-lg bg-light-surface-container dark:bg-dark-surface-container '
      + 'border border-light-outline-variant dark:border-dark-outline-variant p-gutter-md '
      + 'flex flex-col gap-2.5">'
      + '    <div class="flex items-center gap-2 text-light-on-surface dark:text-dark-on-surface">'
      + '      <span class="material-symbols-outlined text-[16px] text-light-warning '
      + 'dark:text-dark-warning shrink-0" aria-hidden="true">shield_lock</span>'
      + '      <span class="font-title text-title-sm" data-design-text-token="title-sm">'
      + 'Nothing sends before approval</span>'
      + '    </div>'
      + '    <p id="reqKind" class="font-body text-body-sm text-light-on-surface-variant '
      + 'dark:text-dark-on-surface-variant" data-design-text-token="body-sm">'
      + 'This device wants to open an encrypted session with you.</p>'
      + '    <div id="reqCodeRow" class="flex items-center justify-between pt-2 border-t '
      + 'border-light-outline-variant/60 dark:border-dark-outline-variant/60" hidden>'
      + '      <span class="font-mono text-mono-xs text-light-outline dark:text-dark-outline" '
      + 'data-design-text-token="mono-xs">SESSION CODE</span>'
      + '      <span id="reqCode" class="font-mono text-mono-sm text-light-on-surface '
      + 'dark:text-dark-on-surface tracking-widest" data-design-text-token="mono-sm"></span>'
      + '    </div>'
      + '  </div>'
      + '  <div class="flex items-center justify-end gap-gutter-sm">'
      + '    <button id="reqDeny" type="button" class="px-4 py-2.5 rounded-md '
      + 'bg-light-surface-container dark:bg-dark-surface-container border '
      + 'border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface '
      + 'dark:text-dark-on-surface font-label text-label-md transition-colors '
      + 'duration-state-change ease-state-change hover:border-light-outline '
      + 'dark:hover:border-dark-outline"><span data-design-text-token="label-md">Decline</span>'
      + '</button>'
      + '    <button id="reqAllow" type="button" class="inline-flex items-center justify-center '
      + 'gap-1.5 px-5 py-2.5 rounded-md bg-light-primary-container dark:bg-dark-primary-container '
      + 'text-light-on-primary-container dark:text-dark-on-primary-container font-label '
      + 'text-label-md transition-colors duration-state-change ease-state-change '
      + 'hover:bg-light-primary dark:hover:bg-dark-primary dark:hover:text-dark-on-primary">'
      + '<span class="material-symbols-outlined text-[16px]" aria-hidden="true">check</span>'
      + '<span data-design-text-token="label-md">Approve access</span></button>'
      + '  </div>'
      + '</div>';
    if (document.body) document.body.appendChild(overlay);
    else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(overlay); });
    oldReq.remove();
  }

  /* The centre node carries the design's placeholder name (Cedar Hawk) and its Rename chip.
     With the sample peers gone those would be a made-up device, so the name is the app's own
     and Rename is hidden until there is a real device; the design's pill markup stays. */
  var meName = document.getElementById('meName');
  if (meName) {
    var rename = byText('button, span, a', /^\s*Rename\s*$/i);
    if (rename && rename.parentElement === meName.parentElement) rename.style.display = 'none';
  }

  /* The orbit foot has two cells in the design: "P2P · ENCRYPTED" on the left and the
     nearby count ("3 NEARBY") on the right. Name each cell for what it is, so the count
     is never overwritten by the mode word (the app used to paint both into one span and
     ended up printing "P2P · ENCRYPTED" twice). */
  var footRow = null;
  var spans = document.querySelectorAll('aside span');
  for (var si = 0; si < spans.length && !footRow; si++) {
    if (/^P2P · ENCRYPTED$/i.test((spans[si].textContent || '').trim())) footRow = spans[si].parentElement;
  }
  if (footRow) {
    var cells = footRow.children;
    if (cells[0] && !document.getElementById('orbitMode')) { cells[0].id = 'orbitMode'; }
    if (cells[cells.length - 1] && cells.length > 1 && !document.getElementById('orbitNearby')) {
      cells[cells.length - 1].id = 'orbitNearby';
    }
    if (cells.length === 1) {
      /* only one cell available: keep the mode and add the design's count cell beside it */
      cells[0].id = 'orbitMode';
      var count = document.createElement('span');
      count.id = 'orbitNearby';
      count.className = cells[0].className;
      count.textContent = '3 NEARBY';
      footRow.appendChild(count);
    }
  }

  /* roster */
  var rosterHead = byText('span', /^devices in room$/i);
  var rosterBox = null;
  if (rosterHead) {
    var headRow = rosterHead.parentElement;
    var count = headRow ? headRow.querySelector('span:last-child') : null;
    set(count, 'rosterCount');
    rosterBox = document.createElement('div');
    rosterBox.id = 'roster';
    rosterBox.className = 'flex flex-col gap-gutter-sm';
    rosterBox.setAttribute('aria-live', 'polite');
    headRow.parentElement.insertBefore(rosterBox, headRow.nextSibling);
    // remove the design's placeholder rows (they are siblings after the live list now)
    Array.prototype.slice.call(headRow.parentElement.children).forEach(function (el) {
      if (el === headRow || el === rosterBox) return;
      if (el.tagName === 'BUTTON') el.remove();
    });
  }

  /* bottom rail: self name, link button, theme toggle */
  var selfRow = byText('span.font-title', /^Cedar Hawk$/);
  set(selfRow, 'selfName');
  var linkBtns = Array.prototype.slice.call(document.querySelectorAll('button')).filter(function (b) {
    return /link a device/i.test(b.textContent || '');
  });
  linkBtns.forEach(function (b, i) { if (i === 0) set(b, 'pairBtn2'); if (i === 1) set(b, 'pairBtn'); });
  set(document.getElementById('peer-code-input'), 'joinInput');
  var themeBtn = document.getElementById('theme-toggle-btn');
  set(themeBtn, 'themeBtn');
  set(document.getElementById('theme-toggle-icon'), 'themeIcon');
  set(document.getElementById('theme-toggle-label'), 'themeLabel');

  /* ---------------- workspace header ---------------- */
  var header = document.querySelector('main > header') || document.querySelector('header');
  set(header, 'wsHeader');
  /* the ACTIVITY pill and the divider are desktop furniture; the supplied mobile chat header
     is a single title row, so on phones they are hidden by CSS */
  if (header) {
    var act = header.querySelector('[data-design-text-token="label-sm"]');
    if (act && /^\s*ACTIVITY\s*$/i.test(act.textContent)) {
      set(act.parentElement, 'activityChip');
    }
    var divider = header.querySelector('.border-b');
    if (divider) divider.style.setProperty('--dz-divider', '1');
  }
  var h2 = header ? header.querySelector('h2') : null;
  set(h2, 'targetName');
  if (h2) {
    /* The design's mobile chat header is one line: back, device icon, name + "Direct Mesh",
       and the ACTIVITY count at the right — the WEBRTC · E2EE · READY meta line is desktop
       only. Keep the meta <p> (the app writes to it) and hide it on phones in CSS. */
    h2.parentElement.classList.add('dz-ws-title-wrap');
    var stateSpan = byText('span', /·\s*Direct Mesh/i) || (header ? header.querySelector('span.text-light-success') : null);
    if (!stateSpan) {
      stateSpan = document.createElement('span');
      stateSpan.className = 'font-body text-body-sm text-light-success dark:text-dark-success';
      stateSpan.setAttribute('data-design-text-token', 'body-sm');
      h2.parentElement.appendChild(stateSpan);
    }
    set(stateSpan, 'targetState');
    // put title + state on the same row (the design's `flex items-center gap-gutter-sm`),
    // with the meta line underneath — no wrapping onto a third line
    if (stateSpan.parentElement === h2.parentElement && !h2.dataset.titleRow) {
      h2.dataset.titleRow = '1';
      var row = document.createElement('div');
      row.className = 'flex items-center gap-gutter-sm min-w-0 dz-title-row';
      h2.parentElement.insertBefore(row, h2);
      row.appendChild(h2);
      row.appendChild(stateSpan);
      row.style.flexWrap = 'nowrap';
      h2.style.whiteSpace = 'nowrap';
      h2.style.overflow = 'hidden';
      h2.style.textOverflow = 'ellipsis';
      stateSpan.style.whiteSpace = 'nowrap';
    }
    var meta = header.querySelector('p.font-mono');
    set(meta, 'targetMeta');
    var avatar = header.querySelector('.w-10.h-10');
    set(avatar, 'targetAvatar');
    // the design's header avatar is a neutral surface-container chip holding a plain
    // on-surface glyph. It was repainted primary (indigo circle + blue icon), a colour the
    // supplied screen never shows in that spot.
    if (avatar) avatar.innerHTML = '<span class="material-symbols-outlined text-[20px] '
      + 'text-light-on-surface-variant dark:text-dark-on-surface-variant" aria-hidden="true" '
      + 'id="targetAvatarIcon">devices</span>';
    if (!document.getElementById('backBtn')) {
      var back = document.createElement('button');
      back.id = 'backBtn';
      back.type = 'button';
      back.setAttribute('aria-label', 'Back to room');
      back.className = 'lg:hidden inline-flex items-center justify-center w-9 h-9 rounded-full '
        + 'bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant '
        + 'dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface shrink-0';
      back.innerHTML = '<span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>';
      header.firstElementChild.insertBefore(back, header.firstElementChild.firstChild);
    }
  }
  var activity = byText('span', /^\s*ACTIVITY\s*$/i);
  if (activity && activity.parentElement) {
    var pill = activity.parentElement.querySelector('span:last-child');
    set(pill, 'streamCount');
  }

  /* stream + empty state: the five sample bubbles come out, the live stream goes in */
  var sample = document.querySelector('main section[aria-label="Transfer activity"]') || document.querySelector('main section[aria-label="No device selected"]');
  if (sample && !document.getElementById('stream')) {
    sample.innerHTML = '';
    sample.id = 'streamSection';
    sample.setAttribute('data-dz-stream', '1');
    sample.hidden = false;
    var stream = document.createElement('div');
    stream.id = 'stream';
    // the design's stream is a column of bubbles that hug the left edge (self-start) or the
    // right edge (self-end). The section's own empty-state rule centres its children, and that
    // centring was leaking into the bubbles, so the stream is pinned to flex-start itself.
    stream.className = 'flex flex-col gap-3.5 items-stretch';
    stream.style.alignItems = 'stretch';
    stream.style.textAlign = 'left';
    sample.appendChild(stream);
    /* the empty state, in the design's own words and classes */
    var empty = document.createElement('section');
    empty.id = 'wsEmpty';
    empty.setAttribute('aria-label', 'No device selected');
    empty.className = 'flex-1 flex flex-col items-center justify-center text-center px-gutter-lg '
      + 'py-gutter-xl gap-gutter-md';
    empty.innerHTML = ''
      + '<div class="w-14 h-14 rounded-full bg-light-surface-container dark:bg-dark-surface-container '
      + 'border border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-center">'
      + '<span class="material-symbols-outlined text-[24px] text-light-on-surface-variant '
      + 'dark:text-dark-on-surface-variant" aria-hidden="true">radar</span></div>'
      + '<div class="flex flex-col gap-1.5 max-w-[360px]">'
      + '<h3 class="font-headline text-title-md text-light-on-surface dark:text-dark-on-surface" '
      + 'data-design-text-token="title-md">Choose a device to share with</h3>'
      + '<p class="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant '
      + 'text-pretty" data-design-text-token="body-md">Pick a nearby peer from the room list, '
      + 'or pair across networks with a code.</p></div>'
      + '<button id="emptyLinkBtn" type="button" class="inline-flex items-center gap-2 px-4 py-2 rounded-md '
      + 'bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant '
      + 'dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface font-label '
      + 'text-label-md transition-colors duration-state-change ease-state-change hover:border-light-primary '
      + 'dark:hover:border-dark-primary"><span class="material-symbols-outlined text-[16px] '
      + 'text-light-primary dark:text-dark-primary" aria-hidden="true">qr_code_2</span>'
      + '<span data-design-text-token="label-md">Link a device</span></button>';
    sample.parentElement.insertBefore(empty, sample.nextSibling);
  }


/* The supplied "No device selected" screen has the RESTING composer (disabled pills, no Files
   panel, no input id). The same design ships a live composer in desktop_chat; swap its inner
   markup in so the screen can actually send, using the design's own class strings. */
var LIVE_COMPOSER = ''
  + '<div class="flex items-center justify-between">'
  + '  <div class="inline-flex items-center p-0.5 rounded-full bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant" role="tablist" aria-label="Transfer mode">'
  + '    <button id="tab-text" data-tab="text" type="button" role="tab" aria-selected="true" class="px-4 py-1.5 rounded-full bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container font-label text-label-md transition-colors duration-state-change ease-state-change"><span data-design-text-token="label-md">Text &amp; links</span></button>'
  + '    <button id="tab-files" data-tab="files" type="button" role="tab" aria-selected="false" class="px-4 py-1.5 rounded-full text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface font-label text-label-md transition-colors duration-state-change ease-state-change"><span data-design-text-token="label-md">Files</span></button>'
  + '  </div>'
  + '  <span id="sendHint" class="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant" data-design-text-token="body-sm">Select a device first</span>'
  + '</div>'
  + '<div class="flex items-stretch gap-2.5">'
  + '  <div id="panel-text" data-pane="text" role="tabpanel" aria-labelledby="tab-text" class="flex-1 min-w-0 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest px-3.5 py-2.5 flex items-center">'
  + '    <input id="textInput" type="text" aria-label="Message or link to send" placeholder="Message, note or link…" data-ph="peer" class="w-full bg-transparent border-0 p-0 text-light-on-surface dark:text-dark-on-surface placeholder:text-light-outline dark:placeholder:text-dark-outline font-body text-body-md focus:ring-0">'
  + '  </div>'
  + '  <div id="panel-files" data-pane="files" role="tabpanel" aria-labelledby="tab-files" class="hidden flex-1 min-w-0 rounded-md border border-dashed border-light-outline dark:border-dark-outline bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest px-3.5 py-2.5 flex items-center gap-2.5 cursor-pointer hover:border-light-primary-container dark:hover:border-dark-primary-container transition-colors duration-state-change ease-state-change">'
  + '    <span class="material-symbols-outlined text-[18px] text-light-primary dark:text-dark-primary shrink-0" aria-hidden="true">upload</span>'
  + '    <span id="fileCount" class="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant truncate" data-design-text-token="body-md">Drop files, or click to browse…</span>'
  + '    <input type="file" id="fileInput" multiple hidden>'
  + '  </div>'
  + '  <button id="sendBtn" data-component-id="button-primary" data-component-type="button" data-component-variant="primary" type="button" class="shrink-0 inline-flex items-center justify-center gap-1.5 px-6 py-2.5 rounded-md bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container font-label text-label-lg transition-colors duration-state-change ease-state-change hover:bg-light-primary dark:hover:bg-dark-primary dark:hover:text-dark-on-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-light-primary dark:focus-visible:ring-dark-primary"><span data-design-text-token="label-lg">Send</span></button>'
  + '</div>'
  + '<p id="composerFoot" class="font-mono text-mono-xs text-light-outline dark:text-dark-outline"><span id="textLen">0</span> characters · links are detected automatically</p>';

  /* ---------------- composer ---------------- */
  var composer = document.querySelector('main section[aria-label="Transfer composer"]');
  set(composer, 'composer');
  ['#mobile-room-view', '#mobile-chat-view'].forEach(function (sel) {
    var n = document.querySelector(sel);
    if (n) n.classList.add('dz-col-host');
  });
  if (composer && !document.getElementById('panel-files')) {
    composer.innerHTML = LIVE_COMPOSER;
    composer.classList.remove('opacity-60');
  }
  var textTab = document.getElementById('tab-text');
  var filesTab = document.getElementById('tab-files');
  if (textTab) textTab.dataset.tab = 'text';
  if (filesTab) filesTab.dataset.tab = 'files';
  var paneText = document.getElementById('panel-text') || document.getElementById('pair-panel-qr');
  var paneFiles = document.getElementById('panel-files');
  if (paneText) paneText.dataset.pane = 'text';
  if (paneFiles) paneFiles.dataset.pane = 'files';
  var input = document.querySelector('#panel-text input') || document.querySelector('main input[type="text"]');
  set(input, 'textInput');
  var send = composer ? (composer.querySelector('button.shrink-0:last-of-type') || composer.querySelector('button:last-of-type')) : null;
  set(send, 'sendBtn');
  var hint = byText('span', /^(Ready for|Add a file|Select a device)/i);
  set(hint, 'sendHint');

  /* file drop bar: make it a real control */
  if (!paneFiles) {
    // the Files panel is the dashed drop bar inside the composer
    var bars = document.querySelectorAll('main .border-dashed');
    paneFiles = bars.length ? bars[bars.length - 1] : null;
    if (paneFiles && !paneFiles.id) paneFiles.id = 'panel-files';
    if (paneFiles) paneFiles.dataset.pane = 'files';
  }
  if (paneFiles) {
    var drop = paneFiles.querySelector('div') || paneFiles;
    set(paneFiles, 'dropzone');
    drop.setAttribute('role', 'button');
    drop.tabIndex = 0;
    var fileLabel = paneFiles.querySelector('span.font-body');
    set(fileLabel, 'fileCount');
    if (fileLabel) fileLabel.dataset.ph = 'peer';
    if (!document.getElementById('fileInput')) {
      var fi = document.createElement('input');
      fi.type = 'file';
      fi.id = 'fileInput';
      fi.multiple = true;
      fi.hidden = true;
      paneFiles.appendChild(fi);
    }
  }

  /* hosts for the small bits the engine writes into */
  ['linkChips', 'fileChips', 'textLen', 'composerFoot'].forEach(function (id) {
    if (!document.getElementById(id)) {
      var n = document.createElement('span');
      n.id = id;
      n.hidden = true;
      if (composer) composer.appendChild(n); else document.body.appendChild(n);
    }
  });
})();
