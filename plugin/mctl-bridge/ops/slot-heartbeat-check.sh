#!/bin/sh
# Slot heartbeat check for an external monitor or launchd. One status line on stdout.
#
#   MCTL_BRIDGE_CHECK_SLOTS=a,b slot-heartbeat-check.sh
#
# Exit status: 0 OK      every named slot is registered and its heartbeat is fresh
#              1 STALE   a named slot is absent, not registered or its heartbeat is older than the limit
#              2 UNKNOWN the state could not be read (CLI failed, timed out, stdout not exactly one JSON
#                        document, an empty slot list, a record with missing fields, no slots named).
#                        2 is never "healthy": alert on any non-zero status.
#
# Environment:
#   MCTL_BRIDGE_CHECK_SLOTS     REQUIRED, comma list of the slots that must be live. Only these count.
#   MCTL_BRIDGE_CLI             the bridge CLI to ask (default: mctl-bridge next to this script). From a
#                               host other than the bridge host, point it at a wrapper that runs
#                               `mctl-bridge "$@"` where the bridge runs; this script adds no transport.
#   MCTL_BRIDGE_STALE_S         heartbeat age limit in seconds (default 90; adapters beat every 10 s)
#   MCTL_BRIDGE_READING_TIMEOUT seconds the one CLI call may take (default 20)
# No notification is sent from here: the caller turns the exit status into an alert.
exec /usr/bin/env python3 -I "$(dirname "$0")/slot-liveness.py" check "$@"
