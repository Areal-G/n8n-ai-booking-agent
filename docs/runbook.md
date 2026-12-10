# Runbook

Commands assume the Docker setup from the README. SQL runs in the booking database:

```sh
docker compose exec postgres psql -U n8n booking
```

## Daily check

```sql
SELECT * FROM bot_daily LIMIT 7;                                   -- messages, guards, handoffs, failures, speed, bookings
SELECT * FROM workflow_errors ORDER BY id DESC LIMIT 20;           -- what failed and where
SELECT count(*) FROM updates WHERE status IN ('pending', 'processing') AND received_at < now() - interval '2 minutes';
SELECT id, calendar_status, calendar_attempts, calendar_error FROM appointments
 WHERE calendar_status = 'failed' ORDER BY id;                     -- bookings not yet in Google Calendar
```

All four should be small or empty. Every failure also reaches the staff Telegram group.

## Incidents

### Customers say the bot does not answer

1. Is Telegram delivering? `curl https://api.telegram.org/bot<TOKEN>/getWebhookInfo`.
   `last_error_message` and `pending_update_count` show delivery problems. A 403 there means the secret in
   Telegram differs from `TELEGRAM_WEBHOOK_SECRET`: run `sh scripts/set-telegram-webhook.sh` again.
2. Are messages stuck? The query above. Stuck messages with an expired lease are restarted by Maintenance every
   minute; to force it now:
   `curl -X POST <n8n>/webhook/booking-maintenance -H "X-Admin-Secret: <secret>" -H 'content-type: application/json' -d '{"force":true}'`
3. Is the chat paused? `SELECT chat_id, paused_until, pause_reason FROM chats WHERE paused_until > now();`
   A person took over; staff send `/resume <chat id>` in the staff group, or:
   `UPDATE chats SET paused_until = NULL WHERE chat_id = <id>;`
4. Rate limited? `SELECT route, count(*) FROM updates WHERE chat_id = <id> AND received_at > now() - interval '10 minutes' GROUP BY 1;`

### Claude is down or slow

The agent node continues on error: the customer gets "Sorry, I can't answer right now ... call us", the update is
marked `agent_failed` in `updates.route`. On 5xx/529 the Claude client first retries with exponential backoff
(about 7 attempts over ~110 s); 4xx errors (bad key, unpaid account) fail at once. Nothing to replay: the
customer can simply write again. Check the key and the Anthropic status page. `LEASE_SECONDS` (300) must stay
above the worst retry time, otherwise a second run could take the chat while the first is still waiting.

### Google Calendar is failing

Bookings are unaffected: Postgres is the source of truth and customers are confirmed regardless. Failed syncs
retry with backoff (1, 2, 4, ... 60 min). After `CALENDAR_MAX_ATTEMPTS` the staff group gets "Calendar sync gave
up for booking #N". Fix the cause (expired Google token: reconnect the *Google Calendar* credential in n8n), then
put them back in the queue:

```sql
UPDATE appointments SET calendar_attempts = 0, calendar_next_attempt_at = now() WHERE calendar_status = 'failed';
```

Retries cannot create duplicates: each appointment has a fixed `calendar_event_id`, and Google answers 409 for an
id that already exists, which the sync treats as success.

### "Reply not delivered" in the staff group

Telegram refused the reply three times (usually 403: the customer blocked the bot). The update is `failed` and is
not retried. Nothing to do unless it happens for many chats (then check the bot token).

### A workflow failed (error alert)

The alert links to the n8n execution. The message is retried automatically once its lease expires (up to
`MAX_ATTEMPTS`, after which the customer gets an apology with the shop's phone number). Booking tool failures are
reported to the model as a tool error, so the customer still gets an answer.

### Double booking reported

It cannot happen at the database level (`appointments_no_overlap`). Check whether two staff members are active
(`SELECT * FROM staff WHERE active;`): then two overlapping bookings are correct, one per person.

## Routine changes

| Change | Where |
|---|---|
| Prices, durations, add or retire a service | `UPDATE services ...` / `INSERT INTO services ...` / `active = false` |
| Opening hours, holidays | `opening_hours` rows (no row for a weekday = closed). For a one-off closed day, book a block for each active staff member or set the staff inactive that day |
| Add a barber | `INSERT INTO staff (name) VALUES ('Sam');` doubles capacity immediately |
| Lead time, booking horizon, cancellation notice, limits | `.env`, then `docker compose up -d` (n8n reads `$env` on every run) |
| System prompt wording | `src/build-prompt.js`, then `npm run build` and re-import (`docker compose exec n8n sh /scripts/setup.sh`) |

## Secrets

| Secret | Rotate by |
|---|---|
| `TELEGRAM_WEBHOOK_SECRET` | change `.env`, re-run `setup.sh` (updates the credential), then `set-telegram-webhook.sh` |
| `TELEGRAM_BOT_TOKEN` | @BotFather `/revoke`, update `.env`, `setup.sh`, `set-telegram-webhook.sh` |
| `ANTHROPIC_API_KEY` | Anthropic console, update `.env`, `setup.sh` |
| `ADMIN_WEBHOOK_SECRET` | update `.env`, `setup.sh` |
| Google | revoke the grant in the Google account, reconnect the credential in n8n |

n8n stores credentials encrypted with the key in the `n8n_data` volume. Back that volume up together with the
database, or set `N8N_ENCRYPTION_KEY` explicitly.

## Data and retention

- Message texts (`updates.text`) are deleted `RETENTION_DAYS` (default 90) after they were handled.
- Appointments are kept (business records). Customer name and phone live there.
- `chat_memory` (the agent's conversation memory) is not pruned automatically; prune it with
  `DELETE FROM chat_memory WHERE session_id = 'tg:<chat id>';` on a data-deletion request, together with
  `DELETE FROM updates WHERE chat_id = <id>;` and anonymising that chat's appointments.
- Backups: `docker compose exec postgres pg_dump -U n8n booking > booking.sql` (and the `n8n` database for run history).

## Upgrading n8n

The image is pinned (`n8nio/n8n:3.5.6`). To upgrade: change the tag, `docker compose up -d`, then run the full
test suite (`sh scripts/docker-test.sh`) before pointing Telegram at it. Node `typeVersion`s are pinned in
`scripts/build-workflows.mjs`, so an upgrade does not silently change node behaviour.
