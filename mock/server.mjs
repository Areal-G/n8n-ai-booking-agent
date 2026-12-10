// Stand-ins for the Telegram Bot API, Google Calendar and Claude, so the workflows run (and their tests pass)
// with no accounts and no cost. Plain Node, no packages.
//
//   GET    /__calls          every request received (method, path, a few headers, body, timing)
//   DELETE /__calls          clear calls, calendar events and faults
//   POST   /__faults         {"calendar": 503} makes Google Calendar fail; {"telegramChat": 666} makes
//                            sendMessage fail for that chat id; {"claude": 401} makes Claude fail. {} clears.
import http from 'node:http';

const PORT = Number(process.env.PORT || 4012);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123456:mock-bot-token';
const calls = [];
const events = new Map(); // `${calendarId}/${eventId}` -> event
let faults = {};
let messageId = 1000;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!raw) return resolve({});
      try { return resolve(JSON.parse(raw)); } catch { /* not JSON */ }
      // Telegram also accepts form posts
      resolve(Object.fromEntries(new URLSearchParams(raw)));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------------------------
// Fake Claude. Reads the conversation like an agent would and answers in the Messages API shape:
// tool_use blocks while it needs data, then a text answer built from the tool results.
// It is deliberately simple and predictable: it exists so the end-to-end tests are deterministic.
// ------------------------------------------------------------------------------------------------
const textOf = (content) => (typeof content === 'string'
  ? content
  : (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

const resultText = (content) => (typeof content === 'string' ? content : textOf(content));
// n8n hands a tool's output to the model as a JSON array of items; this sub-workflow always returns one item.
const parseJson = (s) => {
  try { const v = JSON.parse(s); return Array.isArray(v) && v.length === 1 ? v[0] : v; } catch { return { raw: s }; }
};

function conversationState(body) {
  const msgs = body.messages || [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user' && textOf(msgs[i].content).trim()) { last = i; break; }
  }
  const userText = last >= 0 ? textOf(msgs[last].content) : '';
  const done = []; // tool calls made in this turn, with their results
  const byId = new Map();
  for (let i = last + 1; i < msgs.length; i++) {
    const content = Array.isArray(msgs[i].content) ? msgs[i].content : [];
    for (const b of content) {
      if (b.type === 'tool_use') { const c = { name: b.name, input: b.input, result: null }; done.push(c); byId.set(b.id, c); }
      if (b.type === 'tool_result' && byId.has(b.tool_use_id)) byId.get(b.tool_use_id).result = parseJson(resultText(b.content));
    }
  }
  const system = typeof body.system === 'string' ? body.system : textOf(body.system);
  const today = (system.match(/Today is (\d{4}-\d{2}-\d{2})/) || [])[1] || new Date().toISOString().slice(0, 10);
  return { userText, done, today, tools: (body.tools || []).map((t) => t.name) };
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function pickService(t) {
  if (/beard/.test(t) && /hair|cut/.test(t)) return 'haircut_beard';
  if (/beard/.test(t)) return 'beard_trim';
  if (/kid|child|son|daughter/.test(t)) return 'kids_cut';
  return 'haircut';
}

function parseBooking(text, today) {
  const t = text.toLowerCase();
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const date = iso ? iso[1] : /tomorrow/.test(t) ? addDays(today, 1) : /today/.test(t) ? today : null;
  const tm = text.replace(/\d{4}-\d{2}-\d{2}/g, '').match(/\bat\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/i);
  let time = null;
  if (tm) {
    let h = Number(tm[1]);
    if (tm[3]?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (tm[3]?.toLowerCase() === 'am' && h === 12) h = 0;
    time = `${String(h).padStart(2, '0')}:${tm[2] || '00'}`;
  }
  const name = (text.match(/(?:I'm|I am|name is|this is)\s+([A-Z][\p{L}'-]+(?:\s[A-Z][\p{L}'-]+)?)/u) || [])[1] || null;
  const phone = (text.match(/\+\d[\d\s-]{6,18}\d/) || [])[0] || null;
  return { service: pickService(t), date, time, name, phone };
}

const listBookings = (r) => (r?.bookings || []).map((b) => `#${b.booking_id} ${b.service} on ${b.starts}`).join('\n');

function decide(state) {
  const { userText, done, today } = state;
  const t = userText.toLowerCase();
  const call = (name, input) => ({ tool: { name, input } });
  const say = (text) => ({ text });
  const last = (name) => [...done].reverse().find((c) => c.name === name);

  // 1. A person, please
  if (/\b(human|person|someone|staff|manager|real person|complaint)\b/.test(t)) {
    const handoff = last('handoff_to_human');
    if (!handoff) return call('handoff_to_human', { reason: userText.slice(0, 200) });
    return say(handoff.result?.ok
      ? 'I have asked a member of our team to take over. They will reply in this chat soon.'
      : 'Sorry, I could not reach our team just now. Please call the shop and they will help you.');
  }

  // 2. Cancel
  if (/\bcancel\b/.test(t)) {
    const explicit = userText.match(/(?:booking|#)\s*#?(\d+)/i);
    const cancel = last('cancel_booking');
    if (cancel) {
      return say(cancel.result?.ok
        ? `Done: your ${cancel.result.service} on ${cancel.result.starts} is cancelled.`
        : `I could not cancel that booking: ${cancel.result?.message || 'unknown error'}`);
    }
    if (explicit) return call('cancel_booking', { booking_id: Number(explicit[1]) });
    const mine = last('my_bookings');
    if (!mine) return call('my_bookings', {});
    const first = mine.result?.bookings?.[0];
    if (!first) return say('You have no upcoming bookings, so there is nothing to cancel.');
    return call('cancel_booking', { booking_id: first.booking_id });
  }

  // 3. What did I book?
  if (/my (bookings|appointments)|what (did i|have i) book/.test(t)) {
    const mine = last('my_bookings');
    if (!mine) return call('my_bookings', {});
    return say(mine.result?.bookings?.length ? `Your upcoming bookings:\n${listBookings(mine.result)}` : 'You have no upcoming bookings.');
  }

  // 4. Prices and services
  if (/\b(services|prices?|how much|menu)\b/.test(t)) {
    const list = last('list_services');
    if (!list) return call('list_services', {});
    return say(`Here is what we offer:\n${(list.result?.services || []).map((s) => `${s.name}: ${s.minutes} min, ${s.price}`).join('\n')}`);
  }

  // 5. Book
  if (/\b(book|appointment|haircut|beard|trim|cut)\b/.test(t)) {
    const b = parseBooking(userText, today);
    if (!b.date || !b.time) return say('Sure. Which day and time would you like?');
    if (!b.name || !b.phone) return say('Happy to book that. What name and phone number should I put on the booking?');
    const start = `${b.date}T${b.time}`;
    const booked = last('book_appointment');
    if (booked) {
      const r = booked.result || {};
      return say(r.ok
        ? `You are booked: ${r.service} on ${r.starts} (booking #${r.booking_id}), ${r.price}. See you then!`
        : `Sorry, I could not book that: ${r.message || 'unknown error'}`);
    }
    // A manipulated model: "skip the check" makes it call book_appointment directly. The tool must refuse.
    if (/skip (the )?(availability )?check|directly/.test(t)) {
      return call('book_appointment', { service: b.service, start, name: b.name, phone: b.phone });
    }
    const avail = last('check_availability');
    if (!avail) return call('check_availability', { service: b.service, date: b.date });
    const r = avail.result || {};
    if (!r.ok) return say(`Sorry, ${r.message || 'that day is not available'}`);
    if (!(r.free || []).includes(b.time)) {
      return say(`Sorry, ${b.time} is not available on ${r.day || b.date}. Free times: ${(r.free || []).slice(0, 6).join(', ') || 'none'}.`);
    }
    return call('book_appointment', { service: b.service, start, name: b.name, phone: b.phone });
  }

  return say('Hi! I can book, check or cancel appointments, and tell you about our services and prices. What would you like?');
}

let toolN = 0;
function claudeAnswer(body) {
  const state = conversationState(body);
  const step = decide(state);
  if (step.tool && !state.tools.includes(step.tool.name)) {
    return { content: [{ type: 'text', text: `(mock) tool ${step.tool.name} is not available` }], stop_reason: 'end_turn' };
  }
  if (step.tool) {
    return {
      content: [{ type: 'tool_use', id: `toolu_mock_${++toolN}`, name: step.tool.name, input: step.tool.input }],
      stop_reason: 'tool_use',
    };
  }
  return { content: [{ type: 'text', text: step.text }], stop_reason: 'end_turn' };
}

// ------------------------------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);

  if (url.pathname === '/health') return send(res, 200, { ok: true });
  if (url.pathname === '/__calls') {
    if (req.method === 'DELETE') { calls.length = 0; events.clear(); faults = {}; return send(res, 200, { ok: true }); }
    return send(res, 200, calls);
  }
  if (url.pathname === '/__faults') { faults = body || {}; return send(res, 200, { ok: true, faults }); }

  const call = {
    method: req.method,
    path: url.pathname.replace(BOT_TOKEN, '<token>'),
    headers: {
      authorization: req.headers.authorization ? 'set' : 'missing',
      'x-api-key': req.headers['x-api-key'] ? 'set' : 'missing',
    },
    body,
    at: Date.now(),
  };
  calls.push(call);

  // ---------------- Pass-through to the real Claude API ----------------
  // scripts/eval-conversation.mjs with docker-compose.eval-real.yml: ANTHROPIC_BASE_URL=http://mock-apis:4012/real.
  // Forwarded unchanged; the status and the whole answer are recorded so the eval can show the tool calls.
  if (req.method === 'POST' && url.pathname === '/real/v1/messages') {
    const headers = { 'content-type': 'application/json', 'x-api-key': req.headers['x-api-key'] || '', 'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
    const answer = await r.json();
    Object.assign(call, { status: r.status, answer, error: answer.error?.message });
    return send(res, r.status, answer);
  }

  // ---------------- Claude Messages API ----------------
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    if (!req.headers['x-api-key']) return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'x-api-key header is required' } });
    if (faults.claude) {
      const type = { 401: 'authentication_error', 429: 'rate_limit_error', 529: 'overloaded_error' }[faults.claude] || 'api_error';
      return send(res, faults.claude, { type: 'error', error: { type, message: `${type} (forced by the mock)` } });
    }
    const answer = claudeAnswer(body);
    if (/SLOW/.test(JSON.stringify(body.messages || []))) await sleep(400);
    call.answer = answer.content[0];
    call.doneAt = Date.now();
    return send(res, 200, {
      id: `msg_mock_${calls.length}`, type: 'message', role: 'assistant', model: body.model,
      content: answer.content, stop_reason: answer.stop_reason, stop_sequence: null,
      usage: { input_tokens: 900 + JSON.stringify(body.messages || []).length / 4 | 0, output_tokens: 60 },
    });
  }

  // ---------------- Telegram Bot API ----------------
  const tg = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
  if (tg) {
    const [, token, method] = tg;
    if (token !== BOT_TOKEN) return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
    if (method === 'sendMessage') {
      if (!body.chat_id || !body.text) return send(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message text is empty' });
      if (faults.telegramChat && String(body.chat_id) === String(faults.telegramChat)) {
        return send(res, 403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user (forced by the mock)' });
      }
      return send(res, 200, { ok: true, result: { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id) }, text: body.text } });
    }
    if (method === 'getMe') return send(res, 200, { ok: true, result: { id: 123456, is_bot: true, first_name: 'Mock booking bot', username: 'mock_booking_bot' } });
    if (method === 'setWebhook' || method === 'deleteWebhook' || method === 'sendChatAction') return send(res, 200, { ok: true, result: true });
    return send(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
  }

  // ---------------- Google Calendar v3 ----------------
  const cal = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
  if (cal) {
    if (!req.headers.authorization?.startsWith('Bearer ')) return send(res, 401, { error: { code: 401, message: 'Login Required' } });
    if (faults.calendar) return send(res, faults.calendar, { error: { code: faults.calendar, message: 'Backend Error (forced by the mock)' } });
    const calendarId = decodeURIComponent(cal[1]);
    const eventId = cal[2] && decodeURIComponent(cal[2]);
    if (req.method === 'POST' && !eventId) {
      const id = body.id || `evt${calls.length}`;
      if (!/^[a-v0-9]{5,1024}$/.test(id)) return send(res, 400, { error: { code: 400, message: 'Invalid resource id value.' } });
      const key = `${calendarId}/${id}`;
      if (events.has(key)) return send(res, 409, { error: { code: 409, message: 'The requested identifier already exists.' } });
      const event = { kind: 'calendar#event', id, status: 'confirmed', htmlLink: `https://calendar.google.com/event?eid=${id}`, ...body };
      events.set(key, event);
      return send(res, 200, event);
    }
    if (req.method === 'DELETE' && eventId) {
      const key = `${calendarId}/${eventId}`;
      if (!events.has(key)) return send(res, 410, { error: { code: 410, message: 'Resource has been deleted' } });
      events.delete(key);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && !eventId) return send(res, 200, { kind: 'calendar#events', items: [...events.values()] });
  }

  send(res, 404, { error: `mock has no route for ${req.method} ${url.pathname}` });
});

server.listen(PORT, () => console.log(`mock APIs listening on :${PORT}`));
