#!/bin/sh
# Points your Telegram bot at this n8n, with the secret Telegram must send back on every update.
# Usage (reads .env):  sh scripts/set-telegram-webhook.sh
# Needs: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, WEBHOOK_URL (public https URL of n8n, ending in /).
set -e
cd "$(dirname "$0")/.."
get() { grep -E "^$1=" .env | tail -n 1 | cut -d= -f2-; } # .env values may contain spaces: do not source it
TELEGRAM_BOT_TOKEN=$(get TELEGRAM_BOT_TOKEN)
TELEGRAM_WEBHOOK_SECRET=$(get TELEGRAM_WEBHOOK_SECRET)
WEBHOOK_URL=$(get WEBHOOK_URL)
api=$(get TELEGRAM_API_BASE)
case "$api" in https://*) ;; *) api=https://api.telegram.org ;; esac # the mock URL in .env is for local tests only
url="${WEBHOOK_URL%/}/webhook/telegram"
case "$url" in https://*) ;; *) echo "WEBHOOK_URL must be public https (Telegram refuses http): $url"; exit 1 ;; esac

curl -sS "$api/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  --data-urlencode "url=$url" \
  --data-urlencode "secret_token=$TELEGRAM_WEBHOOK_SECRET" \
  --data-urlencode 'allowed_updates=["message"]' \
  --data-urlencode "max_connections=40" \
  --data-urlencode "drop_pending_updates=false"
echo
curl -sS "$api/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
echo
