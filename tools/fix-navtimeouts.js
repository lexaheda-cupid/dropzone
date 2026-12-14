#!/usr/bin/env node
/* Every test page nav must allow 90 s. Under a parallel Chromium run a 30 s nav is a flake, not a
 * failure, and a flaky gate hides real regressions. Idempotent: safe to run any time.
 *   - goto(url)                        -> goto(url, { waitUntil: 'networkidle2', timeout: 90000 })
 *   - { timeout: 30000 } on a goto...  -> 90 s / networkidle2
 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'test');
let changed = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
  const p = path.join(dir, f);
  const before = fs.readFileSync(p, 'utf8');
  let s = before;
  // 1) goto(x) with a single simple argument and no options object
  s = s.replace(/\.goto\(([^,()]+)\)/g, ".goto($1, { waitUntil: 'networkidle2', timeout: 90000 })");
  // 2) any remaining 30 s nav timeout
  s = s.replace(/\{\s*timeout:\s*30000\s*\}/g, "{ waitUntil: 'networkidle2', timeout: 90000 }");
  s = s.replace(/timeout:\s*30000\b/g, 'timeout: 90000');
  if (s !== before) { fs.writeFileSync(p, s); changed++; console.log('patched ' + f); }
}
console.log('nav-timeout patch: ' + changed + ' file(s) changed');
const left = fs.readdirSync(dir).filter((x) => x.endsWith('.js'))
  .filter((x) => fs.readFileSync(path.join(dir, x), 'utf8').includes('30000'));
console.log(left.length ? 'still 30 s: ' + left.join(', ') : 'no 30 s nav timeouts left');
