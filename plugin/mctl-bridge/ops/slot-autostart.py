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
     with queued tasks is NOT started (HOLD) and an unreadable `tasks` reply is UNKNOWN: no start. The
     check runs twice, the second time (after a fresh sessions read) immediately before the start call.
     It is best effort: a task queued after the last check can still be cancelled; closing that window
     needs a change inside bridge.lua. Boot is the intended time: nothing sends tasks to a dead slot;
  5. `slot.sh start <slot> <repo dir>` (fresh session), then a bounded wait for registration.

Side effects of `slot.sh start`, same as a manual start, not avoidable from here: it creates or resets
the slot's Valkey user (ACL SETUSER, SADD slots-allowed, ACL SAVE), rewrites the slot's files, and the
new registration turns the dead session's other open tasks into delivery_unknown (for the operator)
and resets the busy flag. This script itself never writes to Valkey.

It presses at most one key, Enter, and only on the development-channel warning that `slot.sh start`
always ends at, when MCTL_BRIDGE_AUTOSTART_CONFIRM_DEV_CHANNELS=1. That dialog is recognised by its
content, not by a hash (the hash covers the whole screen and changes with every Claude Code wording or
banner): kind "dialog", a line "Loading development channels", the channel line naming exactly
"server:mctl-bridge", and the cursor on option 1 "I am using this for local development". A permission
prompt (kind "permission") or any other dialog is never answered. The key is sent by `slot.sh confirm`,
which checks on the pty host, in the same request, that the screen still shows the validated prompt
(same hash), that nobody has typed into the slot since it started, and that the request has not
expired: otherwise no key. An unclear answer is UNKNOWN, exit 2: the Enter may or may not have been
delivered. A host started before this change does not know `confirm` and is never pressed. Anything else stays with the orchestrator or the
operator: when the slot has not registered and a dialog is waiting, the status line says NEEDS-DIALOG (kind and hash only) and the exit is 3.

Since 2026-12-12 launchd also runs it every 5 minutes (StartInterval), not only at load: on 11.12 the
dialog rendered after the one boot run had given up ("shows no dialog"), and both slots sat at it for
23 hours. A slot the operator stopped on purpose is kept down by a hold file <bridge-dir>/run/slot-<name>.hold
(any content; `slot.sh hold <name>` writes it and then waits for a run in progress to finish, so no run
can still start or press after it returns): such a slot is skipped (exit 1) and nothing is started or pressed; the file is checked on
entry and again right before a start and before the key. A hold location that cannot be read is UNKNOWN
(exit 2), never "no hold".

One run at a time: an exclusive lock on <bridge-dir>/run/slot-autostart.lock that the kernel drops when
the process dies; a run that cannot take it touches no log file. ONE deadline (MCTL_BRIDGE_AUTOSTART_DEADLINE_S;
default: the bridge wait + per slot (start cap + registration wait) + 30 s margin, computed and logged)
covers the whole run, every CLI and slot.sh call included. Child stdout goes to a temp file, so a detached
grandchild cannot hold a call open. SIGTERM/HUP/INT end the run with exit 2 after cleanup (they derive from
BaseException: no `except Exception` can swallow them).

Exit: 0 every slot live or started and registered; 1 a start failed, a slot is held (task in flight or
queued tasks) or did not register, another run is active; 2 could not observe (bridge not ready, malformed
reply, unknown process state, deadline, bad configuration); 3 a slot waits for a start dialog.
Worst wins: 2, then 3, then 1.

Environment: MCTL_BRIDGE_HOME (~/mctl-bridge), MCTL_BRIDGE_AUTOSTART_SLOTS (required),
MCTL_BRIDGE_STALE_S (90), MCTL_BRIDGE_AUTOSTART_TRIES (24) x MCTL_BRIDGE_AUTOSTART_INTERVAL_S (5) for the
bridge wait, MCTL_BRIDGE_AUTOSTART_START_TIMEOUT_S (120) for one slot.sh start, MCTL_BRIDGE_AUTOSTART_REG_TRIES (12) for the registration wait, MCTL_BRIDGE_AUTOSTART_DEADLINE_S (see above),
MCTL_BRIDGE_AUTOSTART_CONFIRM_DEV_CHANNELS (0: never press), MCTL_BRIDGE_AUTOSTART_LOG (~/Library/Logs/mctl-bridge/slot-autostart.log), MCTL_BRIDGE_AUTOSTART_LOG_MAX
(1048576 bytes, one rotated copy). Test seams: MCTL_BRIDGE_CLI, MCTL_BRIDGE_SLOT_SH.
Logs hold slot names, ages, task counts and prompt hashes only: no passwords, no prompt text, no paths.
"""
import fcntl
import importlib.util
import json
import math
import os
import re
import shlex
import signal
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("slot_liveness", os.path.join(HERE, "slot-liveness.py"))
L = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(L)

MARGIN_S = 30


class Deadline(BaseException):
    """The run's one deadline ran out. A BaseException so no `except Exception` swallows it."""


class Terminated(BaseException):
    """SIGTERM / SIGHUP / SIGINT. A BaseException so no `except Exception` can swallow it."""


def num(name, default, lo=0.0, hi=1e7):
    v = float(os.environ.get(name, default))
    if not (math.isfinite(v) and lo <= v <= hi):
        raise ValueError("%s must be a finite number between %g and %g" % (name, lo, hi))
    return v


class Run:
    def __init__(self):
        self.home = os.environ.get("MCTL_BRIDGE_HOME") or os.path.join(os.path.expanduser("~"), "mctl-bridge")
        self.cli = os.environ.get("MCTL_BRIDGE_CLI") or os.path.join(self.home, "mctl-bridge")
        self.slot_sh = os.environ.get("MCTL_BRIDGE_SLOT_SH") or os.path.join(self.home, "slot.sh")
        self.log = os.environ.get("MCTL_BRIDGE_AUTOSTART_LOG") or os.path.join(os.path.expanduser("~"), "Library", "Logs", "mctl-bridge", "slot-autostart.log")
        self.logging = False
        self.rc = 0
        self.t0 = time.monotonic()
        self.total = 1e9

    def configure(self, nslots):
        """Numeric knobs, read after the log exists so a bad value reaches the log."""
        self.stale_s = num("MCTL_BRIDGE_STALE_S", "90", 1, 86400)
        self.tries = int(num("MCTL_BRIDGE_AUTOSTART_TRIES", "24", 1, 10000))
        self.reg_tries = int(num("MCTL_BRIDGE_AUTOSTART_REG_TRIES", "12", 1, 10000))
        self.interval = num("MCTL_BRIDGE_AUTOSTART_INTERVAL_S", "5", 0, 3600)
        self.start_cap = num("MCTL_BRIDGE_AUTOSTART_START_TIMEOUT_S", "120", 1, 3600)
        # worst case: the bridge wait, then for every slot a start and a registration wait, plus a margin
        self.worst = self.tries * self.interval + nslots * (self.start_cap + self.reg_tries * self.interval) + MARGIN_S
        self.total = num("MCTL_BRIDGE_AUTOSTART_DEADLINE_S", str(self.worst), 1, 86400)
        self.confirm = flag("MCTL_BRIDGE_AUTOSTART_CONFIRM_DEV_CHANNELS")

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
        """Runs under the run lock only: rotation and creation are never done by a run that lost the lock."""
        log_max = int(num("MCTL_BRIDGE_AUTOSTART_LOG_MAX", "1048576", 1, 1 << 30))
        os.makedirs(os.path.dirname(self.log), mode=0o700, exist_ok=True)
        try:
            if os.path.getsize(self.log) > log_max:
                os.replace(self.log, self.log + ".1")
        except FileNotFoundError:
            pass
        fd = os.open(self.log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        os.fchmod(fd, 0o600)  # an existing file keeps its old mode otherwise
        os.close(fd)
        if os.path.exists(self.log + ".1"):
            os.chmod(self.log + ".1", 0o600)
        self.logging = True

    def say(self, msg):
        line = "%s slot-autostart: %s" % (datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), msg)
        print(line, flush=True)
        if not self.logging:
            return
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
        """Strict read of `sessions`; the entries of ALL configured slots are checked, the states of `names` returned."""
        slots = L.read_sessions(self.cli, self.budget(20))
        known = L.classify(slots, self.stale_s * 1000, set(self.all_names))
        return {n: known.get(n, ("absent", False, None, "")) for n in names}

    def queued(self, slot):
        return L.queued_tasks(self.cli, self.budget(20)).get(slot, 0)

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
                detail = p.get("detail")
                detail = tuple(str(x) for x in detail) if isinstance(detail, list) else ()
                return ("pending", str(p.get("kind", "?"))[:20], str(d.get("hash") or "?")[:12], detail)
            if d["pending"] is False:
                return ("none",)
        except Exception:  # a timed-out or garbled read: UNKNOWN, never "no dialog". (Signals and the deadline are BaseException and pass.)
            pass
        return ("unknown",)

    # ---- the work ----
    def wait_bridge(self):
        last = ""
        for i in range(self.tries):
            try:
                self.sessions(self.all_names)
                return i + 1
            except L.Unknown as e:
                last = str(e)
            if i + 1 < self.tries:
                self.pause()
        self.say("UNKNOWN the bridge did not answer 'sessions' cleanly after %d tries %ds apart (last: %s); no slot was touched" % (self.tries, self.interval, last))
        self.note(2)
        return 0

    def held(self, slot):
        """True / False / None (UNKNOWN): an unreadable hold file location is not "no hold"."""
        try:
            os.lstat(os.path.join(self.home, "run", "slot-%s.hold" % slot))  # any entry holds, a dangling link too
            return True
        except FileNotFoundError:
            return False
        except OSError:
            return None

    def hold_stop(self, slot):
        """Checked on entry and again right before every start or key. True = stop here (logged, noted)."""
        h = self.held(slot)
        if h is False:
            return False
        if h is None:
            self.say("UNKNOWN slot %s: cannot tell whether run/slot-%s.hold exists; nothing started or pressed" % (slot, slot))
            self.note(2)
        else:
            self.say("slot %s held by run/slot-%s.hold: skipped, nothing started or pressed" % (slot, slot))
            self.note(1)
        return True

    def wait_registered(self):
        """True registered; False not registered (the last read was clean); None UNKNOWN (the last read failed)."""
        last_ok = False
        for j in range(self.reg_tries):
            try:
                if self.sessions([self._slot])[self._slot][0] == "live":
                    return True
                last_ok = True
            except L.Unknown:
                last_ok = False
            self.pause()
        return False if last_ok else None

    def confirm_dialog(self, slot, d):
        """Enter on the development-channel warning. The check and the key are ONE call on the pty host
        (`slot.sh confirm <slot> <hash>`): the host presses only if the prompt on screen still has the
        hash of the screen validated here, so nothing (an operator's key, a permission prompt) can come
        in between. Returns "pressed", "skip" (not this dialog, or the screen changed: nothing pressed)
        or "unknown" (the host's answer could not be read, exit 2: the host writes Enter before it
        answers, so the Enter may or may not have been delivered)."""
        if not self.confirm or d[0] != "pending" or d[1] != "dialog" or not is_dev_channel_dialog(d[3]):
            return "skip"
        if self.hold_stop(slot):
            return "held"
        try:
            rc, out = L.run_cmd([self.slot_sh, "confirm", slot, d[2]], self.budget(20))
        except L.Unknown:
            if self.remaining() <= 0:
                raise Deadline()
            rc, out = 1, ""
        if rc == 0 and out.strip() == "pressed":
            self.say("slot %s: confirmed the development-channel dialog hash=%s (Enter on option 1)" % (slot, d[2]))
            return "pressed"
        if rc == 4 and out.strip() in ("changed", "expired"):
            self.say("slot %s: the screen changed before the key; nothing was pressed" % slot)
            return "skip"
        if rc == 4 and out.strip() == "touched":
            self.say("slot %s: someone has typed into this slot; autostart does not press keys there" % slot)
            return "skip"
        self.say("UNKNOWN slot %s: the confirm call gave no clear answer (exit %s); Enter may or may not have been delivered" % (slot, rc))
        self.note(2)
        return "unknown"

    def one(self, slot, repo):
        self._slot = slot
        if self.hold_stop(slot):
            return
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
            if self.start_gate(slot, det) is not True:
                return
            if self.hold_stop(slot):  # the operator may have stopped it during the checks above
                return
            try:
                rc, _ = L.run_cmd([self.slot_sh, "start", slot, repo], self.budget(self.start_cap))
            except L.Unknown:
                if self.remaining() <= 0:
                    raise Deadline()
                rc = 1
            if rc != 0:
                self.say("slot %s start FAILED (slot.sh start exited %s)" % (slot, rc))
                return self.note(1)
        w = self.wait_registered()
        if w:
            return self.say("slot %s started and registered" % slot)
        if w is None:
            self.say("UNKNOWN slot %s: the registration could not be read (sessions failed)" % slot)
            return self.note(2)
        d = self.dialog(slot)
        c = self.confirm_dialog(slot, d)
        if c in ("unknown", "held"):
            return
        if c == "pressed":
            w = self.wait_registered()
            if w:
                return self.say("slot %s registered after the start dialog was confirmed" % slot)
            if w is None:
                self.say("UNKNOWN slot %s: Enter was pressed but the registration could not be read (sessions failed)" % slot)
                return self.note(2)
            d = self.dialog(slot)
        elif d[0] == "pending" and c == "skip":
            d = self.dialog(slot)  # report what the screen shows now, not the first snapshot
        if d[0] == "pending":
            self.say("slot %s NEEDS-DIALOG kind=%s hash=%s: waiting for the orchestrator or the operator, %s" % (
                slot, d[1], d[2], "Enter was pressed once on the start dialog, nothing more" if c == "pressed" else "nothing was pressed"))
            self.note(3)
        elif d[0] == "none":
            self.say("slot %s did not register within %d tries and shows no dialog; left as it is" % (slot, self.reg_tries))
            self.note(1)
        else:
            self.say("UNKNOWN slot %s did not register and its screen could not be read" % slot)
            self.note(2)

    def start_gate(self, slot, det):
        """The last look before `slot.sh start`: queued tasks (the new registration cancels them) and a
        fresh sessions read, twice, the second time right before the call. True = go. Anything unreadable
        is UNKNOWN (exit 2, no start). Best effort: a task queued after this is still cancelled."""
        try:
            q = self.queued(slot)
            if not q:
                state = self.sessions([slot])[slot][0]  # still dead? (a slot that came up meanwhile is left alone)
                if state != "dead" and state != "absent":
                    self.say("slot %s is now %s: not started" % (slot, state))
                    self.note(1 if state == "hold" else 0)
                    return False
                q = self.queued(slot)
        except L.Unknown as e:
            self.say("UNKNOWN slot %s: queued tasks or the slot state could not be read (%s); not starting" % (slot, e))
            self.note(2)
            return False
        if q:
            self.say("slot %s HOLD (%s): %d queued task(s) would be cancelled by the new registration; not started, resolve them or start the slot by hand" % (slot, det, q))
            self.note(1)
            return False
        self.say("slot %s not live (%s): starting a fresh session" % (slot, det))
        return True


def flag(name):
    v = os.environ.get(name, "0").strip()
    if v not in ("0", "1"):
        raise ValueError("%s must be 0 or 1" % name)
    return v == "1"


DEV_TITLE = re.compile(r"Loading development channels", re.IGNORECASE)
DEV_CHANNELS = re.compile(r"^Channels:\s*server:mctl-bridge\s*$")
DEV_OPTION_1 = re.compile(r"^\u276f\s*1\.\s*I am using this for local development\s*$")


def is_dev_channel_dialog(detail):
    """The development-channel warning for our own channel only, with the cursor on option 1."""
    lines = [l.strip() for l in detail]
    return (any(DEV_TITLE.search(l) for l in lines)
            and any(DEV_CHANNELS.match(l) for l in lines)
            and not any(l.startswith("Channels:") and not DEV_CHANNELS.match(l) for l in lines)
            and any(DEV_OPTION_1.match(l) for l in lines))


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
    r = Run()
    # 1. the lock, before anything is written: a run that loses it creates and rotates nothing
    try:
        rundir = os.path.join(r.home, "run")
        os.makedirs(rundir, mode=0o700, exist_ok=True)
        lockfd = os.open(os.path.join(rundir, "slot-autostart.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as e:
        print("slot-autostart: UNKNOWN cannot prepare the run lock (%s)" % e.__class__.__name__)
        return 2
    try:
        fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("slot-autostart: another run is active; nothing done")
        return 1
    for sg in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sg, on_signal)
    # 2. the log, under the lock; from here on every message, configuration errors included, is logged
    try:
        r.prepare_log()
    except (ValueError, OSError, OverflowError) as e:
        print("slot-autostart: UNKNOWN cannot prepare the log (%s)" % (e if isinstance(e, ValueError) else e.__class__.__name__))
        return 2
    try:
        slots = parse_slots(os.environ.get("MCTL_BRIDGE_AUTOSTART_SLOTS", ""))
        r.all_names = [n for n, _ in slots]
        r.configure(len(slots))
    except (ValueError, OverflowError) as e:
        r.say("UNKNOWN bad configuration: %s" % e)
        return 2
    try:
        r.say("run budget: deadline %ds (bridge wait up to %ds; per slot a start up to %ds and a registration wait up to %ds)" % (r.total, r.tries * r.interval, r.start_cap, r.reg_tries * r.interval))
        if r.total < r.worst:
            r.say("WARNING the deadline is below the worst case of %ds: a slow boot can end in exit 2" % r.worst)
        tries = r.wait_bridge()
        if not tries:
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
    try:
        sys.exit(main())
    except (Terminated, Deadline):  # a signal before the main try block was entered
        sys.exit(2)
