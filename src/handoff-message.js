// n8n Code node "Handoff message" (run once for all items).
// Input: the paused chat (from "Pause chat"). Builds the staff-group alert and the tool's answer for the model.
// Staff alerts are HTML (parse_mode HTML), so customer-provided text is escaped.
const config = $('Config').first().json;
const p = $('Validate tool call').first().json.params;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const out = [];
for (const item of $input.all()) {
  const c = item.json;
  const who = [c.first_name, c.username ? `@${c.username}` : ''].filter(Boolean).join(' ') || 'A customer';
  const recent = (c.recent_messages || []).map((t) => `- ${esc(String(t).slice(0, 200))}`).join('\n');
  out.push({
    json: {
      staffChatId: config.staffChatId,
      staffText: `<b>Handoff</b>: ${esc(who)} (chat <code>${c.chat_id}</code>) needs a person.\n`
        + `Reason: ${esc(p.reason)}\n${recent ? `Last messages:\n${recent}\n` : ''}`
        + `The bot is paused for this chat for ${config.handoffPauseMinutes} min. Reply to them, then send <code>/resume ${c.chat_id}</code> here.`,
      result: {
        ok: true,
        message: `A person from the team has been asked to take over. The bot will stay quiet in this chat for up to ${config.handoffPauseMinutes} minutes. Tell the customer someone will reply here soon.`,
      },
    },
  });
}
return out;
