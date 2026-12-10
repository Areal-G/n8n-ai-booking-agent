// Runs an n8n Code node's JavaScript outside n8n, with fake $input, $() and $env.
// The code comes from the built workflow JSON, so the tests check exactly what n8n runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function loadWorkflow(file) {
  return JSON.parse(readFileSync(join(root, 'workflows', file), 'utf8'));
}

// What the Config node produces with the default .env (nowLocal is pinned so dates are predictable:
// Thursday 10 December 2026, 08:00 local time).
export const DEFAULT_CONFIG = {
  businessName: 'Northside Barbers',
  businessAddress: 'Kerkstraat 12, Amsterdam',
  businessPhone: '+31 20 123 4567',
  timezone: 'Europe/Amsterdam',
  currency: 'EUR',
  nowLocal: '2026-12-10T08:00',
  slotStepMinutes: 30,
  minLeadMinutes: 120,
  maxDaysAhead: 60,
  cancelNoticeMinutes: 120,
  maxActiveBookings: 3,
  reminderHours: 24,
  rateLimitPerMinute: 8,
  maxMessageChars: 1000,
  handoffPauseMinutes: 120,
  leaseSeconds: 300,
  maxAttempts: 3,
  calendarMaxAttempts: 8,
  retentionDays: 90,
  agentMaxIterations: 8,
  memoryWindow: 10,
  staffChatId: '-1001000000001',
  calendarBaseUrl: 'http://mock',
  calendarId: 'bookings@group.calendar.google.com',
};

// The business as "Load business" returns it from db/init.sql.
export const BUSINESS = {
  services: [
    { id: 1, code: 'haircut', name: 'Haircut', duration_min: 30, price_cents: 2500 },
    { id: 2, code: 'beard_trim', name: 'Beard trim', duration_min: 20, price_cents: 1500 },
    { id: 3, code: 'haircut_beard', name: 'Haircut + beard trim', duration_min: 50, price_cents: 3500 },
    { id: 4, code: 'kids_cut', name: 'Kids cut (under 12)', duration_min: 30, price_cents: 1800 },
  ],
  hours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }))
    .concat([{ weekday: 6, opens: '10:00', closes: '16:00' }]),
  staff: [{ id: 1, name: 'Alex' }],
};

export function runCodeNode(workflow, nodeName, inputJson, { nodes = {}, env = {}, config = {} } = {}) {
  const n = workflow.nodes.find((x) => x.name === nodeName);
  if (!n) throw new Error(`no node named ${nodeName}`);
  const wrap = (list) => list.map((json) => ({ json }));
  const items = wrap(inputJson);
  const $input = { all: () => items, first: () => items[0] };
  const $ = (name) => {
    const list = name === 'Config' && !nodes.Config ? [{ ...DEFAULT_CONFIG, ...config }] : nodes[name];
    if (!list) throw new Error(`test did not give data for node "${name}"`);
    const w = wrap(list);
    return { all: () => w, first: () => w[0], isExecuted: true };
  };
  const fn = new Function('$input', '$', '$env', n.parameters.jsCode);
  return fn($input, $, env).map((i) => i.json);
}
