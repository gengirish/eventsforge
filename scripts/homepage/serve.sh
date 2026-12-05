#!/usr/bin/env bash
# Homepage QA: serve the current production build on :3200 against the local throwaway DB.
# E2E_BYPASS_CLERK=1 only swaps middleware so the public page renders with no Clerk key.
set -e
cd "$(dirname "$0")/../.."
fuser -k 3200/tcp 2>/dev/null || true; sleep 1
export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@localhost:55987/eventsforge}"
export DIRECT_URL="$DATABASE_URL" E2E_BYPASS_CLERK=1
nohup npx next start -p 3200 > "${SERVE_LOG:-/tmp/ef-serve.log}" 2>&1 &
for i in $(seq 1 30); do curl -sf -o /dev/null localhost:3200/ && exit 0; sleep 1; done
echo "server did not come up"; exit 1
