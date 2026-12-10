// n8n Code node "Final reply" (run once for all items).
// Turns the agent's answer into the Telegram reply. The model's text is untrusted output:
//   * HTML-escaped, because replies go out with parse_mode HTML (a stray "<" or "_" would make Telegram reject it);
//   * capped at 3500 characters (Telegram's limit is 4096);
//   * an empty answer or an agent failure (Claude down, max iterations) becomes a safe fallback, flagged in "failed".
const config = $('Config').first().json;
const prompt = $('Build prompt').first().json;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MAX = 3500;

const out = [];
for (const item of $input.all()) {
  const a = item.json;
  let text = typeof a.output === 'string' ? a.output : '';
  text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const failed = Boolean(a.error) || text === '';
  if (failed) {
    text = `Sorry, I can't answer right now. Please try again in a few minutes, or call us on ${config.businessPhone}.`;
  }
  if (text.length > MAX) text = `${text.slice(0, MAX - 1).trimEnd()}…`;
  out.push({
    json: {
      chatId: prompt.chatId,
      updateId: prompt.updateId,
      route: 'agent',
      reply: esc(text),
      failed,
      error: a.error ? String(a.error).slice(0, 300) : null,
    },
  });
}
return out;
