// n8n Code node "Cancel result" (run once for all items).
// The SQL only touches a booking when id AND chat_id match. A booking of another chat looks exactly like one that
// does not exist ("not_found"), so the tool never confirms that someone else's booking number is real.
const config = $('Config').first().json;

const MESSAGES = {
  not_found: 'There is no booking with that number for this customer. Use my_bookings to see their bookings.',
  already_cancelled: 'That booking was already cancelled.',
  in_past: 'That appointment is in the past.',
  too_late: `Free cancellation ends ${config.cancelNoticeMinutes} minutes before the start. Offer to connect the customer with a person.`,
};

const out = [];
for (const item of $input.all()) {
  const r = item.json;
  if (r.outcome === 'cancelled') {
    out.push({
      json: {
        result: { ok: true, booking_id: Number(r.id), service: r.service, starts: humanWhen(parseLocal(r.start_local)) },
        startCalendarSync: true, // delete the Google Calendar event
        appointmentId: Number(r.id),
      },
    });
  } else {
    out.push({
      json: {
        result: { ok: false, error: r.outcome, message: MESSAGES[r.outcome] || 'The booking could not be cancelled.' },
        startCalendarSync: false,
        appointmentId: null,
      },
    });
  }
}
return out;
