#!/usr/bin/env python3
"""Foreground-session queue watcher; reports new edit-widget submissions without touching them."""
import json, os, sys, time
path = '/home/user/dropzone/edit-queue/requests.jsonl'
minutes = max(1, int(sys.argv[1])) if len(sys.argv) > 1 else 20
end = time.time() + minutes * 60
try:
    offset = os.path.getsize(path)
except OSError:
    offset = 0
print('LISTENING start=' + time.strftime('%Y-%m-%d %H:%M:%S %Z') + ' duration=' + str(minutes) + 'm', flush=True)
while time.time() < end:
    try:
        with open(path, 'r', encoding='utf-8') as f:
            f.seek(offset)
            chunk = f.read()
            offset = f.tell()
        for line in chunk.splitlines():
            if line.strip():
                try:
                    item = json.loads(line)
                    print('NEW_REPORT ' + json.dumps(item, ensure_ascii=False), flush=True)
                except Exception:
                    print('NEW_REPORT_RAW ' + line, flush=True)
    except OSError as e:
        print('WATCH_ERROR ' + str(e), flush=True)
    time.sleep(5)
print('LISTENING_COMPLETE end=' + time.strftime('%Y-%m-%d %H:%M:%S %Z'), flush=True)
