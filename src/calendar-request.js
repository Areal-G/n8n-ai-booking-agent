// n8n Code node "Calendar request" (run once for all items).
// Input: one claimed appointment. Decides what Google Calendar needs:
//   booked    -> create the event, with the id we chose at booking time (a retry gets 409 instead of a duplicate)
//   cancelled -> delete that event (404/410 = already gone, also fine)
// Times are sent as local wall-clock time plus the time zone name; Google applies the zone rules.
const config = $('Config').first().json;

const out = [];
for (const item of $input.all()) {
  const a = item.json;
  const base = { appointmentId: Number(a.id), eventId: a.calendar_event_id, attempt: Number(a.calendar_attempts) };
  if (a.status === 'cancelled') {
    out.push({ json: { ...base, action: 'delete' } });
    continue;
  }
  out.push({
    json: {
      ...base,
      action: 'create',
      event: {
        id: a.calendar_event_id,
        summary: `${a.service_name}: ${a.customer_name}`,
        description: `Booked via the Telegram assistant.\nBooking #${a.id}\nCustomer: ${a.customer_name}, ${a.customer_phone}\nWith: ${a.staff_name}`,
        start: { dateTime: `${a.start_local}:00`, timeZone: config.timezone },
        end: { dateTime: `${a.end_local}:00`, timeZone: config.timezone },
        extendedProperties: { private: { bookingId: String(a.id), source: 'n8n-ai-booking-agent' } },
        reminders: { useDefault: true },
      },
    },
  });
}
return out;
