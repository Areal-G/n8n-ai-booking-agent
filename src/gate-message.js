// n8n Code node "Gate message" (run once for all items).
// Everything that can be decided without the model is decided here, before any tokens are spent:
//   agent         -> the AI agent answers
//   welcome       -> /start or /help: a fixed greeting (no model call)
//   paused        -> a person took over this chat (handoff_to_human): stay silent
//   rate_limited  -> more than RATE_LIMIT_PER_MINUTE messages in 60 s: one notice, then silence
//   too_long      -> longer than MAX_MESSAGE_CHARS: refused with a short note
//   unsupported   -> stickers, photos, voice...: the bot only reads text
//   gave_up       -> this message already failed MAX_ATTEMPTS times: apologise and stop retrying
//   staff_resume  -> "/resume <chat id>" from the staff group un-pauses a chat
//   staff_ignored -> anything else said in the staff group
// "reply" is HTML-escaped (replies are sent with parse_mode HTML).
const config = $('Config').first().json;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const out = [];
for (const item of $input.all()) {
  const m = item.json;
  const chatId = Number(m.chat_id);
  const text = String(m.text ?? '');
  const base = { chatId, updateId: Number(m.update_id), text, firstName: m.first_name || '', attempt: Number(m.attempts) };
  const res = (route, reply = null, extra = {}) => out.push({ json: { ...base, route, reply: reply && esc(reply), ...extra } });

  if (String(chatId) === String(config.staffChatId)) {
    const cmd = text.trim().match(/^\/resume(?:@\w+)?(?:\s+(-?\d+))?$/i);
    if (!cmd) { res('staff_ignored'); continue; }
    if (!cmd[1]) { res('staff_resume', 'Usage: /resume <chat id>'); continue; }
    res('staff_resume', null, { resumeChatId: Number(cmd[1]) });
    continue;
  }
  if (Number(m.attempts) > config.maxAttempts) {
    res('gave_up', `Sorry, something went wrong on our side. Please call us on ${config.businessPhone}.`);
    continue;
  }
  if (m.paused === true) { res('paused'); continue; }
  const recent = Number(m.recent_count);
  if (recent > config.rateLimitPerMinute) {
    res('rate_limited', recent === config.rateLimitPerMinute + 1
      ? 'You are sending messages faster than I can read them. Please wait a minute and send one message with everything you need.'
      : null);
    continue;
  }
  if (m.kind !== 'text') { res('unsupported', 'I can only read text messages. Please type your request.'); continue; }
  if (Number(m.text_length) > config.maxMessageChars) {
    res('too_long', `That message is too long for me (over ${config.maxMessageChars} characters). Please send a shorter one.`);
    continue;
  }
  if (/^\/(start|help)\b/i.test(text.trim())) {
    res('welcome', `Hi${base.firstName ? ` ${base.firstName}` : ''}! I am the booking assistant of ${config.businessName}. `
      + 'I can tell you about our services and prices, find a free time, book it, and show or cancel your bookings. '
      + 'Try: "Book a haircut tomorrow at 10". Type "talk to a person" any time to reach our team.');
    continue;
  }
  res('agent');
}
return out;
