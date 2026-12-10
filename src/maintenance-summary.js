// n8n Code node "Summary" (run once for all items).
// What this maintenance run did. It is also the answer of the on-demand webhook.
const rows = (name) => $(name).all().map((i) => i.json).filter((r) => r.id != null || r.chat_id != null);
return [{
  json: {
    reminded: rows('Claim due reminders').map((r) => Number(r.id)),
    calendarRetried: rows('Calendar work').map((r) => Number(r.id)),
    chatsRestarted: rows('Stuck chats').map((r) => Number(r.chat_id)),
    purgedUpdates: Number($('Purge old messages').first().json.purged ?? 0),
  },
}];
