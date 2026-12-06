#!/usr/bin/env python3
"""Run a command while holding an exclusive lock that the kernel drops when the holder dies.

  slot-lock.py <lockfile> <wait-seconds> -- <command> [args...]

macOS has no flock(1); slot.sh uses this to serialize `slot.sh start` (the check "is it running?" and the
creation of the pty host must not interleave). The lock is taken with a bounded wait (exit 1 and a message
when it cannot be had in time), then the command is exec'd with the lock fd inherited, so the lock lives as
long as the command's process does. The command exports MCTL_BRIDGE_START_LOCK_FD so that the pty host
it spawns can close the fd: a slot session must never hold the lock.
"""
import fcntl
import os
import sys
import time


def main(argv):
    if len(argv) < 4 or argv[2] != "--":
        print("usage: slot-lock.py <lockfile> <wait-seconds> -- <command> [args...]", file=sys.stderr)
        return 2
    path, wait, cmd = argv[0], float(argv[1]), argv[3:]
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as e:
        print("slot-lock: cannot open %s (%s)" % (os.path.basename(path), e.__class__.__name__), file=sys.stderr)
        return 1
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.monotonic() >= deadline:
                print("another slot start holds the start lock and did not finish within %ds" % wait, file=sys.stderr)
                return 1
            time.sleep(0.1)
    os.set_inheritable(fd, True)
    os.environ["MCTL_BRIDGE_START_LOCK_FD"] = str(fd)
    os.environ["MCTL_BRIDGE_START_LOCKED"] = "1"
    os.execvp(cmd[0], cmd)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
