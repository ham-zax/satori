"""Count distinct manifest files read on Linux, including reads after cancellation.

Protocol lines (fields after the count are additive; older parsers that read
only field 1 keep working):
  ready <distinctFiles> <epochMs>
  threshold <distinctFiles> <epochMs> <lastAccessEpochMs>
  count <distinctFiles> <epochMs> <lastAccessEpochMs> <distinctBytes|-1>
`distinctBytes` sums manifest `size` entries for seen files and is -1 unless
every manifest entry carries a numeric size. It estimates bytes of distinct
files touched, assuming the scan reads each file whole; it is not a syscall
byte count.
"""

import ctypes
import json
import os
import select
import struct
import sys
import time


def now_ms():
    return int(time.time() * 1000)

libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK)
if fd < 0:
    raise OSError(ctypes.get_errno(), "inotify_init1")
with open(sys.argv[1], encoding="utf-8") as stream:
    manifest = json.load(stream)
access = 1  # IN_ACCESS
size_by_watch = {}
for entry in manifest["files"]:
    path = os.path.join(manifest["normalizedRootPath"], entry["path"])
    watch = libc.inotify_add_watch(fd, os.fsencode(path), access)
    if watch < 0:
        raise OSError(ctypes.get_errno(), path)
    size = entry.get("size")
    size_by_watch[watch] = size if isinstance(size, (int, float)) else None
print("ready", len(manifest["files"]), now_ms(), flush=True)
seen = set()
sent = False
last_access_ms = 0


def distinct_bytes():
    total = 0
    for watch in seen:
        size = size_by_watch.get(watch)
        if size is None:
            return -1
        total += int(size)
    return total
while True:
    ready, _, _ = select.select([sys.stdin, fd], [], [], 12)
    if not ready:
        break
    if fd in ready:
        events = os.read(fd, 262144)
        offset = 0
        while offset < len(events):
            watch, mask, _, size = struct.unpack_from("iIII", events, offset)
            if watch < 0:
                raise RuntimeError("inotify queue overflow")
            if mask & access:
                seen.add(watch)
            offset += 16 + size
        if seen:
            last_access_ms = now_ms()
        if len(seen) >= 160 and not sent:
            print("threshold", len(seen), now_ms(), last_access_ms, flush=True)
            sent = True
    if sys.stdin in ready:
        command = sys.stdin.readline().strip()
        print("count", len(seen), now_ms(), last_access_ms, distinct_bytes(), flush=True)
        if command != "snapshot":
            break
