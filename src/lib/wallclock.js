// ---- wallclock helpers (src/lib/wallclock.js, prepended by the build to the Code nodes that need it) ----
// Every time in the tools is LOCAL business time, written "YYYY-MM-DDTHH:MM". Here such a time is a number of
// minutes on a plain calendar with no time zone, so the arithmetic (weekday, + 30 min, same day?) is exact and
// needs no tz library. The conversion to and from UTC happens in Postgres (AT TIME ZONE), with real tz rules.
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-15" or "2026-12-15T10:30" (also "2026-12-15 10:30", seconds ignored) -> minutes, or null if invalid. */
function parseLocal(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const [y, mo, d, h = '00', mi = '00'] = m.slice(1);
  if (Number(h) > 23 || Number(mi) > 59) return null;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  const back = new Date(ms);
  if (back.getUTCFullYear() !== Number(y) || back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d)) return null;
  return ms / 60000;
}
const toLocal = (min) => new Date(min * 60000).toISOString().slice(0, 16); // minutes -> "YYYY-MM-DDTHH:MM"
const toDate = (min) => toLocal(min).slice(0, 10);
const toTime = (min) => toLocal(min).slice(11, 16);
const startOfDay = (min) => Math.floor(min / 1440) * 1440;
const isoWeekday = (min) => ((new Date(min * 60000).getUTCDay() + 6) % 7) + 1; // 1 = Monday ... 7 = Sunday
const hhmm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; }; // "09:30" -> 570
const humanDay = (min) => { const d = new Date(min * 60000); return `${WEEKDAYS[isoWeekday(min) - 1]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const humanWhen = (min) => `${humanDay(min)} at ${toTime(min)}`;

/** Opening hours rows [{weekday, opens, closes}] -> "Mon-Fri 09:00-18:00, Sat 10:00-16:00, Sun closed". */
function describeHours(hours) {
  const byDay = WEEKDAYS.map((_, i) => hours.filter((h) => Number(h.weekday) === i + 1)
    .sort((a, b) => hhmm(a.opens) - hhmm(b.opens))
    .map((h) => `${String(h.opens).slice(0, 5)}-${String(h.closes).slice(0, 5)}`).join(', ') || 'closed');
  const parts = [];
  for (let i = 0; i < 7;) {
    let j = i;
    while (j + 1 < 7 && byDay[j + 1] === byDay[i]) j++;
    const name = (k) => WEEKDAYS[k].slice(0, 3);
    parts.push(`${i === j ? name(i) : `${name(i)}-${name(j)}`} ${byDay[i]}`);
    i = j + 1;
  }
  return parts.join(', ');
}

function money(cents, currency = 'EUR') {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}
// ---- end of wallclock helpers ----
