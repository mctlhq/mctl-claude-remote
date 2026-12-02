#!/bin/sh
# Start the Claude slots after a host (re)boot. Idempotent: safe to run again and again.
#
#   slot-autostart.sh
#
# Why: after a power loss the bridge, its Valkey and the Codex daemon come back on their own
# (launchd jobs), but the slots are interactive Claude Code sessions on a pty and nothing started
# them again, so both stayed dead for hours while the registry showed a stale busy flag.
#
# What it does, per slot in MCTL_BRIDGE_AUTOSTART_SLOTS ("a=<repo dir> b=<repo dir>"):
#   1. waits, bounded, for the bridge to answer `mctl-bridge sessions` (Valkey up, ACL and library ready);
#   2. reads the slot's heartbeat age (slot-liveness.py, the same detector as the heartbeat check);
#   3. live (fresh heartbeat)              -> does nothing, whatever busy says;
#      not live, task still in flight      -> does nothing ("hold"): a task is not restarted over;
#      dead (stale or no heartbeat)        -> `slot.sh start <slot> <repo>`, a FRESH session;
#   4. waits, bounded, for the slot to register.
# A new registration resets the registry's busy flag and settles the dead session's open
# tasks (delivery_unknown, for the operator), so there is no separate "clear busy" step and
# this script never writes to Valkey.
#
# It never presses a key. `slot.sh start` ends at the development-channel launch dialog (and,
# for a new checkout, the workspace-trust dialog); the repository documents that only the
# orchestrator or the operator answers them (ops/orchestrator-AGENTS.md, "Permission prompts in
# slots"), and this script does not invent a way around that. When the slot has not registered and
# a dialog is waiting it stops there: the status line says `needs-dialog` and the exit is 3.
# A later run sees the slot process still present and does not start a second one.
#
# Exit status: 0 every slot live or started and registered
#              1 a start failed, a slot is held by an in-flight task, or a slot did not register
#              2 could not observe (bridge not ready in time, malformed reply, bad configuration)
#              3 a slot waits for a start dialog only a human/orchestrator may answer
#              (2 outranks 3, 3 outranks 1; every slot still gets its own status line)
#
# Environment: MCTL_BRIDGE_HOME (default ~/mctl-bridge), MCTL_BRIDGE_AUTOSTART_SLOTS (required),
#   MCTL_BRIDGE_STALE_S (90), MCTL_BRIDGE_AUTOSTART_TRIES (60) x MCTL_BRIDGE_AUTOSTART_INTERVAL_S (5)
#   for the bridge wait, MCTL_BRIDGE_AUTOSTART_REG_TRIES (12) x the same interval for registration,
#   MCTL_BRIDGE_AUTOSTART_LOG (~/Library/Logs/mctl-bridge/slot-autostart.log),
#   MCTL_BRIDGE_AUTOSTART_LOG_MAX (1048576 bytes; one rotated copy is kept).
# Test seams: MCTL_BRIDGE_CLI, MCTL_BRIDGE_SLOT_SH.
# Logs hold slot names, ages, task ids and prompt hashes only: no passwords, no prompt text, no paths.
set -u
H=${MCTL_BRIDGE_HOME:-$HOME/mctl-bridge}
HERE=$(dirname "$0")
CLI=${MCTL_BRIDGE_CLI:-$H/mctl-bridge}
SLOT_SH=${MCTL_BRIDGE_SLOT_SH:-$H/slot.sh}
LIVENESS=$HERE/slot-liveness.py
STALE_S=${MCTL_BRIDGE_STALE_S:-90}
TRIES=${MCTL_BRIDGE_AUTOSTART_TRIES:-60}
REG_TRIES=${MCTL_BRIDGE_AUTOSTART_REG_TRIES:-12}
INTERVAL=${MCTL_BRIDGE_AUTOSTART_INTERVAL_S:-5}
LOG=${MCTL_BRIDGE_AUTOSTART_LOG:-$HOME/Library/Logs/mctl-bridge/slot-autostart.log}
LOG_MAX=${MCTL_BRIDGE_AUTOSTART_LOG_MAX:-1048576}
export MCTL_BRIDGE_CLI=$CLI

mkdir -p "$(dirname "$LOG")" 2>/dev/null && chmod 700 "$(dirname "$LOG")" 2>/dev/null
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt "$LOG_MAX" ]; then mv -f "$LOG" "$LOG.1" 2>/dev/null; fi
say() {
  line=$(printf '%s slot-autostart: %s' "$(date -u +%FT%TZ)" "$*")
  printf '%s\n' "$line"
  ( umask 077; printf '%s\n' "$line" >> "$LOG" ) 2>/dev/null
}

rc=0
note() { # note <code>: keep the worst exit by precedence 2 > 3 > 1 > 0
  case "$rc:$1" in
    2:*) ;;
    *:2) rc=2 ;;
    3:*) ;;
    *:3) rc=3 ;;
    *:1) rc=1 ;;
  esac
}

# One run at a time (a manual run and the launchd job could overlap): a lock directory with the
# owner's pid; a lock whose pid is gone is stale and is taken over.
LOCK=$H/run/slot-autostart.lock
mkdir -p "$H/run" 2>/dev/null
if ! mkdir "$LOCK" 2>/dev/null; then
  other=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
    say "another run is active (pid $other); nothing done"
    exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || { say "cannot take the run lock $LOCK"; exit 2; }
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT HUP INT TERM

CFG=${MCTL_BRIDGE_AUTOSTART_SLOTS:-}
[ -n "$CFG" ] || { say "UNKNOWN MCTL_BRIDGE_AUTOSTART_SLOTS is not set (expected: a=<repo dir> b=<repo dir>)"; exit 2; }
NAMES=""
for pair in $CFG; do
  case $pair in
    *=*) n=${pair%%=*}; d=${pair#*=} ;;
    *) say "UNKNOWN bad entry in MCTL_BRIDGE_AUTOSTART_SLOTS (want slot=dir)"; exit 2 ;;
  esac
  case $n in ''|-*|*[!a-z0-9-]*) say "UNKNOWN bad slot name in MCTL_BRIDGE_AUTOSTART_SLOTS"; exit 2 ;; esac
  [ -n "$d" ] || { say "UNKNOWN slot $n has no repo dir"; exit 2; }
  NAMES="${NAMES:+$NAMES,}$n"
done

# classify: fills $rows with "<slot> <state> <detail>" lines. Returns 2 when the read was not clean;
# $rows then holds the one UNKNOWN line saying why.
rows=""
classify() {
  rows=$(python3 -I "$LIVENESS" classify --stale-s "$STALE_S" --slots "$NAMES" 2>/dev/null)
  st=$?
  if [ "$st" -ne 0 ]; then rows=${rows:-UNKNOWN the slot state could not be read}; return 2; fi
  return 0
}
state_of() { printf '%s\n' "$rows" | awk -v s="$1" '$1 == s { print $2; exit }'; }
detail_of() { printf '%s\n' "$rows" | awk -v s="$1" '$1 == s { $1 = ""; $2 = ""; sub(/^ +/, ""); print; exit }'; }

# 1. wait (bounded) until the bridge answers.
i=0
while :; do
  if classify; then break; fi
  i=$((i + 1))
  if [ "$i" -ge "$TRIES" ]; then
    say "UNKNOWN the bridge did not answer 'sessions' cleanly after $TRIES tries ${INTERVAL}s apart (last: ${rows#UNKNOWN }); no slot was touched"
    exit 2
  fi
  sleep "$INTERVAL"
done
say "bridge ready after $((i + 1)) read(s)"

running() { "$SLOT_SH" list 2>/dev/null | grep -qx "$1"; }

# the pending-dialog check after a start: prints "pending <kind> <hash>", "none" or "unknown"
dialog() {
  "$SLOT_SH" prompt "$1" 2>/dev/null | python3 -I -c '
import json, sys
try:
    d = json.loads(sys.stdin.read().strip().splitlines()[-1])
    if d["pending"] is True:
        p = d.get("prompt") or {}
        print("pending", str(p.get("kind", "?"))[:20], str(d.get("hash") or "?")[:12])
    elif d["pending"] is False:
        print("none")
    else:
        print("unknown")
except Exception:
    print("unknown")
'
}

for pair in $CFG; do
  n=${pair%%=*}; d=${pair#*=}
  classify || { say "$rows"; note 2; continue; }
  st=$(state_of "$n"); det=$(detail_of "$n")
  case $st in
    live) say "slot $n live ($det): untouched"; continue ;;
    hold) say "slot $n HOLD ($det): not live but a task is still in flight; not restarted, run 'mctl-bridge sweep' or ask the operator"; note 1; continue ;;
    dead|absent) ;;
    *) say "UNKNOWN slot $n: unexpected state '$st'"; note 2; continue ;;
  esac
  if running "$n"; then
    # The process is there but never registered: a dialog may be waiting. Never start a second one.
    say "slot $n not live ($det) but its session is running: not started again"
  else
    say "slot $n not live ($det): starting a fresh session"
    if ! "$SLOT_SH" start "$n" "$d" >/dev/null 2>&1; then
      say "slot $n start FAILED (slot.sh start exited non-zero)"; note 1; continue
    fi
  fi
  j=0; reg=no
  while [ "$j" -lt "$REG_TRIES" ]; do
    if classify && [ "$(state_of "$n")" = live ]; then reg=yes; break; fi
    j=$((j + 1)); sleep "$INTERVAL"
  done
  if [ "$reg" = yes ]; then say "slot $n started and registered"; continue; fi
  set -- $(dialog "$n")
  case ${1:-unknown} in
    pending) say "slot $n NEEDS-DIALOG kind=$2 hash=$3: waiting for the orchestrator or the operator, nothing was pressed"; note 3 ;;
    none) say "slot $n did not register within $REG_TRIES tries and shows no dialog; left as it is"; note 1 ;;
    *) say "UNKNOWN slot $n did not register and its screen could not be read"; note 2 ;;
  esac
done
exit "$rc"
