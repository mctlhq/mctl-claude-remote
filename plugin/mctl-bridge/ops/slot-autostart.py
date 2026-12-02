#!/usr/bin/env python3
"""Start the Claude slots after a host (re)boot. Idempotent; run it from launchd with RunAtLoad only.

Why: after a power loss the bridge, its Valkey and the Codex daemon come back by themselves
(launchd jobs), but the slots are interactive Claude Code sessions on a pty and nothing started
them again, so both stayed dead for hours while the registry showed a stale busy flag.

Per slot in MCTL_BRIDGE_AUTOSTART_SLOTS (shell-style words `slot=<repo dir>`; quote a dir with a
space; no globbing happens):
  1. waits, bounded, for `mctl-bridge sessions` to answer cleanly (strict reading, see slot-liveness.py);
  2. live (fresh heartbeat)           -> nothing, whatever busy says;
     not live, a task in flight       -> nothing (HOLD);
     dead (stale or no heartbeat)     -> the three-way process check, then the queue check, then start;
  3. process state is `slot.sh status`: running -> never started again; absent -> may start; anything
     else is UNKNOWN and NEVER permits a start (the manual `slot.sh start` makes the same check);
  4. queue check: the new registration cancels queued tasks of the slot (addressee_changed), so a slot
     with queued tasks is NOT started (HOLD) and an unreadable `tasks` reply is UNKNOWN: no start;
  5. `slot.sh start <slot> <repo dir>` (fresh session), then a bounded wait for registration.

Side effects of `slot.sh start`, same as a manual start, not avoidable from here: it creates or resets
the slot's Valkey user (ACL SETUSER, SADD slots-allowed, ACL SAVE), rewrites the slot's files, and the
new registration turns the dead session's other open tasks into delivery_unknown (for the operator)
and resets the busy flag. This script itself never writes to Valkey.

It never presses a key. `slot.sh start` ends at the development-channel dialog, which this repository
leaves to the orchestrator or the operator; when the slot has not registered and a dialog is waiting,
the status line says NEEDS-DIALOG (kind and hash only) and the exit is 3.

One run at a time: an exclusive lock on <bridge-dir>/run/slot-autostart.lock that the kernel drops when
the process dies. ONE deadline (MCTL_BRIDGE_AUTOSTART_DEADLINE_S, default 300) covers the whole run, every
CLI and slot.sh call included; SIGTERM/HUP/INT end the run with exit 2 after cleanup.

Exit: 0 every slot live or started and registered; 1 a start failed, a slot is held (task in flight or
queued tasks) or did not register, another run is active; 2 could not observe (bridge not ready, malformed
reply, unknown process state, deadline, bad configuration); 3 a slot waits for a start dialog.
Worst wins: 2, then 3, then 1.

Environment: MCTL_BRIDGE_HOME (~/mctl-bridge), MCTL_BRIDGE_AUTOSTART_SLOTS (required),
MCTL_BRIDGE_STALE_S (90), MCTL_BRIDGE_AUTOSTART_TRIES (60) x MCTL_BRIDGE_AUTOSTART_INTERVAL_S (5) for the
bridge wait, MCTL_BRIDGE_AUTOSTART_REG_TRIES (12) for the registration wait, MCTL_BRIDGE_AUTOSTART_DEADLINE_S,
MCTL_BRIDGE_AUTOSTART_LOG (~/Library/Logs/mctl-bridge/slot-autostart.log), MCTL_BRIDGE_AUTOSTART_LOG_MAX
(1048576 bytes, one rotated copy). Test seams: MCTL_BRIDGE_CLI, MCTL_BRIDGE_SLOT_SH.
Logs hold slot names, ages, task counts and prompt hashes only: no passwords, no prompt text, no paths.
"""
import fcntl
import importlib.util
import json
import os
import shlex
import signal
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("slot_liveness", os.path.join(HERE, "slot-liveness.py"))
L = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(L)


class Deadline(Exception):
    pass


class Terminated(Exception):
    pass


def num(name, default):
    return float(os.environ.get(name, default))


class Run:
    def __init__(self):
        self.home = os.environ.get("MCTL_BRIDGE_HOME") or os.path.join(os.path.expanduser("~"), "mctl-bridge")
        self.cli = os.environ.get("MCTL_BRIDGE_CLI") or os.path.join(self.home, "mctl-bridge")
        self.slot_sh = os.environ.get("MCTL_BRIDGE_SLOT_SH") or os.path.join(self.home, "slot.sh")
        self.stale_s = num("MCTL_BRIDGE_STALE_S", "90")
        self.tries = int(num("MCTL_BRIDGE_AUTOSTART_TRIES", "60"))
        self.reg_tries = int(num("MCTL_BRIDGE_AUTOSTART_REG_TRIES", "12"))
        self.interval = num("MCTL_BRIDGE_AUTOSTART_INTERVAL_S", "5")
        self.total = num("MCTL_BRIDGE_AUTOSTART_DEADLINE_S", "300")
        self.log = os.environ.get("MCTL_BRIDGE_AUTOSTART_LOG") or os.path.join(os.path.expanduser("~"), "Library", "Logs", "mctl-bridge", "slot-autostart.log")
        self.log_max = int(num("MCTL_BRIDGE_AUTOSTART_LOG_MAX", "1048576"))
        if not (self.total > 0 and self.stale_s > 0 and self.interval >= 0):
            raise ValueError("deadline, stale-s must be positive")
        self.t0 = time.monotonic()
        self.rc = 0

    # ---- time ----
    def remaining(self):
        return self.total - (time.monotonic() - self.t0)

    def budget(self, per_call):
        r = self.remaining()
        if r <= 0:
            raise Deadline()
        return min(per_call, r)

    def pause(self):
        time.sleep(min(self.interval, max(self.remaining(), 0)))

    # ---- log ----
    def prepare_log(self):
        d = os.path.dirname(self.log)
        os.makedirs(d, mode=0o700, exist_ok=True)
        try:
            if os.path.getsize(self.log) > self.log_max:
                os.replace(self.log, self.log + ".1")
        except FileNotFoundError:
            pass
        fd = os.open(self.log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        os.fchmod(fd, 0o600)  # an existing file keeps its old mode otherwise
        os.close(fd)
        if os.path.exists(self.log + ".1"):
            os.chmod(self.log + ".1", 0o600)

    def say(self, msg):
        line = "%s slot-autostart: %s" % (datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), msg)
        print(line, flush=True)
        try:
            fd = os.open(self.log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                os.write(fd, (line + "\n").encode())
            finally:
                os.close(fd)
        except OSError as e:
            print("slot-autostart: cannot write the log (%s)" % e.__class__.__name__, file=sys.stderr)

    def note(self, code):
        order = {2: 3, 3: 2, 1: 1, 0: 0}
        if order[code] > order[self.rc]:
            self.rc = code

    # ---- reads ----
    def sessions(self, names):
        slots = L.read_sessions(self.cli, self.budget(20))
        known = L.classify(slots, self.stale_s * 1000)
        return {n: known.get(n, ("absent", False, None, "")) for n in names}

    def proc_state(self, slot):
        """running | absent | unknown, from `slot.sh status` (0 running, 3 absent, anything else unknown)."""
        try:
            rc, out = L.run_cmd([self.slot_sh, "status", slot], self.budget(20))
        except L.Unknown:
            return "unknown"
        if rc == 0 and out.strip() == "running":
            return "running"
        if rc == 3 and out.strip() == "absent":
            return "absent"
        return "unknown"

    def dialog(self, slot):
        try:
            rc, out = L.run_cmd([self.slot_sh, "prompt", slot], self.budget(20))
            if rc != 0:
                return ("unknown",)
            d = json.loads(out)
            if d["pending"] is True:
                p = d.get("prompt") or {}
                return ("pending", str(p.get("kind", "?"))[:20], str(d.get("hash") or "?")[:12])
            if d["pending"] is False:
                return ("none",)
        except Exception:  # includes a timed-out call: UNKNOWN, never "no dialog"
            pass
        return ("unknown",)

    # ---- the work ----
    def wait_bridge(self, names):
        last = ""
        for i in range(max(self.tries, 1)):
            try:
                return self.sessions(names), i + 1
            except L.Unknown as e:
                last = str(e)
            if i + 1 < self.tries:
                self.pause()
        self.say("UNKNOWN the bridge did not answer 'sessions' cleanly after %d tries %ds apart (last: %s); no slot was touched" % (self.tries, self.interval, last))
        self.note(2)
        return None, 0

    def one(self, slot, repo):
        try:
            states = self.sessions([slot])
        except L.Unknown as e:
            self.say("UNKNOWN %s" % e)
            return self.note(2)
        state, live, age, inflight = states[slot]
        det = "age_s=%s live=%s%s" % (L.age_s(age), str(live).lower(), " inflight=" + inflight if inflight else "")
        if state == "live":
            return self.say("slot %s live (%s): untouched" % (slot, det))
        if state == "hold":
            self.say("slot %s HOLD (%s): not live but a task is still in flight; not restarted, run 'mctl-bridge sweep' or ask the operator" % (slot, det))
            return self.note(1)
        proc = self.proc_state(slot)
        if proc == "unknown":
            self.say("UNKNOWN slot %s: cannot tell whether its session is running (slot.sh status failed); not starting" % slot)
            return self.note(2)
        if proc == "running":
            self.say("slot %s not live (%s) but its session is running: not started again" % (slot, det))
        else:
            try:
                queued = L.queued_tasks(self.cli, self.budget(20)).get(slot, 0)
            except L.Unknown as e:
                self.say("UNKNOWN slot %s: queued tasks could not be read (%s); not starting" % (slot, e))
                return self.note(2)
            if queued:
                self.say("slot %s HOLD (%s): %d queued task(s) would be cancelled by the new registration; not started, resolve them or start the slot by hand" % (slot, det, queued))
                return self.note(1)
            self.say("slot %s not live (%s): starting a fresh session" % (slot, det))
            try:
                rc, _ = L.run_cmd([self.slot_sh, "start", slot, repo], self.budget(120))
            except L.Unknown:
                if self.remaining() <= 0:
                    raise Deadline()
                rc = 1
            if rc != 0:
                self.say("slot %s start FAILED (slot.sh start exited %s)" % (slot, rc))
                return self.note(1)
        for j in range(self.reg_tries):
            try:
                if self.sessions([slot])[slot][0] == "live":
                    return self.say("slot %s started and registered" % slot)
            except L.Unknown:
                pass
            self.pause()
        d = self.dialog(slot)
        if d[0] == "pending":
            self.say("slot %s NEEDS-DIALOG kind=%s hash=%s: waiting for the orchestrator or the operator, nothing was pressed" % (slot, d[1], d[2]))
            self.note(3)
        elif d[0] == "none":
            self.say("slot %s did not register within %d tries and shows no dialog; left as it is" % (slot, self.reg_tries))
            self.note(1)
        else:
            self.say("UNKNOWN slot %s did not register and its screen could not be read" % slot)
            self.note(2)


def parse_slots(text):
    if not text.strip():
        raise ValueError("MCTL_BRIDGE_AUTOSTART_SLOTS is not set (expected: a=<repo dir> b=<repo dir>)")
    out = []
    for word in shlex.split(text):
        if "=" not in word:
            raise ValueError("bad entry in MCTL_BRIDGE_AUTOSTART_SLOTS (want slot=dir)")
        n, d = word.split("=", 1)
        if not L.NAME.match(n):
            raise ValueError("bad slot name in MCTL_BRIDGE_AUTOSTART_SLOTS")
        if not d:
            raise ValueError("slot %s has no repo dir" % n)
        if n in [x[0] for x in out]:
            raise ValueError("slot %s listed twice" % n)
        out.append((n, d))
    return out


def on_signal(signum, frame):
    raise Terminated()


def main():
    try:
        r = Run()
        slots = parse_slots(os.environ.get("MCTL_BRIDGE_AUTOSTART_SLOTS", ""))
        r.prepare_log()
        os.makedirs(os.path.join(r.home, "run"), mode=0o700, exist_ok=True)
        lockfd = os.open(os.path.join(r.home, "run", "slot-autostart.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    except (ValueError, OSError) as e:
        print("slot-autostart: UNKNOWN %s" % (e if isinstance(e, ValueError) else "cannot prepare the log or lock (%s)" % e.__class__.__name__))
        return 2
    try:
        fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        r.say("another run is active; nothing done")
        return 1
    for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(s, on_signal)
    try:
        names = [n for n, _ in slots]
        got, tries = r.wait_bridge(names)
        if got is None:
            return r.rc
        r.say("bridge ready after %d read(s)" % tries)
        for n, repo in slots:
            r.one(n, repo)
        return r.rc
    except Deadline:
        r.say("UNKNOWN deadline of %ds for the whole run exceeded; state of the remaining slots unknown" % r.total)
        return 2
    except Terminated:
        r.say("UNKNOWN run interrupted by a signal; state of the remaining slots unknown")
        return 2
    except L.Unknown as e:
        r.say("UNKNOWN %s" % e)
        return 2
    except Exception as e:
        r.say("UNKNOWN unexpected %s" % e.__class__.__name__)
        return 2


if __name__ == "__main__":
    sys.exit(main())
