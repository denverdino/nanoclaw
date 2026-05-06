#!/usr/bin/env bash
#
# Install the DingTalk adapter, persist DINGTALK_CLIENT_ID / CLIENT_SECRET
# to .env + data/env/env, and restart the service. Non-interactive — the
# operator-facing credential walkthrough lives in setup/channels/dingtalk.ts.
# Credentials come in via env vars: DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET.
#
# Emits exactly one status block on stdout (ADD_DINGTALK) at the end. All
# chatty progress messages go to stderr so setup:auto's raw-log capture sees
# the full story without cluttering the final block for the parser.
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

DINGTALK_STREAM_VERSION="dingtalk-stream@2.1.5"

emit_status() {
  local status=$1 error=${2:-}
  local already=${ADAPTER_ALREADY_INSTALLED:-false}
  echo "=== NANOCLAW SETUP: ADD_DINGTALK ==="
  echo "STATUS: ${status}"
  echo "ADAPTER_VERSION: ${DINGTALK_STREAM_VERSION}"
  echo "ADAPTER_ALREADY_INSTALLED: ${already}"
  [ -n "$error" ] && echo "ERROR: ${error}"
  echo "=== END ==="
}

log() { echo "[add-dingtalk] $*" >&2; }

if [ -z "${DINGTALK_CLIENT_ID:-}" ]; then
  emit_status failed "DINGTALK_CLIENT_ID env var not set"
  exit 1
fi
if [ -z "${DINGTALK_CLIENT_SECRET:-}" ]; then
  emit_status failed "DINGTALK_CLIENT_SECRET env var not set"
  exit 1
fi

need_install() {
  [ ! -f src/channels/dingtalk.ts ] && return 0
  ! grep -q "^import './dingtalk.js';" src/channels/index.ts 2>/dev/null && return 0
  return 1
}

ADAPTER_ALREADY_INSTALLED=true
if need_install; then
  ADAPTER_ALREADY_INSTALLED=false

  # DingTalk adapter is a native adapter created directly in the project
  # (not fetched from the channels branch). Verify the adapter file exists.
  if [ ! -f src/channels/dingtalk.ts ]; then
    emit_status failed "src/channels/dingtalk.ts not found — run /add-dingtalk skill first"
    exit 1
  fi

  # Append self-registration import if missing.
  if ! grep -q "^import './dingtalk.js';" src/channels/index.ts; then
    echo "import './dingtalk.js';" >> src/channels/index.ts
  fi

  log "Installing ${DINGTALK_STREAM_VERSION}…"
  pnpm install "${DINGTALK_STREAM_VERSION}" >&2 2>/dev/null || {
    emit_status failed "pnpm install ${DINGTALK_STREAM_VERSION} failed"
    exit 1
  }

  log "Building…"
  pnpm run build >&2 2>/dev/null || {
    emit_status failed "pnpm run build failed"
    exit 1
  }
else
  log "Adapter files already installed — skipping install phase."
fi

# Persist credentials.
touch .env
upsert_env() {
  local key=$1 value=$2
  if grep -q "^${key}=" .env; then
    awk -v k="$key" -v v="$value" \
        'BEGIN{FS=OFS="="} $1==k {print k "=" v; next} {print}' \
      .env > .env.tmp && mv .env.tmp .env
  else
    echo "${key}=${value}" >> .env
  fi
}
upsert_env DINGTALK_CLIENT_ID "$DINGTALK_CLIENT_ID"
upsert_env DINGTALK_CLIENT_SECRET "$DINGTALK_CLIENT_SECRET"

# Container reads from data/env/env (the host mounts it).
mkdir -p data/env
cp .env data/env/env

log "Restarting service so the new adapter picks up the credentials…"
# shellcheck source=setup/lib/install-slug.sh
source "$PROJECT_ROOT/setup/lib/install-slug.sh"
case "$(uname -s)" in
  Darwin)
    launchctl kickstart -k "gui/$(id -u)/$(launchd_label)" >&2 2>/dev/null || true
    ;;
  Linux)
    systemctl --user restart "$(systemd_unit)" >&2 2>/dev/null \
      || sudo systemctl restart "$(systemd_unit)" >&2 2>/dev/null \
      || true
    ;;
esac

# Give the DingTalk adapter a moment to establish the WebSocket stream
# connection before init-first-agent attempts delivery.
sleep 5

emit_status success
