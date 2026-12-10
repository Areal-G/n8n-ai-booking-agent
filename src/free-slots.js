// n8n Code node "Free slots" (run once for all items).
// Input: the booked appointments of that day (one row per appointment, or one empty item when there are none).
// A start time is free when at least one staff member has nothing overlapping [start, start + duration).
// This is advice for the model; the final word is the exclusion constraint when book_appointment inserts.
const p = $('Validate tool call').first().json.params;
const staff = ($('Load business').first().json.staff || []).map((s) => Number(s.id));
const MAX_LISTED = 16;

const busy = $input.all().map((i) => i.json).filter((r) => r.staff_id != null)
  .map((r) => ({ staff: Number(r.staff_id), from: parseLocal(r.start_local), to: parseLocal(r.end_local) }));

const free = p.candidates.map(parseLocal).filter((t) => staff.some((s) =>
  !busy.some((b) => b.staff === s && b.from < t + p.duration && t < b.to)));

const result = {
  ok: true,
  service: p.serviceName,
  date: p.date,
  day: p.day,
  hours: p.hoursText,
  free: free.slice(0, MAX_LISTED).map(toTime),
};
if (free.length > MAX_LISTED) result.more = `${free.length - MAX_LISTED} more later that day`;
if (!free.length) result.message = `No free times left for ${p.serviceName} on ${p.day}. Try another day.`;
return [{ json: result }];
