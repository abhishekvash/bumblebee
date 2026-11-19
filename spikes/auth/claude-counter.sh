#!/bin/sh
# Counts claude CLI spawns for the M0 measurement, then execs the real CLI.
echo "$(date +%s) $*" | cut -c1-200 >> "${BB_SPAWN_LOG:-/tmp/bb-claude-spawns.log}"
exec "${BB_REAL_CLAUDE:-claude}" "$@"
