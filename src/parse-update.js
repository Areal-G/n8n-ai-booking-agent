// n8n Code node "Parse update" (run once for all items).
// Telegram has already been authenticated by the webhook (X-Telegram-Bot-Api-Secret-Token).
// Decides what to do with the update:
//   route = "accept"  -> stored once (update_id is the primary key) and queued for its chat
//   route = "ignore"  -> answered 200 and dropped: not a message, from a bot, or a group that is not the staff group
//   route = "invalid" -> answered 400: not a Telegram update at all
// Telegram retries anything that is not 2xx, so everything Telegram could legitimately send gets a 200.
const config = $('Config').first().json;
const staffChatId = String(config.staffChatId || '');
const MAX_STORED = 4096; // Telegram's own message limit; longer input is refused later by the gate

const out = [];
for (const item of $input.all()) {
  const u = item.json.body || {};
  const updateId = Number(u.update_id);
  if (!Number.isSafeInteger(updateId) || updateId <= 0) {
    out.push({ json: { route: 'invalid', reason: 'update_id missing' } });
    continue;
  }
  const m = u.message;
  const chatId = Number(m?.chat?.id);
  if (!m || !Number.isSafeInteger(chatId)) {
    out.push({ json: { route: 'ignore', reason: 'not a new message (edited, callback, member update...)', updateId } });
    continue;
  }
  const isStaff = staffChatId !== '' && String(chatId) === staffChatId;
  if (m.from?.is_bot) {
    out.push({ json: { route: 'ignore', reason: 'sent by a bot', updateId } });
    continue;
  }
  if (m.chat.type !== 'private' && !isStaff) {
    out.push({ json: { route: 'ignore', reason: `${m.chat.type} chat`, updateId } });
    continue;
  }
  const raw = typeof m.text === 'string' ? m.text : '';
  const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  out.push({
    json: {
      route: 'accept',
      update: {
        updateId,
        chatId,
        isStaff,
        kind: raw ? 'text' : 'other',
        text: raw.slice(0, MAX_STORED),
        textLength: raw.length,
        firstName: clean(m.from?.first_name, 64),
        username: clean(m.from?.username, 64),
      },
    },
  });
}
return out;
