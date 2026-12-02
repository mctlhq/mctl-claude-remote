#!/usr/bin/env python3
"""Slot liveness from the bridge's own state surface: `mctl-bridge sessions`.

  slot-liveness.py check    [--cli PATH] [--timeout S] [--stale-s N] [--slots a,b]
  slot-liveness.py classify [--cli PATH] [--timeout S] [--stale-s N] --slots a,b

check     one status line, exit 0 ok, 1 stale, 2 cannot observe (the contract an external
          monitor relies on; see the README, "Slot autostart and the heartbeat check").
classify  one line per wanted slot, "<slot> <state> <detail>", for ops/slot-autostart.sh.
          Exit 0 when the read was clean, 2 when it was not (then one UNKNOWN line, no slot lines).

Slot states: live (registered and a heartbeat no older than --stale-s), dead (not registered or
heartbeat stale, nothing in flight), hold (not proven live but the registry still shows an
in-flight task: nothing may be restarted over it), absent (no record of the slot at all).

"Could not observe" is never "observed healthy": a failed or timed-out CLI call, output that is
not one JSON object, ok != true, a missing or mistyped field, a negative age beyond clock-skew
tolerance, and (check) an empty slot list all end as UNKNOWN / exit 2. One bad slot record
makes the whole read a failure: a partial read is not a shorter list.
"""
import json
import math
import os
import re
import subprocess
import sys

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,30}$")
SKEW_MS = 5000  # a heartbeat "from the future" by less than this is clock skew between hosts, not an error


class Unknown(Exception):
    pass


def read_sessions(cli, timeout):
    try:
        r = subprocess.run([cli, "sessions"], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Unknown("no answer from the bridge CLI within %ss" % timeout)
    except OSError as e:
        raise Unknown("cannot run the bridge CLI (%s)" % e.__class__.__name__)
    if r.returncode != 0:
        raise Unknown("bridge CLI exited %d" % r.returncode)
    lines = [l for l in r.stdout.splitlines() if l.strip()]
    if not lines:
        raise Unknown("empty output from the bridge CLI")
    try:
        d = json.loads(lines[-1])
    except ValueError:
        raise Unknown("unreadable output from the bridge CLI")
    if not isinstance(d, dict) or d.get("ok") is not True:
        raise Unknown("bridge CLI did not answer ok")
    slots = d.get("slots")
    if not isinstance(slots, list):
        raise Unknown("reply has no slot list")
    return slots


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
        if isinstance(age, bool) or not isinstance(age, (int, float)) or not math.isfinite(age):
            raise Unknown("slot %s: heartbeat age is not a number" % name)
        if age < -SKEW_MS:
            raise Unknown("slot %s: negative heartbeat age (clock skew?)" % name)
    inflight = e.get("inflight", "")
    if inflight is None:
        inflight = ""
    if not isinstance(inflight, str):
        raise Unknown("slot %s: inflight is not a string" % name)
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
    if not (o["stale_s"] > 0 and o["timeout"] > 0):
        raise ValueError("timeout and stale-s must be positive")
    for s in o["slots"] or []:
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
        if mode == "classify" and not o["slots"]:
            raise ValueError("classify needs --slots")
        slots = read_sessions(o["cli"], o["timeout"])
        if mode == "check" and not slots:
            raise Unknown("the bridge lists no slots at all")
        known = classify(slots, o["stale_s"] * 1000)
    except Unknown as e:
        print("UNKNOWN %s" % e)
        return 2
    except ValueError as e:
        print("UNKNOWN bad configuration: %s" % e)
        return 2
    wanted = o["slots"] or sorted(known)
    rows = []
    for s in wanted:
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
    sys.exit(main(sys.argv[1:]))
