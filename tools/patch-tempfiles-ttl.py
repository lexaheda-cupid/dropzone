from pathlib import Path
p = Path('public/app.js')
s = p.read_text()

def rep(old, new):
    global s
    if old not in s:
        print('MISSING:', old[:100].replace('\n', ' '))
        return
    s = s.replace(old, new)

rep("  async upload(blob, uploadName, onProgress) {", "  async upload(blob, uploadName, onProgress, ttlSeconds) {")
rep("    fd.append('expire', '3600'); // request the provider's one-hour minimum/default retention", "    const ttl = Math.max(60, Math.min(172800, Number(ttlSeconds) || 3600));\n    fd.append('expire', String(ttl)); // provider accepts 60 seconds through 48 hours")
rep("""    let escHandler = null;
    const finish = (mode) => {
      if (escHandler) document.removeEventListener('keydown', escHandler);
      shade.remove(); resolve(mode);
    };""", """    let escHandler = null;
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
    };""")
rep("    if (appAllowed) option('Keep using this app · encrypted',", "    box.append(ttlLabel, ttlSelect, ttlHint);\n    if (appAllowed) option('Keep using this app · encrypted',")
rep("async function sendFileViaThirdParty(peer, file, mode) {\n  const encrypted = mode !== 'plain';", """function tempfilesTtlLabel(seconds) {
  const n = Number(seconds) || 3600;
  if (n < 3600) return Math.round(n / 60) + ' minutes';
  if (n % 86400 === 0) return (n / 86400) + ' day' + (n === 86400 ? '' : 's');
  return Math.round(n / 3600) + ' hour' + (n === 3600 ? '' : 's');
}

async function sendFileViaThirdParty(peer, file, mode, ttlSeconds) {
  const encrypted = mode !== 'plain';
  const ttlLabel = tempfilesTtlLabel(ttlSeconds);""")
rep("""        + fmt(Math.min(file.size, requestBytes + loaded)) + ' of ' + fmt(file.size);
      });""", """        + fmt(Math.min(file.size, requestBytes + loaded)) + ' of ' + fmt(file.size);
      }, ttlSeconds);""")
rep("""    const sealed = await sealToText(key, { kind: 'file', body: urls[0],
      meta: { name: safeName(file.name), size: file.size, mime: file.type || 'application/octet-stream',
        encrypted, parts: urls, fileId, partCount } });""", """    const sealed = await sealToText(key, { kind: 'file', body: urls[0],
      meta: { name: safeName(file.name), size: file.size, mime: file.type || 'application/octet-stream',
        encrypted, parts: urls, fileId, partCount, ttl: Number(ttlSeconds) || 3600 } });""")
rep("""      sz: file.size, e: encrypted, p: partCount, fid: fileId, mime: file.type || 'application/octet-stream',
      o: 1, t: Date.now(), id: historyId });""", """      sz: file.size, e: encrypted, p: partCount, fid: fileId, mime: file.type || 'application/octet-stream',
      ttl: Number(ttlSeconds) || 3600, o: 1, t: Date.now(), id: historyId });""")
rep("""    card.body.append(el('div', 'note', encrypted
      ? 'End-to-end encrypted. Download all ' + partCount + ' part' + (partCount === 1 ? '' : 's')
        + ' within about 1 hour, select them together, and import them here to decrypt.'
      : 'Not end-to-end encrypted: tmpfiles.org and anyone with the link may read the original file (link lasts about 1 hour).'));""", """    card.body.append(el('div', 'note', encrypted
      ? 'End-to-end encrypted. The recipient downloads all ' + partCount + ' part' + (partCount === 1 ? '' : 's')
        + ' within ' + ttlLabel + ', then imports them in DropZone to decrypt.'
      : 'Not end-to-end encrypted: tmpfiles.org and anyone with the link may read the original file (link lasts ' + ttlLabel + ').'));""")
rep("const choose = el('button', 'ghost', 'Import downloaded file' + (urls.length > 1 ? ' parts' : '') + ' to decrypt');", "const choose = el('button', 'ghost', urls.length > 1 ? 'Import all downloaded parts to decrypt' : 'Import downloaded file to decrypt');")
rep("choose.textContent = 'Import downloaded file' + (urls.length > 1 ? ' parts' : '') + ' to decrypt';", "choose.textContent = urls.length > 1 ? 'Import all downloaded parts to decrypt' : 'Import downloaded file to decrypt';")
rep("""    card.body.append(el('div', 'note',
      'Encrypted on the sender’s device. Download all ' + urls.length + ' part' + (urls.length === 1 ? '' : 's')
      + ' from the host within about 1 hour, select them together, and import here to decrypt.'));""", """    card.body.append(el('div', 'note',
      'Encrypted on the sender’s device. Step 1: open each part link and tap Download on the Tempfiles page. Step 2: tap “Import all downloaded parts to decrypt” and select every .bin file together. Do this within ' + tempfilesTtlLabel(meta.ttl) + '.'));""")
rep("'Unencrypted upload: tmpfiles.org and anyone with this link can read the original file. Download it within about 1 hour; this app will not decrypt it.'", "'Unencrypted upload: tmpfiles.org and anyone with this link can read the original file. Download it within ' + tempfilesTtlLabel(meta.ttl) + '; no decryption is needed.'")
rep("""      takeThirdPartyFile(peer, r.v, { name: r.n, size: r.sz, encrypted: r.e,
        id: r.id, at: r.t, partCount: r.p, fileId: r.fid, mime: r.mime }, !!r.o, true);""", """      takeThirdPartyFile(peer, r.v, { name: r.n, size: r.sz, encrypted: r.e,
        id: r.id, at: r.t, partCount: r.p, fileId: r.fid, mime: r.mime, ttl: r.ttl }, !!r.o, true);""")
rep("""        partCount: inner.meta && inner.meta.partCount,
        fileId: inner.meta && inner.meta.fileId,""", """        partCount: inner.meta && inner.meta.partCount,
        fileId: inner.meta && inner.meta.fileId,
        ttl: inner.meta && inner.meta.ttl,""")
rep("""  if (!restoring) histPush(histKeyFor(peerRecord(peer) || {}), { k: 'extfile', v: urls, n: meta.name || 'file',
    sz: Number(meta.size) || 0, e: encrypted, p: Number(meta.partCount) || urls.length,
    fid: meta.fileId || '', mime: meta.mime || '', o: !!outgoing, t: Date.now(), id: mid });""", """  if (!restoring) histPush(histKeyFor(peerRecord(peer) || {}), { k: 'extfile', v: urls, n: meta.name || 'file',
    sz: Number(meta.size) || 0, e: encrypted, p: Number(meta.partCount) || urls.length,
    fid: meta.fileId || '', mime: meta.mime || '', ttl: Number(meta.ttl) || 3600, o: !!outgoing, t: Date.now(), id: mid });""")
rep("""        const mode = await chooseTempfilesMode(f, false);
        if (mode === 'encrypted' || mode === 'plain') {
          if (card.item && card.item.parentNode) card.item.remove();
          if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode)) ok++;""", """        const choice = await chooseTempfilesMode(f, false);
        const mode = typeof choice === 'string' ? choice : choice.mode;
        if (mode === 'encrypted' || mode === 'plain') {
          if (card.item && card.item.parentNode) card.item.remove();
          if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode, choice.ttl)) ok++;""")
rep("""      const mode = await chooseTempfilesMode(f, true);
      if (mode === 'encrypted' || mode === 'plain') {
        if (card.item && card.item.parentNode) card.item.remove();
        if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode)) ok++;""", """      const choice = await chooseTempfilesMode(f, true);
      const mode = typeof choice === 'string' ? choice : choice.mode;
      if (mode === 'encrypted' || mode === 'plain') {
        if (card.item && card.item.parentNode) card.item.remove();
        if (await sendFileViaThirdParty({ id: peerId, name: who }, f, mode, choice.ttl)) ok++;""")
rep("'For fallback files from 32 MB up to about 498 MB, choose ' + THIRD_HOST.name + '. Encrypted files are split into host-sized parts (download all, then import to decrypt); unencrypted uploads are limited to about '", "'For fallback files from 32 MB up to about 498 MB, choose ' + THIRD_HOST.name + '. Encrypted files are split into host-sized parts (download all, then import to decrypt); unencrypted uploads are limited to about '")

p.write_text(s)
print('patched tempfiles TTL picker and explicit import guide')
