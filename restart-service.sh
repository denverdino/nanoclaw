#!/usr/bin/env bash
set -euo pipefail

pnpm run build

MATCH="nanoclaw"

labels="$(launchctl list | grep "$MATCH" | awk '{print $3}')"

if [ -z "$labels" ]; then
  echo "No launchctl entries found matching: $MATCH"
  exit 0
fi

echo "$labels" | while read -r label; do
  [ -z "$label" ] && continue
  echo "Restarting: $label"
  launchctl kickstart -k gui/$(id -u)/"$label"
done

echo "Done."