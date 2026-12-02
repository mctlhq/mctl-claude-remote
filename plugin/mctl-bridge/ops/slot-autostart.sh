#!/bin/sh
# Start the Claude slots after a host (re)boot. See slot-autostart.py for the full contract.
exec /usr/bin/env python3 -I "$(dirname "$0")/slot-autostart.py" "$@"
