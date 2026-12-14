/*!
 * edit-widget.js — a drop-in "edit this page" widget for any website.
 * One file. No build step, no dependencies. Injects its own styles in a shadow root,
 * so it cannot clash with your CSS.
 *
 * Install:    <script src="edit-widget.js" defer></script>
 * Configure:  <script>window.EDIT_WIDGET = { endpoint: '/__edit' };</script> before it.
 *
 * What it gives you
 *   - a floating "Edit this page" button (bottom right) with a queue badge
 *   - a panel to write a request in plain words
 *   - screenshots by drag, paste (Cmd/Ctrl+V) or file picker, each removable with x
 *   - "Point at element": hover the page, click the thing you mean, and the exact
 *     CSS selector + text is attached to the request
 *   - live agent status and notes inside the panel (notes can carry tappable options)
 *   - automatic reload when the site's build stamp changes (no manual refresh)
 *
 * It talks to four endpoints (edit-server.py in this kit implements them):
 *   POST {endpoint}         {text, shots:[{name,dataUrl}], element, url, viewport}
 *   GET  {statusEndpoint}   {count, items:[{id,text,handled,at}]}
 *   GET  {notesEndpoint}    {items:[{id,text,kind,options,resolved,at}]}
 *   GET  {agentEndpoint}    {status, message, at, build}
 */
(function () {
  'use strict';
  var cfg = Object.assign({
    endpoint: '/__edit',
    statusEndpoint: '/__edit/status',
    notesEndpoint: '/__notes',
    agentEndpoint: '/__agent',
    label: 'Edit this page',
    panelTitle: 'Edit request',
    placeholder: 'e.g. make the trending cards bigger, and drop the price from the card',
    accent: '#a38238',
    ink: '#171b1a',
    paper: '#ffffff',
    cream: '#f6f4ee',
    pollMs: 5000,
    maxShots: 6,
    maxShotBytes: 6291456,
    allowPicking: true,
    allowScreenshots: true,
    rememberOpen: true,
    onSend: null
  }, window.EDIT_WIDGET || {});

  if (window.__editWidgetLoaded) return;
  window.__editWidgetLoaded = true;

  var HOST = document.createElement('div');
  HOST.id = 'edit-widget-host';
  HOST.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483000';
  var root = HOST.attachShadow({ mode: 'open' });

  var CSS = [
    ':host{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483000}',
    ':host > *{pointer-events:auto}',
    '*{box-sizing:border-box;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif}',
    '.launch{position:fixed;right:18px;top:14px;z-index:2147483001;display:flex;align-items:center;gap:8px;background:' + cfg.ink + ';',
    'color:#f2efe6;border:1px solid #3a3f3c;font-size:12px;font-weight:600;letter-spacing:.02em;padding:12px 15px;',
    'border-radius:26px;cursor:pointer;box-shadow:0 8px 24px rgba(10,14,12,.28)}',
    '.launch:hover{background:#242927}',
    '.launch .dot{width:8px;height:8px;border-radius:50%;background:' + cfg.accent + '}',
    '.launch.has-queue .dot{background:#6fbf73}',
    '.launch b.badge{display:none;min-width:16px;height:16px;border-radius:9px;background:' + cfg.accent + ';color:#171b1a;',
    'font-size:10px;line-height:16px;text-align:center;padding:0 4px}',
    '.launch.has-queue b.badge{display:block}',
    // docked to the TOP-RIGHT corner, under the launcher — never over the middle of the app
    '.panel{position:fixed;right:14px;top:14px;left:auto;transform:none;z-index:2147483002;width:420px;max-width:calc(100vw - 24px);',
    'max-height:min(calc(100vh - 28px),calc(100dvh - 28px));',
    'display:none;flex-direction:column;background:' + cfg.paper + ';color:#1d211f;border:1px solid #e2e0d8;border-radius:10px;',
    'box-shadow:0 24px 60px rgba(12,16,14,.3);overflow:hidden}',
    '.panel.open{display:flex}',
    '@media (max-width:560px){',
    // On a phone the composer lives at the bottom of the screen. The launcher used to sit
    // exactly on top of the Send button, which is both ugly and unclickable. Shrink it to a
    // round dot parked just above the dock instead.
    '  .launch{right:10px;top:10px;width:40px;height:40px;opacity:.94;',
    '    padding:0;justify-content:center;border-radius:50%;box-shadow:0 8px 22px rgba(10,14,12,.4)}',
    '  .launch span{display:none}',
    '  .launch b.badge{position:absolute;top:-2px;right:-2px;margin:0}',
    '  .panel{left:0;right:0;top:auto;bottom:0;transform:none;width:auto;max-width:none;',
    '    border-radius:16px 16px 0 0;max-height:86vh;max-height:86dvh}',
    '  .panel header{padding:13px 14px}',
    '  .panel header button{font-size:22px;min-width:38px;min-height:38px}',
    '  .body{padding:10px 12px calc(14px + env(safe-area-inset-bottom))}',
    '  textarea{min-height:70px}',
    '}',
    /* the header must never scroll away — on a phone it was leaving no way to close */
    '.panel header{position:sticky;top:0;z-index:2;display:flex;align-items:center;justify-content:space-between;',
    'background:' + cfg.ink + ';color:#f6f4ee;flex:0 0 auto;',
    'padding:11px 13px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase}',
    '.panel header button{background:none;border:0;color:#f6f4ee;font-size:20px;line-height:1;cursor:pointer;',
    'padding:6px 8px;margin:-6px -4px -6px 0;min-width:34px;min-height:34px}',
    '.body{padding:12px 13px;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;flex:1 1 auto;min-height:0}',
    '.agent{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:7px;background:' + cfg.cream + ';',
    'font-size:11px;color:#4c554f;margin-bottom:10px}',
    '.agent i{width:7px;height:7px;border-radius:50%;background:#7fbb84;flex:0 0 auto}',
    '.agent.working i{background:' + cfg.accent + '}',
    '.agent.done i{background:#4a8fd6}',
    '.hint{margin:0 0 8px;font-size:11px;line-height:1.5;color:#7d8a80}',
    'textarea{width:100%;min-height:92px;resize:vertical;padding:10px;border:1px solid #dedbd1;border-radius:7px;',
    'font-size:12px;line-height:1.5;color:#1d211f;background:#fff;outline:none}',
    'textarea.drop-hot{border-color:' + cfg.accent + ';background:#f2fff8;box-shadow:0 0 0 3px rgba(60,190,140,.18)}',
    'textarea:focus{border-color:' + cfg.accent + ';box-shadow:0 0 0 2px rgba(163,130,56,.18)}',
    '.drop{margin-top:8px;padding:14px 10px;border:1px dashed #d6d2c6;border-radius:7px;text-align:center;',
    'font-size:11px;color:#9a958a;cursor:pointer}',
    '.drop.hot{border-color:' + cfg.accent + ';background:rgba(163,130,56,.06);color:#7a5f1f}',
    '.shots{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}',
    '.shots figure{position:relative;margin:0;width:64px;height:64px;border-radius:6px;overflow:hidden;border:1px solid #e2e0d8}',
    '.shots img{width:100%;height:100%;object-fit:cover;display:block}',
    '.shots button{position:absolute;top:1px;right:1px;width:16px;height:16px;border-radius:50%;border:0;cursor:pointer;',
    'background:rgba(20,24,21,.78);color:#fff;font-size:11px;line-height:16px;padding:0}',
    '.target{margin-top:8px;font-size:11px;color:#55605a;background:#fbfaf6;border:1px solid #eae8e0;border-radius:7px;',
    'padding:7px 9px;display:none}',
    '.target.show{display:block}',
    '.target code{font-family:ui-monospace,monospace;font-size:10px;color:#1d211f;word-break:break-all}',
    '.target button{margin-left:6px;background:none;border:0;color:' + cfg.accent + ';font-size:10px;cursor:pointer;',
    'text-decoration:underline}',
    '.row{display:flex;gap:8px;margin-top:10px}',
    '.row button{flex:1;padding:10px 12px;border-radius:7px;font-size:11px;font-weight:700;cursor:pointer;',
    'border:1px solid #dcd9cf;background:#fff;color:#242927}',
    '.row button.primary{background:' + cfg.ink + ';color:#f6f4ee;border-color:' + cfg.ink + '}',
    '.row button:disabled{opacity:.5;cursor:default}',
    '.log{margin-top:14px;border-top:1px solid #efeee8;padding-top:10px;font-size:11px;color:#7d8a80}',
    '.log b{display:block;color:#3f4a44;font-size:10px;letter-spacing:.08em;text-transform:uppercase;margin-bottom:6px}',
    '.log ul{list-style:none;margin:0;padding:0;max-height:130px;overflow-y:auto}',
    '.log li{padding:5px 0;border-bottom:1px solid #f4f3ee;line-height:1.45}',
    '.log li em{font-style:normal;color:#a8a396;font-size:10px;display:block}',
    '.opts{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}',
    '.opts button{font-size:10px;padding:5px 8px;border-radius:20px;border:1px solid #dcd9cf;background:#fff;color:#3f4a44;cursor:pointer}',
    '.opts button:hover{border-color:' + cfg.accent + ';color:#7a5f1f}',
    '.toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(8px);opacity:0;pointer-events:none;',
    'background:' + cfg.ink + ';color:#f6f4ee;font-size:12px;padding:10px 15px;border-radius:22px;',
    'transition:opacity .18s,transform .18s;max-width:min(420px,90vw);text-align:center}',
    '.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}',
    '.pick-overlay{position:fixed;pointer-events:none;border:2px solid ' + cfg.accent + ';',
    'background:rgba(163,130,56,.12);border-radius:3px;display:none}',
    '.picking .launch,.picking .panel{opacity:.35;pointer-events:none}',
    '.pick-tip{position:fixed;left:50%;top:14px;transform:translateX(-50%);background:' + cfg.ink + ';color:#f6f4ee;',
    'font-size:11px;padding:8px 13px;border-radius:20px;display:none;max-width:90vw;text-align:center}',
    '.picking .pick-tip{display:block}',
    '.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}'
  ].join('');

  var HTML = '' +
  '<button class="launch" id="launch" type="button"><i class="dot"></i><span></span><b class="badge"></b></button>' +
  '<section class="panel" id="panel" aria-live="polite">' +
    '<header><span></span><button type="button" id="close" aria-label="Close">\u00d7</button></header>' +
    '<div class="body">' +
      '<div class="agent" id="agent"><i></i><span>connecting to the agent\u2026</span></div>' +
      '<p class="hint">Say what should change, in your own words. Add a screenshot by dragging it in, pasting, or clicking the box.</p>' +
      '<textarea id="text" aria-label="Your edit request"></textarea>' +
      '<div class="drop" id="drop">Drop a screenshot here \u00b7 paste with Cmd/Ctrl+V \u00b7 or click</div>' +
      '<input type="file" id="file" accept="image/*" multiple class="sr">' +
      '<div class="shots" id="shots"></div>' +
      '<div class="target" id="target"></div>' +
      '<div class="row">' +
        '<button type="button" id="pick">Point at element</button>' +
        '<button type="button" class="primary" id="send">Send to agent</button>' +
      '</div>' +
      '<div class="log"><b>From the agent</b><ul id="notes"><li>nothing yet</li></ul></div>' +
      '<div class="log"><b>Your requests</b><ul id="log"><li>nothing sent yet</li></ul></div>' +
    '</div>' +
  '</section>' +
  '<div class="toast" id="toast"></div>' +
  '<div class="pick-overlay" id="pickOverlay"></div>' +
  '<div class="pick-tip" id="pickTip">Click the element you mean \u00b7 Esc to cancel</div>';

  var style = document.createElement('style');
  style.textContent = CSS;
  root.appendChild(style);
  var holder = document.createElement('div');
  holder.innerHTML = HTML;
  while (holder.firstChild) root.appendChild(holder.firstChild);
  document.body.appendChild(HOST);

  var $ = function (s) { return root.querySelector(s); };
  var launch = $('#launch'), panel = $('#panel'), textArea = $('#text'), drop = $('#drop'),
      fileInput = $('#file'), shotBox = $('#shots'), logList = $('#log'), notesList = $('#notes'),
      sendBtn = $('#send'), pickBtn = $('#pick'), targetBox = $('#target'), toast = $('#toast'),
      agentBox = $('#agent'), overlay = $('#pickOverlay');

  root.querySelector('.launch span').textContent = cfg.label;
  root.querySelector('.panel header span').textContent = cfg.panelTitle;
  textArea.placeholder = cfg.placeholder;

  var shots = [], picked = null, picking = false, sending = false, lastBuild = null;

  function say(msg) {
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(say._t);
    say._t = setTimeout(function () { toast.classList.remove('show'); }, 2800);
  }

  function escapeHTML(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------- open / close ---------- */
  function isOpen() { return panel.classList.contains('open'); }
  function open() {
    panel.classList.add('open');
    launch.style.display = 'none';
    if (cfg.rememberOpen) { try { sessionStorage.setItem('ew_open', '1'); } catch (e) {} }
    loadStatus(); loadNotes(); loadAgent();
  }
  function close() {
    panel.classList.remove('open');
    launch.style.display = '';
    try { sessionStorage.removeItem('ew_open'); } catch (e) {}
  }
  launch.addEventListener('click', open);
  $('#close').addEventListener('click', close);

  /* ---------- screenshots ---------- */
  function renderShots() {
    shotBox.innerHTML = '';
    shots.forEach(function (shot, i) {
      var fig = document.createElement('figure');
      var img = document.createElement('img');
      img.src = shot.dataUrl;
      img.alt = 'screenshot ' + (i + 1);
      var del = document.createElement('button');
      del.type = 'button';
      del.setAttribute('aria-label', 'Remove screenshot');
      del.textContent = '\u00d7';
      del.addEventListener('click', function () { shots.splice(i, 1); renderShots(); });
      fig.appendChild(img);
      fig.appendChild(del);
      shotBox.appendChild(fig);
    });
  }
  function addFiles(files) {
    Array.prototype.slice.call(files || []).forEach(function (file) {
      if (!file || !/^image\//.test(file.type)) return;
      if (!cfg.allowScreenshots) return;
      if (shots.length >= cfg.maxShots) { say('Up to ' + cfg.maxShots + ' screenshots per request'); return; }
      if (file.size > cfg.maxShotBytes) { say('That image is too large'); return; }
      var key = (file.name || '') + '|' + file.size + '|' + (file.lastModified || 0);
      if (shots.some(function (x) { return x.key === key; })) return;   // already queued
      var reader = new FileReader();
      reader.onload = function () {
        shots.push({ name: file.name || 'pasted.png', dataUrl: String(reader.result), key: key });
        renderShots();
      };
      reader.readAsDataURL(file);
    });
  }
  drop.addEventListener('click', function () { fileInput.click(); });
  fileInput.addEventListener('change', function () { addFiles(fileInput.files); fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach(function (t) {
    drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('hot'); });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('hot'); });
  });
  drop.addEventListener('drop', function (e) {
    // the panel below also listens for drops: without this the same image was queued twice
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('hot');
    addFiles(e.dataTransfer && e.dataTransfer.files);
  });

  /* the whole panel accepts a dropped screenshot, so the prompt box itself works too */
  var textEl = $('#text');
  [panel, textEl].forEach(function (zone) {
    if (!zone) return;
    ['dragenter', 'dragover'].forEach(function (t) {
      zone.addEventListener(t, function (e) {
        if (!isImageDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        textEl && textEl.classList.add('drop-hot');
      });
    });
    zone.addEventListener('dragleave', function (e) {
      if (!isImageDrag(e)) return;
      textEl && textEl.classList.remove('drop-hot');
    });
    zone.addEventListener('drop', function (e) {
      if (!isImageDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      textEl && textEl.classList.remove('drop-hot');
      addFiles(e.dataTransfer && e.dataTransfer.files);
    });
  });
  function isImageDrag(e) {
    var dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (var i = 0; i < dt.types.length; i++) if (dt.types[i] === 'Files') return true;
    }
    return false;
  }

  /* ---------- 2. Enter sends, Shift+Enter is a newline ---------- */
  if (textEl) {
    textEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      if (!sendBtn.disabled) send();
    });
  }
  document.addEventListener('paste', function (e) {
    if (!panel.classList.contains('open')) return;
    var items = (e.clipboardData && e.clipboardData.items) || [];
    var files = [];
    for (var i = 0; i < items.length; i++) if (items[i].kind === 'file') files.push(items[i].getAsFile());
    if (files.length) { addFiles(files); e.preventDefault(); }
  });

  /* ---------- point at element ---------- */
  function selectorPath(el) {
    if (!el || el.nodeType !== 1) return '';
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 6) {
      var part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(part + '#' + node.id); break; }
      if (node.className && typeof node.className === 'string') {
        var cls = node.className.trim().split(/\s+/).slice(0, 2).join('.');
        if (cls) part += '.' + cls;
      }
      var parent = node.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }
  function describe(el) {
    var r = el.getBoundingClientRect();
    var text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return {
      selector: selectorPath(el),
      tag: el.tagName.toLowerCase(),
      text: text,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
    };
  }
  function moveOverlay(e) {
    var el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === HOST || HOST.contains(el) || !document.body.contains(el)) return;
    var r = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = r.left + 'px';
    overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';
    overlay.__target = el;
  }
  function startPicking() {
    if (!cfg.allowPicking) return;
    picking = true;
    HOST.classList.add('picking');
    document.addEventListener('mousemove', moveOverlay, true);
    document.addEventListener('click', catchPick, true);
    document.addEventListener('keydown', escPick, true);
  }
  function stopPicking() {
    picking = false;
    HOST.classList.remove('picking');
    overlay.style.display = 'none';
    document.removeEventListener('mousemove', moveOverlay, true);
    document.removeEventListener('click', catchPick, true);
    document.removeEventListener('keydown', escPick, true);
  }
  function escPick(e) { if (e.key === 'Escape') { stopPicking(); say('Picking cancelled'); } }
  function catchPick(e) {
    if (!picking) return;
    var el = overlay.__target || e.target;
    e.preventDefault();
    e.stopPropagation();
    picked = describe(el);
    targetBox.classList.add('show');
    targetBox.innerHTML = '<b>Attached:</b> <code>' + escapeHTML(picked.selector) + '</code>' +
      (picked.text ? ' \u2014 "' + escapeHTML(picked.text.slice(0, 60)) + '"' : '') +
      ' <button type="button" id="clearTarget">remove</button>';
    targetBox.querySelector('#clearTarget').addEventListener('click', function () {
      picked = null;
      targetBox.classList.remove('show');
      targetBox.innerHTML = '';
    });
    stopPicking();
    say('Element attached to your request');
  }
  pickBtn.addEventListener('click', function () { picking ? stopPicking() : startPicking(); });

  /* ---------- send ---------- */
  function send() {
    if (sending) return;
    var text = textArea.value.trim();
    if (!text && !shots.length && !picked) { say('Write a note, or add a screenshot, first'); return; }
    sending = true;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending\u2026';
    var payload = {
      text: text,
      shots: shots,
      element: picked,
      url: location.href,
      viewport: { w: window.innerWidth, h: window.innerHeight }
    };
    if (typeof cfg.onSend === 'function') cfg.onSend(payload);
    fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Edit-Token': cfg.token || '' },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok) throw new Error((j && j.error) || 'the server refused it');
      /* the server reports which images it actually stored; if it stored fewer than we
         sent, say so instead of claiming the note went over complete */
      var stored = Array.isArray(j.shots) ? j.shots.length : 0;
      if (shots.length && stored < shots.length) {
        say('Sent, but ' + (shots.length - stored) + ' image(s) could not be stored \u2014 the text arrived');
      }
      shots = [];
      picked = null;
      renderShots();
      targetBox.classList.remove('show');
      targetBox.innerHTML = '';
      textArea.value = '';
      say('Sent \u2014 the agent has it');
      loadStatus(); loadNotes(); loadAgent();
    }).catch(function (err) {
      say('Could not send: ' + err.message);
    }).then(function () {
      sending = false;
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send to agent';
    });
  }
  sendBtn.addEventListener('click', send);
  textArea.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') send();
  });

  /* ---------- read the other side ---------- */
  function loadStatus() {
    fetch(cfg.statusEndpoint, { headers: { 'X-Edit-Token': cfg.token || '' }, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var items = (j && j.items) || [];
        var pending = 0;
        items.forEach(function (it) { if (!it.handled) pending++; });
        launch.classList.toggle('has-queue', pending > 0);
        var badge = root.querySelector('.badge');
        if (badge) badge.textContent = String(pending);
        if (!items.length) { logList.innerHTML = '<li>nothing sent yet</li>'; return; }
        logList.innerHTML = items.slice(-6).reverse().map(function (it) {
          return '<li><em>' + (it.handled ? '\u2713 handled' : '\u00b7 waiting') + (it.at ? ' \u00b7 ' + escapeHTML(it.at) : '') +
                 '</em>' + escapeHTML(String(it.text || '').slice(0, 160)) + '</li>';
        }).join('');
      }).catch(function () {});
  }
  function loadNotes() {
    fetch(cfg.notesEndpoint, { headers: { 'X-Edit-Token': cfg.token || '' }, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var items = ((j && j.items) || []).filter(function (n) { return !n.resolved; });
        if (!items.length) { notesList.innerHTML = '<li>nothing yet</li>'; return; }
        notesList.innerHTML = items.slice(-6).reverse().map(function (n) {
          var opts = (n.options && n.options.length)
            ? '<div class="opts">' + n.options.map(function (o) {
                return '<button type="button" data-reply="' + escapeHTML(o) + '">' + escapeHTML(o) + '</button>';
              }).join('') + '</div>'
            : '';
          return '<li><em>' + escapeHTML(String(n.kind || 'info')) + (n.at ? ' \u00b7 ' + escapeHTML(n.at) : '') + '</em>' +
                 escapeHTML(String(n.text || '')) + opts + '</li>';
        }).join('');
        Array.prototype.forEach.call(notesList.querySelectorAll('[data-reply]'), function (btn) {
          btn.addEventListener('click', function () {
            var v = btn.getAttribute('data-reply');
            textArea.value = textArea.value.trim() ? textArea.value + ' ' + v : v;
            textArea.focus();
          });
        });
      }).catch(function () {});
  }
  function loadAgent() {
    fetch(cfg.agentEndpoint, { headers: { 'X-Edit-Token': cfg.token || '' }, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j) return;
        agentBox.className = 'agent ' + (j.status || '');
        var fallback = {
          watching: 'Agent is listening',
          working: 'Agent is working on it',
          done: 'Agent finished',
          idle: 'Agent is idle'
        }[j.status] || 'Agent connected';
        agentBox.querySelector('span').textContent = (j.message || fallback) + (j.at ? ' \u00b7 ' + j.at : '');
        if (j.build) {
          if (lastBuild && j.build !== lastBuild) {
            say('New build found \u2014 refreshing');
            setTimeout(function () { location.reload(); }, 900);
          }
          lastBuild = j.build;
        }
      }).catch(function () {
        agentBox.querySelector('span').textContent = 'agent not reachable \u2014 is the server running?';
      });
  }

  // Always refresh the status chip — that is the user's "the agent is alive" signal, and it
  // used to stop updating the moment the panel was closed.
  function tick() { loadAgent(); loadStatus(); }
  if (cfg.build) lastBuild = cfg.build;
  loadStatus(); loadNotes(); loadAgent();
  setInterval(tick, Math.max(1500, cfg.pollMs));
  try { if (cfg.rememberOpen && sessionStorage.getItem('ew_open') === '1') open(); } catch (e) {}

  window.editWidget = { open: open, close: close, pick: startPicking, send: send, refresh: tick };
})();
