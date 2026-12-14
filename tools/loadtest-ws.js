'use strict';
/* Safe local load probe: connect N real WebSocket clients, complete the normal hello handshake,
   record welcome latency, then disconnect. This measures idle/presence signaling, NOT file-transfer
   capacity. Usage: node tools/loadtest-ws.js [count] [ws-url] */
const WebSocket = require('ws');
const crypto = require('crypto');
const count = Math.max(1, Math.min(500, Number(process.argv[2]) || 100));
const url = process.argv[3] || 'ws://127.0.0.1:3000/ws';
const clients = [];
let connected = 0, welcomed = 0, failed = 0, closed = 0;
const start = Date.now();
let finishTimer;
function finish() {
  if (finishTimer) clearTimeout(finishTimer);
  const elapsed = Date.now() - start;
  const mem = process.memoryUsage();
  console.log(JSON.stringify({
    url, count, connected, welcomed, failed, closed,
    elapsedMs: elapsed,
    heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    rssMB: +(mem.rss / 1048576).toFixed(1),
    result: welcomed === count && failed === 0 ? 'PASS_IDLE_CONNECTIONS' : 'INCOMPLETE',
    note: 'No file data was sent; this is not a concurrent-upload capacity claim.'
  }, null, 2));
  for (const ws of clients) { try { ws.close(1000, 'load probe done'); } catch (_) {} }
  setTimeout(() => process.exitCode = welcomed === count ? 0 : 1, 100);
}
finishTimer = setTimeout(finish, 30000);
for (let i = 0; i < count; i++) {
  const ws = new WebSocket(url, { handshakeTimeout: 10000 });
  clients.push(ws);
  ws.on('open', () => {
    connected++;
    ws.send(JSON.stringify({
      type: 'hello', name: 'Load probe ' + (i + 1), platform: 'desktop',
      device: 'load-' + i + '-' + crypto.randomBytes(6).toString('hex'),
    }));
  });
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.type === 'welcome') {
      welcomed++;
      if (welcomed === count) {
        clearTimeout(finishTimer);
        finishTimer = setTimeout(finish, 1000); // allow room broadcasts to drain
      }
    }
  });
  ws.on('error', () => { failed++; });
  ws.on('close', () => { closed++; });
}
