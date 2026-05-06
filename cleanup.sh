#!/usr/bin/env bash
set -euo pipefail

MATCH="nanoclaw"
AGENTS_DIR="$HOME/Library/LaunchAgents"

labels="$(launchctl list | grep "$MATCH" | awk '{print $3}')"

if [ -z "$labels" ]; then
  echo "No launchctl entries found matching: $MATCH"
  exit 0
fi

echo "$labels" | while read -r label; do
  [ -z "$label" ] && continue

  plist="$AGENTS_DIR/$label.plist"

  echo "Found label: $label"

  if [ -f "$plist" ]; then
    echo "Unloading: $plist"
    launchctl unload "$plist" 2>/dev/null || true

    echo "Removing: $plist"
    rm -f "$plist"
  else
    echo "Plist not found at: $plist"
    echo "Trying to remove by label instead..."

    launchctl remove "$label" 2>/dev/null || true
  fi
done

rm -fr logs
rm -fr groups
rm -fr data

echo "Done."
