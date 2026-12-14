from pathlib import Path
p=Path('public/app.js'); s=p.read_text()
def rep(old,new):
    global s
    if old not in s:
        print('MISSING:', old[:120].replace('\n',' ')); return
    s=s.replace(old,new)
rep("const THIRD_ENCRYPTED_MAX = 500 * 1024 * 1024 - 2 * 1024 * 1024; // encrypted files can be split into host-sized parts", "const THIRD_ENCRYPTED_MAX = 500 * 1024 * 1024 - 2 * 1024 * 1024; // encrypted files can be split into host-sized parts\nconst THIRD_PLAIN_MAX = THIRD_ENCRYPTED_MAX; // unencrypted files can also be split, but remain readable to the host")
rep("""    option('Tempfiles.org · encrypted (recommended)',
      'Only ciphertext is uploaded. Files over 90 MB are split into parts; the recipient downloads all parts and imports them here to decrypt.', 'encrypted', false);
    if (file.size <= THIRD_LIMIT) {
      option('Tempfiles.org · unencrypted',
        'Uploads the original file. Tempfiles.org and anyone with the download link may read it. Do not use for private files.', 'plain', true);
    } else {
      const disabled = document.createElement('div');
      disabled.textContent = 'Unencrypted upload unavailable for files over about ' + fmt(THIRD_LIMIT)
        + ' (the host’s per-file limit). Use encrypted parts instead.';
      disabled.style.cssText = 'margin:10px 0;padding:10px 12px;border:1px solid #e8b8b8;border-radius:12px;'
        + 'background:#fff8f7;color:#6b4650;font:12px/1.45 system-ui';
      box.append(disabled);
    }""", """    option('Tempfiles.org · encrypted (recommended)',
      'Only ciphertext is uploaded. Large files are split into parts; the recipient downloads all parts and imports them here to decrypt.', 'encrypted', false);
    if (file.size <= THIRD_PLAIN_MAX) {
      option('Tempfiles.org · unencrypted (host can read it)',
        'Uploads the original bytes. Above about 97 MB it is split into parts; the recipient downloads all parts and imports them to reassemble. Tempfiles.org and anyone with the links can read the contents. Do not use for private files.', 'plain', true);
    } else {
      const disabled = document.createElement('div');
      disabled.textContent = 'Unencrypted Tempfiles limit is about ' + fmt(THIRD_PLAIN_MAX) + '. Choose encrypted parts or the app route.';
      disabled.style.cssText = 'margin:10px 0;padding:10px 12px;border:1px solid #e8b8b8;border-radius:12px;'
        + 'background:#fff8f7;color:#6b4650;font:12px/1.45 system-ui';
      box.append(disabled);
    }""")
rep("""      host.textContent = state.thirdParty
      ? 'For fallback files from 32 MB up to about 498 MB, choose ' + THIRD_HOST.name + '. Encrypted files are split into host-sized parts (download all, then import to decrypt); unencrypted uploads are limited to about '
        + fmt(THIRD_LIMIT) + ' and readable by the host. Choose link expiry from 10 minutes to 48 hours.'""", """      host.textContent = state.thirdParty
      ? 'For fallback files from 32 MB up to about 498 MB, choose ' + THIRD_HOST.name + '. Both modes can use parts. Encrypted parts require DropZone import; unencrypted parts are readable by the host and link holders. Choose expiry from 10 minutes to 48 hours.'""")
rep("""  if (!encrypted && file.size > THIRD_LIMIT) {
    toast('Unencrypted tempfiles uploads are limited to about ' + fmt(THIRD_LIMIT)); return false;
  }
  if (file.size > THIRD_ENCRYPTED_MAX) {
    toast('Encrypted tempfiles transfer limit is ' + fmt(THIRD_ENCRYPTED_MAX)); return false;
  }""", """  if (!encrypted && file.size > THIRD_PLAIN_MAX) {
    toast('Unencrypted tempfiles transfer limit is ' + fmt(THIRD_PLAIN_MAX)); return false;
  }
  if (file.size > THIRD_ENCRYPTED_MAX) {
    toast('Tempfiles transfer limit is ' + fmt(THIRD_ENCRYPTED_MAX)); return false;
  }""")
rep("""    const fileId = encrypted ? ('f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9)) : '';
    const partCount = encrypted ? Math.max(1, Math.ceil(file.size / THIRD_PART_BYTES)) : 1;""", """    const partCount = encrypted ? Math.max(1, Math.ceil(file.size / THIRD_PART_BYTES))
      : (file.size > THIRD_LIMIT ? Math.ceil(file.size / THIRD_PART_BYTES) : 1);
    const fileId = (encrypted || partCount > 1)
      ? ('f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9)) : '';""")
rep("""      } else {
        uploadBlob = file;
        uploadName = safeName(file.name);
      }
      card.badge.textContent = (encrypted ? 'Encrypting/uploading part ' : 'Uploading to ')
        + (encrypted ? (part + 1) + ' of ' + partCount : THIRD_HOST.name);""", """      } else if (partCount > 1) {
        const start = part * THIRD_PART_BYTES;
        const end = Math.min(file.size, start + THIRD_PART_BYTES);
        const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
        const frame = new Uint8Array(8 + chunk.byteLength);
        frame.set([68, 90, 80, 49], 0); // ASCII DZP1 marks a plaintext part for reassembly
        new DataView(frame.buffer).setUint32(4, part);
        frame.set(chunk, 8);
        uploadBlob = new Blob([frame], { type: 'application/octet-stream' });
        uploadName = safeName(file.name) + '.part-' + String(part + 1).padStart(3, '0') + '.bin';
      } else {
        uploadBlob = file;
        uploadName = safeName(file.name);
      }
      card.badge.textContent = ((encrypted || partCount > 1) ? (encrypted ? 'Encrypting/uploading part ' : 'Uploading part ')
        + (part + 1) + ' of ' + partCount : 'Uploading to ' + THIRD_HOST.name);""")
rep("""    card.body.append(el('div', 'note', encrypted
      ? 'End-to-end encrypted. The recipient downloads all ' + partCount + ' part' + (partCount === 1 ? '' : 's')
        + ' within ' + ttlLabel + ', then imports them in DropZone to decrypt.'
      : 'Not end-to-end encrypted: tmpfiles.org and anyone with the link may read the original file (link lasts ' + ttlLabel + ').'));""", """    card.body.append(el('div', 'note', encrypted
      ? 'End-to-end encrypted. The recipient downloads all ' + partCount + ' part' + (partCount === 1 ? '' : 's')
        + ' within ' + ttlLabel + ', then imports them in DropZone to decrypt.'
      : 'Not end-to-end encrypted: tmpfiles.org and anyone with the link can read the contents. '
        + (partCount > 1 ? 'The recipient must download all ' + partCount + ' parts and import them to reassemble. ' : '')
        + 'Link lasts ' + ttlLabel + '.'));""")
# Add plaintext part reassembly function before takeThirdPartyFile.
marker='function takeThirdPartyFile(peer, source, meta, outgoing, restoring) {'
plain=r'''async function importTempfilesPlainParts(files, meta, card, choose, historyId, peer) {
  if (!meta.fileId || !Number(meta.partCount) || files.length !== Number(meta.partCount)) {
    throw new Error('select all ' + (meta.partCount || 'required') + ' downloaded part files together');
  }
  const parsed = [];
  for (const file of files) {
    const frame = new Uint8Array(await file.arrayBuffer());
    if (frame.length < 9 || frame[0] !== 68 || frame[1] !== 90 || frame[2] !== 80 || frame[3] !== 49) {
      throw new Error('a selected file is not a valid plaintext part');
    }
    const index = new DataView(frame.buffer, frame.byteOffset + 4, 4).getUint32(0);
    if (index >= meta.partCount || parsed.some((p) => p.index === index)) throw new Error('part order or selection is invalid');
    parsed.push({ index, bytes: frame.slice(8) });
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

'''
if marker not in s: print('MISSING takeThirdPartyFile marker')
else: s=s.replace(marker,plain+marker,1)
rep("""  } else if (!encrypted) {
    card.body.append(el('div', 'note', outgoing
      ? 'Not end-to-end encrypted: tmpfiles.org and anyone with the link may read the original file (link lasts about 1 hour).'
      : 'Unencrypted upload: tmpfiles.org and anyone with this link can read the original file. Download it within ' + tempfilesTtlLabel(meta.ttl) + '; no decryption is needed.'));
  } else if (outgoing) {""", """  } else if (!encrypted && !outgoing && urls.length > 1) {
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
  } else if (outgoing) {""")
# Increase API exposure info; replace previous line as a whole if present.
rep("""        + fmt(THIRD_LIMIT) + ' and readable by the host. Choose link expiry from 10 minutes to 48 hours.'""", """        + fmt(THIRD_LIMIT) + ' per upload; larger unencrypted files are split into readable parts. Choose link expiry from 10 minutes to 48 hours.'""")
p.write_text(s)
print('patched: selectable large plaintext mode + plaintext part import')
