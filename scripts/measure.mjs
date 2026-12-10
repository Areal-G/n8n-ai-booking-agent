// Measures the numbers in the README "Results" table against the local stack (real n8n + Postgres, stand-in APIs).
// It EMPTIES the booking tables first: run it on the local Docker stack only.
// Run (inside the compose network):
//   docker run --rm --network n8n-ai-booking-agent_default -v "$PWD:/app" -w /app \
//     -e N8N_URL=http://n8n:5678 -e MOCK_URL=http://mock-apis:4012 \
//     -e BOOKING_DB_URL=postgres://n8n:n8n-local-only@postgres:5432/booking node:22-alpine node scripts/measure.mjs [--outage]
import pg from 'pg';

const N8N = process.env.N8N_URL || 'http://localhost:5680';
const MOCK = process.env.MOCK_URL || 'http://localhost:4012';
const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || 'change-me-telegram-secret-0123456789';
const TZ = process.env.BUSINESS_TIMEZONE || 'Europe/Amsterdam';
const db = new pg.Pool({ connectionString: process.env.BOOKING_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/booking' });
const q = async (sql, p = []) => (await db.query(sql, p)).rows;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
let uid = Date.now() % 1_000_000_000;

async function say(chatId, text) {
  const t0 = performance.now();
  const res = await fetch(`${N8N}/webhook/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    body: JSON.stringify({ update_id: ++uid, message: { message_id: uid, date: 0, chat: { id: chatId, type: 'private' }, from: { id: chatId, is_bot: false, first_name: 'Load' }, text } }),
  });
  await res.text();
  return { status: res.status, ackMs: performance.now() - t0, sentAt: Date.now() };
}
const calls = async () => (await fetch(`${MOCK}/__calls`)).json();
async function replyAt(chatId, n = 1, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const mine = (await calls()).filter((c) => c.path.endsWith('/sendMessage') && String(c.body.chat_id) === String(chatId));
    if (mine.length >= n) return mine[n - 1].at;
    await sleep(100);
  }
  throw new Error(`no reply for chat ${chatId}`);
}
async function reset() {
  await sleep(500);
  await q('TRUNCATE appointments, handoffs, updates, chats, workflow_errors RESTART IDENTITY CASCADE');
  await q(`DO $$ BEGIN IF to_regclass('chat_memory') IS NOT NULL THEN TRUNCATE chat_memory; END IF; END $$`);
  await fetch(`${MOCK}/__calls`, { method: 'DELETE' });
}
function workdays(count) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  const out = [];
  for (let i = 2; out.length < count; i++) {
    const d = new Date(Date.parse(`${today}T12:00:00Z`) + i * 86400000);
    if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const rows = [];

// 1. Webhook acknowledgement: Telegram waits only for this.
await reset();
const acks = [];
for (let i = 0; i < 100; i++) acks.push((await say(9000 + i, '/start')).ackMs);
rows.push(['Webhook answered (200) to Telegram, 100 updates', `p50 ${pct(acks, 50).toFixed(0)} ms, p95 ${pct(acks, 95).toFixed(0)} ms`]);
await sleep(3000);

// 2. Fixed reply without the model (/start): update in -> sendMessage out.
await reset();
const fixed = [];
for (let i = 0; i < 20; i++) {
  const s = await say(9100 + i, '/start');
  fixed.push((await replyAt(9100 + i)) - s.sentAt);
}
rows.push(['/start: update received to reply sent (no model), 20 runs', `p50 ${pct(fixed, 50)} ms, p95 ${pct(fixed, 95)} ms`]);

// 3. Full booking through the agent: 3 model turns, 2 tool sub-workflow runs, SQL, calendar sync started.
await reset();
const days = workdays(5);
const booking = [];
for (let i = 0; i < 20; i++) {
  const day = days[i % days.length];
  const time = `${String(9 + Math.floor(i / days.length)).padStart(2, '0')}:00`;
  const s = await say(9200 + i, `Book a haircut on ${day} at ${time}, I am Load Test, phone +31 6 1234 5678`);
  booking.push((await replyAt(9200 + i)) - s.sentAt);
}
const booked = (await q("SELECT count(*)::int AS n FROM appointments WHERE status = 'booked'"))[0].n;
const modelCalls = (await calls()).filter((c) => c.path === '/v1/messages').length;
rows.push(['Booking via the agent: message to confirmation, 20 bookings', `p50 ${(pct(booking, 50) / 1000).toFixed(2)} s, p95 ${(pct(booking, 95) / 1000).toFixed(2)} s`]);
rows.push(['Model calls per booking (availability, book, answer)', `${(modelCalls / 20).toFixed(1)} (${booked}/20 booked)`]);
await sleep(3000);
const synced = (await q("SELECT count(*)::int AS n FROM appointments WHERE calendar_status = 'synced'"))[0].n;
rows.push(['Bookings mirrored to Google Calendar within 3 s', `${synced}/${booked}`]);

// 4. Race: 20 customers, one slot, same moment.
await reset();
const race = await Promise.all(Array.from({ length: 20 }, (_, i) => say(9300 + i, `Book a haircut on ${days[0]} at 11:00, I am Racer Number, phone +31 6 1234 5678`)));
await Promise.all(race.map((_, i) => replyAt(9300 + i, 1, 120000)));
const raceRows = (await q("SELECT count(*)::int AS n FROM appointments WHERE status = 'booked'"))[0].n;
rows.push(['20 concurrent requests for one slot', `${raceRows} booking, ${20 - raceRows} told the slot is taken`]);

// 5. Ordering: 6 messages in one chat at once (below the rate limit of 8 a minute).
await reset();
await Promise.all(Array.from({ length: 6 }, () => say(9400, 'hello there')));
await replyAt(9400, 6, 120000);
const order = await q('SELECT update_id, claimed_at, processed_at FROM updates WHERE chat_id = 9400 ORDER BY update_id');
const overlaps = order.filter((r, i) => i > 0 && r.claimed_at < order[i - 1].processed_at).length;
rows.push(['6 messages to one chat at once: overlapping runs / out of order', `${overlaps} / ${order.some((r, i) => i > 0 && r.claimed_at < order[i - 1].claimed_at) ? 'yes' : 0}`]);

// 6. Optional: Claude overloaded (529) for good. How long until the customer gets the fallback?
if (process.argv.includes('--outage')) {
  await reset();
  await fetch(`${MOCK}/__faults`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claude: 529 }) });
  const s = await say(9500, 'What are your prices?');
  const at = await replyAt(9500, 1, 300000);
  const tries = (await calls()).filter((c) => c.path === '/v1/messages').length;
  await fetch(`${MOCK}/__faults`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  rows.push(['Claude answering 529 to every call: time to fallback reply', `${((at - s.sentAt) / 1000).toFixed(0)} s (${tries} attempts by the client)`]);
}

await reset();
await db.end();
console.log('| Measurement | Result |\n|---|---|');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
