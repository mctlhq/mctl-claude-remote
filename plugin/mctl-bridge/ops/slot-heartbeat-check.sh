#!/bin/sh
# Slot heartbeat check for an external monitor or launchd. One status line on stdout.
#
#   slot-heartbeat-check.sh
#
# Exit status: 0 OK      every checked slot is registered and its heartbeat is fresh
#              1 STALE   a slot is absent, not registered or its heartbeat is older than the limit
#              2 UNKNOWN the state could not be read (CLI failed, timed out, malformed output,
#                        an empty slot list). 2 is never "healthy": a caller that treats only 1
#                        as bad would miss a dead bridge, so alert on any non-zero status.
#
# Environment (all optional):
#   MCTL_BRIDGE_CLI             the bridge CLI to ask (default: mctl-bridge next to this script). From a
#                               host other than the bridge host, point it at a wrapper that runs
#                               `mctl-bridge "$@"` where the bridge runs; this script adds no transport.
#   MCTL_BRIDGE_CHECK_SLOTS     comma list of slots that must be present (default: every listed slot)
#   MCTL_BRIDGE_STALE_S         heartbeat age limit in seconds (default 90; adapters beat every 10 s)
#   MCTL_BRIDGE_READING_TIMEOUT seconds one CLI call may take (default 20)
# No notification is sent from here: the caller turns the exit status into an alert.
exec /usr/bin/env python3 -I "$(dirname "$0")/slot-liveness.py" check "$@"
