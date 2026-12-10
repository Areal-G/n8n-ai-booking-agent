// n8n Code node "Booking result" (run once for all items).
// Turns the outcome of book_slot() (db/init.sql) into the tool's answer for the model.
// Output: { result (what the model sees), startCalendarSync (create a Google Calendar event?), appointmentId }.
const config = $('Config').first().json;
const p = $('Validate tool call').first().json.params;
const when = humanWhen(parseLocal(p.start));

const MESSAGES = {
  slot_taken: `${when} was just taken by another customer. Check availability again and offer other times.`,
  overlaps_own: `The customer already has a booking that overlaps ${when}. Use my_bookings to see it.`,
  too_many: `The customer already has ${config.maxActiveBookings} upcoming bookings, the most we hold per person. Cancel one first, or ask a person.`,
};

const out = [];
for (const item of $input.all()) {
  const r = item.json;
  if (r.outcome === 'booked' || r.outcome === 'already_booked') {
    out.push({
      json: {
        result: {
          ok: true,
          booking_id: Number(r.appointment_id),
          service: p.serviceName,
          starts: when,
          price: money(p.priceCents, config.currency),
          with: r.staff_name,
          name: p.name,
          ...(r.outcome === 'already_booked' ? { note: 'This booking already existed; nothing new was booked.' } : {}),
        },
        startCalendarSync: r.outcome === 'booked',
        appointmentId: Number(r.appointment_id),
      },
    });
  } else {
    out.push({
      json: {
        result: { ok: false, error: r.outcome || 'unknown', message: MESSAGES[r.outcome] || 'The booking failed.' },
        startCalendarSync: false,
        appointmentId: null,
      },
    });
  }
}
return out;
