#!/bin/sh
# Runs the tests in a node:22 container, on the compose network, so no local Node is needed.
#   sh scripts/docker-test.sh            unit + end-to-end
#   sh scripts/docker-test.sh unit       unit tests only (no stack needed)
#   sh scripts/docker-test.sh e2e        end-to-end (needs: docker compose up -d --wait + scripts/setup.sh)
#   sh scripts/docker-test.sh measure [--outage]  the README "Results" numbers (empties the booking tables!)
#   sh scripts/docker-test.sh eval       a scripted conversation, printed turn by turn (empties the booking tables!)
set -e
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: keep /app as a container path
cd "$(dirname "$0")/.."
what=${1:-all}
envfile=""
[ -f .env ] && envfile="--env-file .env" # the tests read the same settings as n8n (secrets, limits, time zone)
run() {
  # shellcheck disable=SC2086
  docker run --rm --network n8n-ai-booking-agent_default $envfile -v "$PWD:/app" -w /app \
    -e N8N_URL=http://n8n:5678 -e MOCK_URL=http://mock-apis:4012 \
    node:22-alpine sh -c 'export BOOKING_DB_URL="postgres://${POSTGRES_USER:-n8n}:${POSTGRES_PASSWORD:-n8n-local-only}@postgres:5432/booking"; '"$1"
}
[ -d node_modules/pg ] || docker run --rm -v "$PWD:/app" -w /app node:22-alpine npm ci --no-audit --no-fund
case "$what" in
  unit) docker run --rm -v "$PWD:/app" -w /app node:22-alpine npm test ;;
  e2e) run "npm run test:e2e" ;;
  measure) run "node scripts/measure.mjs ${2:-}" ;;
  eval) run "node scripts/eval-conversation.mjs" ;;
  all) docker run --rm -v "$PWD:/app" -w /app node:22-alpine npm test && run "npm run test:e2e" ;;
  *) echo "usage: $0 [unit|e2e|measure|eval|all]"; exit 2 ;;
esac
