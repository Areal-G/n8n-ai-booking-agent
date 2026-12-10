#!/bin/sh
# Runs inside the n8n container:  docker compose exec n8n sh /scripts/setup.sh
# 1. creates the six credentials from .env (n8n encrypts them on import)
# 2. imports the six workflows and publishes them (n8n 3 only runs published workflows, sub-workflows included)
set -e

node -e '
const e = process.env;
const creds = [
  { id: "cred-telegram-secret", name: "Telegram webhook secret", type: "httpHeaderAuth",
    data: { name: "X-Telegram-Bot-Api-Secret-Token", value: e.TELEGRAM_WEBHOOK_SECRET } },
  { id: "cred-admin-secret", name: "Admin webhook secret", type: "httpHeaderAuth",
    data: { name: "X-Admin-Secret", value: e.ADMIN_WEBHOOK_SECRET } },
  { id: "cred-telegram", name: "Telegram bot", type: "telegramApi",
    data: { accessToken: e.TELEGRAM_BOT_TOKEN, baseUrl: e.TELEGRAM_API_BASE || "https://api.telegram.org" } },
  { id: "cred-anthropic", name: "Anthropic", type: "anthropicApi",
    data: { apiKey: e.ANTHROPIC_API_KEY, url: e.ANTHROPIC_BASE_URL || "https://api.anthropic.com" } },
  { id: "cred-postgres", name: "Booking database", type: "postgres",
    data: { host: "postgres", port: 5432, database: "booking", user: e.POSTGRES_USER, password: e.POSTGRES_PASSWORD, ssl: "disable" } },
  // Against the real Google API: open this credential in the n8n UI and click "Sign in with Google".
  { id: "cred-google-calendar", name: "Google Calendar", type: "googleCalendarOAuth2Api",
    data: { clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET,
            oauthTokenData: e.GOOGLE_ACCESS_TOKEN ? { access_token: e.GOOGLE_ACCESS_TOKEN, token_type: "Bearer" } : undefined } },
];
for (const c of creds) {
  const missing = Object.entries(c.data).filter(([k, v]) => v === undefined && k !== "oauthTokenData").map(([k]) => k);
  if (missing.length) { console.error("missing .env value for " + c.name + ": " + missing.join(", ")); process.exit(1); }
}
require("fs").writeFileSync("/tmp/creds.json", JSON.stringify(creds));
'
# On a brand-new instance n8n creates its encryption key a moment after it reports healthy: retry until it exists.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if n8n import:credentials --input=/tmp/creds.json 2>/tmp/import.log; then break; fi
  if [ "$i" = 10 ]; then cat /tmp/import.log; exit 1; fi
  sleep 3
done
rm -f /tmp/creds.json

n8n import:workflow --separate --input=/workflows
# Callees first: the error workflow, then the sub-workflows, then the workflows with triggers.
for id in BookErrorAlert001 BookCalendar00001 BookTools00000001 BookProcessMsg001 BookMaintenance01 BookIntake0000001; do
  n8n publish:workflow --id=$id
done

echo
echo "Done. Telegram webhook: http://localhost:5680/webhook/telegram (give n8n a few seconds)."
echo "Calls to the stand-in APIs: http://localhost:4012/__calls"
echo "Numbers: docker compose exec postgres psql -U n8n booking -c 'select * from bot_daily'"
