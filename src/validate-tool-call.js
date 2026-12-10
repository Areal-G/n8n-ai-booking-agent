// n8n Code node "Validate tool call" (run once for all items). Reads the call from the trigger node "Tool call".
// Every tool the agent calls lands here first. The model's arguments are untrusted input: this node checks them
// against the business rules and either answers straight away (route "respond", e.g. outside opening hours) or
// passes clean parameters to the SQL for that tool. Nothing here depends on what the model "meant".
//
// chatId does NOT come from the model: the agent workflow fills it from the Telegram update, so a tool can only
// ever read or change the bookings of the chat that is talking.
const config = $('Config').first().json;
const biz = $('Load business').first().json;
const services = biz.services || [];
const hours = biz.hours || [];

const now = parseLocal(config.nowLocal);
const step = Number(config.slotStepMinutes);
const earliest = now + Number(config.minLeadMinutes);
const latest = startOfDay(now) + (Number(config.maxDaysAhead) + 1) * 1440;

const fail = (error, message, extra = {}) => ({ route: 'respond', result: { ok: false, error, message, ...extra } });
const intervalsOn = (day) => hours
  .filter((h) => Number(h.weekday) === isoWeekday(day))
  .map((h) => ({ from: day + hhmm(h.opens), to: day + hhmm(h.closes) }))
  .sort((a, b) => a.from - b.from);
const hoursText = (day) => {
  const list = intervalsOn(day).map((i) => `${toTime(i.from)}-${toTime(i.to)}`);
  return list.length ? `open ${list.join(' and ')}` : 'closed';
};

function findService(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return null;
  return services.find((s) => s.code === v)
    || services.find((s) => s.name.toLowerCase() === v)
    || services.find((s) => s.code === v.replace(/[\s+&-]+/g, '_'))
    || null;
}
const serviceList = () => services.map((s) => s.code).join(', ');

function resolveDate(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'today') return startOfDay(now);
  if (v === 'tomorrow') return startOfDay(now) + 1440;
  const d = parseLocal(v.slice(0, 10));
  return d === null ? null : startOfDay(d);
}

function checkAvailability(a) {
  const service = findService(a.service);
  if (!service) return fail('unknown_service', `Unknown service "${a.service ?? ''}". Use one of: ${serviceList()}.`);
  const day = resolveDate(a.date);
  if (day === null) return fail('invalid_date', 'The date must look like 2026-12-15.');
  if (day < startOfDay(now)) return fail('past_date', `${humanDay(day)} is in the past.`);
  if (day >= latest) return fail('too_far', `We take bookings up to ${config.maxDaysAhead} days ahead.`);
  const open = intervalsOn(day);
  if (!open.length) return fail('closed', `We are closed on ${WEEKDAYS[isoWeekday(day) - 1]}s. Opening hours: ${describeHours(hours)}.`);
  const candidates = [];
  for (const i of open) {
    for (let t = i.from; t + service.duration_min <= i.to; t += step) {
      if (t >= earliest) candidates.push(t);
    }
  }
  return {
    route: 'availability',
    params: {
      serviceId: service.id,
      serviceName: service.name,
      duration: service.duration_min,
      date: toDate(day),
      day: humanDay(day),
      dayStart: toLocal(day),
      dayEnd: toLocal(day + 1440),
      candidates: candidates.map(toLocal),
      hoursText: hoursText(day),
    },
  };
}

function bookAppointment(a) {
  const service = findService(a.service);
  if (!service) return fail('unknown_service', `Unknown service "${a.service ?? ''}". Use one of: ${serviceList()}.`);
  const start = parseLocal(a.start);
  if (start === null || !/[T ]\d{2}:\d{2}/.test(String(a.start))) {
    return fail('invalid_start', 'The start must be a local date and time like 2026-12-15T10:30.');
  }
  const end = start + service.duration_min;
  const day = startOfDay(start);
  if (start < now) return fail('past_time', `${humanWhen(start)} is in the past.`);
  if (start < earliest) return fail('too_soon', `Bookings need at least ${config.minLeadMinutes} minutes notice. Call us on ${config.businessPhone} for today.`);
  if (start >= latest) return fail('too_far', `We take bookings up to ${config.maxDaysAhead} days ahead.`);
  const open = intervalsOn(day);
  if (!open.some((i) => start >= i.from && end <= i.to)) {
    return fail('outside_hours', `${service.name} at ${toTime(start)} on ${humanDay(day)} does not fit our opening hours (${hoursText(day)}; it takes ${service.duration_min} min).`);
  }
  if ((start - day) % step !== 0) {
    return fail('off_grid', `Appointments start every ${step} minutes (for example ${toTime(start - ((start - day) % step))}).`);
  }
  const name = String(a.name ?? '').replace(/\s+/g, ' ').trim();
  if (!/^[\p{L}][\p{L} .'-]{1,59}$/u.test(name)) return fail('invalid_name', 'I need the customer\'s name (letters only, 2 to 60 characters).');
  const phone = String(a.phone ?? '').replace(/[\s().-]/g, '');
  if (!/^\+?\d{7,15}$/.test(phone)) return fail('invalid_phone', 'I need a valid phone number, for example +31 6 1234 5678.');
  return {
    route: 'book',
    params: { serviceId: service.id, serviceName: service.name, start: toLocal(start), name, phone, priceCents: service.price_cents },
  };
}

function cancelBooking(a) {
  const id = Number(String(a.booking_id ?? '').replace(/^#/, '').trim());
  if (!Number.isSafeInteger(id) || id <= 0) return fail('invalid_booking_id', 'Use a booking number from my_bookings.');
  return { route: 'cancel', params: { bookingId: id } };
}

function handoff(a) {
  const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'Customer asked for a person';
  return { route: 'handoff', params: { reason } };
}

const TOOLS = {
  list_services: () => ({
    route: 'respond',
    result: {
      ok: true,
      services: services.map((s) => ({ code: s.code, name: s.name, minutes: s.duration_min, price: money(s.price_cents, config.currency) })),
      opening_hours: describeHours(hours),
    },
  }),
  check_availability: checkAvailability,
  book_appointment: bookAppointment,
  my_bookings: () => ({ route: 'my_bookings', params: {} }),
  cancel_booking: cancelBooking,
  handoff_to_human: handoff,
};

const out = [];
for (const item of $('Tool call').all()) {
  const a = item.json;
  const chatId = Number(a.chatId);
  const tool = String(a.tool ?? '');
  let decision;
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    decision = fail('internal', 'Missing chat context.');
  } else if (!Object.hasOwn(TOOLS, tool)) {
    decision = fail('unknown_tool', `Unknown tool "${tool}".`);
  } else {
    decision = TOOLS[tool](a);
  }
  out.push({ json: { tool, chatId, params: {}, ...decision } });
}
return out;
