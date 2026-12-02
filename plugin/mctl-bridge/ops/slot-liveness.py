#!/usr/bin/env python3
"""Slot liveness from the bridge's own state surface: `mctl-bridge sessions`.

  slot-liveness.py check    --slots a,b [--cli PATH] [--timeout S] [--stale-s N]
  slot-liveness.py classify --slots a,b [--cli PATH] [--timeout S] [--stale-s N]

check     one status line, exit 0 ok, 1 stale, 2 cannot observe (the contract an external
          monitor relies on; see the README, "Slot autostart and the heartbeat check").
classify  one line per wanted slot, "<slot> <state> <detail>", for ops/slot-autostart.py.
          Exit 0 when the read was clean, 2 when it was not (then one UNKNOWN line, no slot lines).

The slots to check are named (--slots or MCTL_BRIDGE_CHECK_SLOTS) and are the only ones that count:
other registry entries (an adapter test, a scratch slot) are validated but neither make the result
OK nor stale. No slots named is "cannot observe", not "nothing to check".

Slot states: live (registered and a heartbeat no older than --stale-s), dead (not registered or
heartbeat stale, nothing in flight), hold (not proven live but the registry still shows an
in-flight task: nothing may be restarted over it), absent (no record of the slot at all).

"Could not observe" is never "observed healthy": a failed or timed-out CLI call, stdout that is not
exactly ONE JSON document, ok != true, an empty slot list, a missing, null or mistyped field
(`inflight` included), a negative age beyond clock-skew tolerance, a number that is not finite or
does not fit a float, and any unexpected error all end as UNKNOWN / exit 2. One bad record makes
the whole read a failure: a partial read is not a shorter list.
"""
import json
import math
import os
import re
import signal
import subprocess
import sys

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,30}$")
SKEW_MS = 5000  # a heartbeat "from the future" by less than this is clock skew between hosts, not an error


class Unknown(Exception):
    pass


def run_cmd(cmd, timeout, env=None):
    """Run cmd in its own process group; on timeout (or any interruption) kill the whole group.
    Returns (returncode, stdout). Raises Unknown on timeout or when it cannot be run."""
    try:
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                             text=True, start_new_session=True, env=env)
    except OSError as e:
        raise Unknown("cannot run %s (%s)" % (os.path.basename(cmd[0]), e.__class__.__name__))
    try:
        out, _ = p.communicate(timeout=max(timeout, 0.1))
    except subprocess.TimeoutExpired:
        _kill(p)
        raise Unknown("no answer from %s within %ss" % (os.path.basename(cmd[0]), int(timeout)))
    except BaseException:
        _kill(p)
        raise
    return p.returncode, out


def _kill(p):
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        p.communicate(timeout=5)
    except Exception:
        pass


def _no_constant(name):
    raise ValueError("non-finite JSON constant")


def read_reply(cli, sub, timeout):
    """`<cli> <sub>` -> the reply object. stdout must be exactly one JSON object with ok true."""
    rc, out = run_cmd([cli, sub], timeout)
    if rc != 0:
        raise Unknown("bridge CLI %s exited %d" % (sub, rc))
    if not out.strip():
        raise Unknown("empty output from the bridge CLI")
    try:
        d = json.loads(out, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        raise Unknown("output of the bridge CLI is not exactly one JSON document")
    if not isinstance(d, dict) or d.get("ok") is not True:
        raise Unknown("bridge CLI did not answer ok")
    return d


def read_sessions(cli, timeout):
    slots = read_reply(cli, "sessions", timeout).get("slots")
    if not isinstance(slots, list):
        raise Unknown("reply has no slot list")
    if not slots:
        raise Unknown("the bridge lists no slots at all")
    return slots


def queued_tasks(cli, timeout):
    """slot -> number of queued tasks addressed to it, from `mctl-bridge tasks` (strict)."""
    openm = read_reply(cli, "tasks", timeout).get("open")
    if not isinstance(openm, list):
        raise Unknown("tasks reply has no open list")
    counts = {}
    for m in openm:
        if not isinstance(m, dict) or not isinstance(m.get("kind"), str) or not isinstance(m.get("state"), str):
            raise Unknown("an open message record is malformed")
        if m["kind"] == "task" and m["state"] == "queued":
            slot = m.get("slot")
            if not isinstance(slot, str) or not slot:
                raise Unknown("a queued task has no slot")
            counts[slot] = counts.get(slot, 0) + 1
    return counts


def to_float(v, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise Unknown("%s is not a number" % what)
    try:
        f = float(v)
    except OverflowError:
        raise Unknown("%s does not fit a number" % what)
    if not math.isfinite(f):
        raise Unknown("%s is not finite" % what)
    return f


def parse_slot(e):
    if not isinstance(e, dict):
        raise Unknown("a slot record is not an object")
    name = e.get("slot")
    if not isinstance(name, str) or not NAME.match(name):
        raise Unknown("a slot record has no valid name")
    if not isinstance(e.get("live"), bool):
        raise Unknown("slot %s: live is not a boolean" % name)
    if "heartbeat_age_ms" not in e:
        raise Unknown("slot %s: no heartbeat_age_ms field" % name)
    age = e["heartbeat_age_ms"]
    if age is not None:
        age = to_float(age, "slot %s: heartbeat age" % name)
        if age < -SKEW_MS:
            raise Unknown("slot %s: negative heartbeat age (clock skew?)" % name)
    # inflight is required and must be a string ("" = nothing in flight). Missing or null is not
    # "nothing in flight": that would let a restart run over a task nobody could see.
    inflight = e.get("inflight")
    if not isinstance(inflight, str):
        raise Unknown("slot %s: inflight is missing or not a string" % name)
    return name, e["live"], age, inflight


def classify(slots, stale_ms):
    out = {}
    for e in slots:
        name, live, age, inflight = parse_slot(e)
        if name in out:
            raise Unknown("slot %s listed twice" % name)
        if live and age is not None and age <= stale_ms:
            state = "live"
        elif inflight:
            state = "hold"
        else:
            state = "dead"
        out[name] = (state, live, age, inflight)
    return out


def age_s(age):
    return "none" if age is None else str(int(max(age, 0) // 1000))


def args(argv):
    o = {"cli": os.environ.get("MCTL_BRIDGE_CLI") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "mctl-bridge"),
         "timeout": float(os.environ.get("MCTL_BRIDGE_READING_TIMEOUT", "20")),
         "stale_s": float(os.environ.get("MCTL_BRIDGE_STALE_S", "90")), "slots": None}
    i = 0
    while i < len(argv):
        k = argv[i]
        if k not in ("--cli", "--timeout", "--stale-s", "--slots") or i + 1 >= len(argv):
            raise ValueError("bad argument %s" % k)
        v = argv[i + 1]
        if k == "--cli": o["cli"] = v
        elif k == "--timeout": o["timeout"] = float(v)
        elif k == "--stale-s": o["stale_s"] = float(v)
        else: o["slots"] = [s for s in v.split(",") if s]
        i += 2
    if o["slots"] is None and os.environ.get("MCTL_BRIDGE_CHECK_SLOTS"):
        o["slots"] = [s for s in os.environ["MCTL_BRIDGE_CHECK_SLOTS"].split(",") if s]
    if not o["slots"]:
        raise ValueError("no slots to check: set MCTL_BRIDGE_CHECK_SLOTS=a,b (or --slots)")
    if not (math.isfinite(o["stale_s"]) and math.isfinite(o["timeout"]) and o["stale_s"] > 0 and o["timeout"] > 0):
        raise ValueError("timeout and stale-s must be positive finite numbers")
    for s in o["slots"]:
        if not NAME.match(s):
            raise ValueError("bad slot name in --slots")
    return o


def main(argv):
    if not argv or argv[0] not in ("check", "classify"):
        print(__doc__.strip().split("\n\n")[0], file=sys.stderr)
        return 2
    mode = argv[0]
    try:
        o = args(argv[1:])
        slots = read_sessions(o["cli"], o["timeout"])
        known = classify(slots, o["stale_s"] * 1000)
    except Unknown as e:
        print("UNKNOWN %s" % e)
        return 2
    except ValueError as e:
        print("UNKNOWN bad configuration: %s" % e)
        return 2
    except Exception as e:  # fail closed: whatever surprised us, it is not "healthy"
        print("UNKNOWN unexpected %s while reading the slot state" % e.__class__.__name__)
        return 2
    rows = []
    for s in o["slots"]:
        if s in known:
            state, live, age, inflight = known[s]
            rows.append((s, state, "age_s=%s live=%s%s" % (age_s(age), str(live).lower(), " inflight=" + inflight if inflight else "")))
        else:
            rows.append((s, "absent", "not registered"))
    if mode == "classify":
        for r in rows:
            print("%s %s %s" % r)
        return 0
    bad = [r for r in rows if r[1] != "live"]
    ages = [known[r[0]][2] for r in rows if r[0] in known and known[r[0]][2] is not None]
    if not bad:
        print("OK slots=%s max_age_s=%s stale_after_s=%d" % (",".join(r[0] for r in rows), age_s(max(ages)) if ages else "none", o["stale_s"]))
        return 0
    print("STALE " + " ".join("%s:%s(%s)" % (r[0], r[1], r[2]) for r in bad) + " stale_after_s=%d" % o["stale_s"])
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except BaseException as e:
        print("UNKNOWN unexpected %s" % e.__class__.__name__)
        sys.exit(2)
