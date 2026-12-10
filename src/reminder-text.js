// n8n Code node "Reminder text" (run once for all items).
// Input: appointments just claimed for a reminder (reminded_at was set in the same statement, so each
// appointment is reminded at most once even if two maintenance runs overlap).
const config = $('Config').first().json;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

return $input.all().map((item, i) => {
  const a = item.json;
  const when = humanWhen(parseLocal(a.start_local));
  return {
    json: {
      appointmentId: Number(a.id),
      chatId: Number(a.chat_id),
      text: `Reminder: your ${esc(a.service)} at ${esc(config.businessName)} is on ${when} (booking #${a.id}). `
        + `Can't make it? Reply "cancel" (free until ${config.cancelNoticeMinutes} minutes before) or call ${esc(config.businessPhone)}.`,
    },
    pairedItem: { item: i },
  };
});
