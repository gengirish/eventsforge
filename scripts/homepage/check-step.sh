#!/usr/bin/env bash
# Homepage QA: production-build against the local DB, serve on :3200, screenshot + checks.
# Usage: scripts/homepage/check-step.sh <label>   (outputs to $SHOTS, default /tmp/ef-shots)
set -e
cd "$(dirname "$0")/../.."
export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@localhost:55987/eventsforge}"
export DIRECT_URL="$DATABASE_URL"
fuser -k 3200/tcp 2>/dev/null || true
# Google Fonts fetches occasionally flake in sandboxes; retry the build up to 3 times.
for i in 1 2 3; do
  npm run build > "${BUILD_LOG:-/tmp/ef-build.log}" 2>&1 && break
  [ "$i" = 3 ] && { tail -30 "${BUILD_LOG:-/tmp/ef-build.log}"; exit 1; }
done
scripts/homepage/serve.sh
PW_CHROMIUM="${PW_CHROMIUM:-/opt/pw-browsers/chromium-1243/chrome-linux64/chrome}" \
  node scripts/homepage/shoot.mjs http://localhost:3200 "${SHOTS:-/tmp/ef-shots}" "$1"
