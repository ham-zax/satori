"""Count distinct manifest files read on Linux, including reads after cancellation."""

import ctypes
import json
import os
import select
import struct
import sys

libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK)
if fd < 0:
    raise OSError(ctypes.get_errno(), "inotify_init1")
with open(sys.argv[1], encoding="utf-8") as stream:
    manifest = json.load(stream)
access = 1  # IN_ACCESS
for entry in manifest["files"]:
    path = os.path.join(manifest["normalizedRootPath"], entry["path"])
    if libc.inotify_add_watch(fd, os.fsencode(path), access) < 0:
        raise OSError(ctypes.get_errno(), path)
print("ready", len(manifest["files"]), flush=True)
seen = set()
sent = False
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
        if len(seen) >= 160 and not sent:
            print("threshold", len(seen), flush=True)
            sent = True
    if sys.stdin in ready:
        command = sys.stdin.readline().strip()
        print("count", len(seen), flush=True)
        if command != "snapshot":
            break
