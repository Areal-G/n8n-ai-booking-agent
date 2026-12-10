// Builds the importable n8n workflow files in workflows/ from this script and the Code node sources in src/.
// Run: node scripts/build-workflows.mjs   (CI fails if the committed JSON differs from this output)
//
// Why generate the JSON? Workflow files are hard to review by hand: code sits in escaped strings and node ids
// change on every edit. Here the Code nodes live in src/*.js (unit-tested), node ids are stable, the SQL sits next
// to the node that runs it, and a diff of this file shows what really changed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, 'src', file), 'utf8');
// A Code node's source; `withClock` prepends the shared wall-clock helpers (src/lib/wallclock.js).
const code = (file, { withClock = false } = {}) => (withClock ? `${read('lib/wallclock.js')}\n` : '') + read(file);

export const IDS = {
  intake: 'BookIntake0000001',
  process: 'BookProcessMsg001',
  tools: 'BookTools00000001',
  calendar: 'BookCalendar00001',
  maintenance: 'BookMaintenance01',
  error: 'BookErrorAlert001',
};

const CREDS = {
  postgres: { postgres: { id: 'cred-postgres', name: 'Booking database' } },
  telegram: { telegramApi: { id: 'cred-telegram', name: 'Telegram bot' } },
  anthropic: { anthropicApi: { id: 'cred-anthropic', name: 'Anthropic' } },
  google: { googleCalendarOAuth2Api: { id: 'cred-google-calendar', name: 'Google Calendar' } },
  telegramSecret: { httpHeaderAuth: { id: 'cred-telegram-secret', name: 'Telegram webhook secret' } },
  adminSecret: { httpHeaderAuth: { id: 'cred-admin-secret', name: 'Admin webhook secret' } },
};

// ---------- helpers that write n8n node JSON ----------
const uuid = (seed) => {
  const h = createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
function builder(workflowKey) {
  const node = (name, type, typeVersion, position, parameters, extra = {}) =>
    ({ id: uuid(`${workflowKey}/${name}`), name, type, typeVersion, position, parameters, ...extra });
  return {
    node,
    code: (name, position, jsCode, extra) => node(name, 'n8n-nodes-base.code', 2, position, { jsCode }, extra),
    sql: (name, position, query, params, extra = {}) => node(name, 'n8n-nodes-base.postgres', 2.9, position, {
      operation: 'executeQuery',
      query,
      options: params ? { queryReplacement: params } : {},
    }, { credentials: CREDS.postgres, ...extra }),
    note: (name, position, [width, height], content, color = 7) =>
      node(name, 'n8n-nodes-base.stickyNote', 1, position, { content, width, height, color }),
    respond: (name, position, responseCode, responseBody) => node(name, 'n8n-nodes-base.respondToWebhook', 1.1, position, {
      respondWith: 'json', responseBody, options: { responseCode },
    }),
    telegram: (name, position, chatId, text, extra = {}) => node(name, 'n8n-nodes-base.telegram', 1.2, position, {
      resource: 'message',
      operation: 'sendMessage',
      chatId,
      text,
      additionalFields: { appendAttribution: false, parse_mode: 'HTML' },
    }, { credentials: CREDS.telegram, retryOnFail: true, maxTries: 3, waitBetweenTries: 1000, ...extra }),
    returnJson: (name, position, expression) => node(name, 'n8n-nodes-base.set', 3.4, position, {
      mode: 'raw', jsonOutput: `={{ JSON.stringify(${expression}) }}`, includeOtherFields: false, options: {},
    }),
    runWorkflow: (name, position, workflowKey2, wait, extra = {}) => node(name, 'n8n-nodes-base.executeWorkflow', 1.1, position, {
      source: 'database',
      workflowId: { __rl: true, value: IDS[workflowKey2], mode: 'id' },
      mode: 'each',
      options: { waitForSubWorkflow: wait },
    }, extra),
    trigger: (name, position) => node(name, 'n8n-nodes-base.executeWorkflowTrigger', 1.1, position, { inputSource: 'passthrough' }),
  };
}
let condN = 0;
const condition = (leftValue, operation, rightValue = '', type = 'string') => ({
  id: uuid(`cond/${++condN}`),
  leftValue,
  rightValue,
  operator: ['true', 'false', 'notEmpty', 'empty', 'exists'].includes(operation)
    ? { type, operation, singleValue: true }
    : { type, operation },
});
const all = (...list) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
  conditions: list,
  combinator: 'and',
});
const ifNode = (b, name, position, ...conds) => b.node(name, 'n8n-nodes-base.if', 2.2, position, { conditions: all(...conds), options: {} });
const switchNode = (b, name, position, field, keys) => b.node(name, 'n8n-nodes-base.switch', 3.2, position, {
  rules: {
    values: keys.map((key) => ({
      conditions: all(condition(`={{ ${field} }}`, 'equals', key)),
      renameOutput: true,
      outputKey: key,
    })),
  },
  options: {},
});
// [from, to, output = 0, type = 'main']. AI sub-nodes connect "up" into the agent with their own type.
const connect = (pairs) => {
  const c = {};
  for (const [from, to, output = 0, type = 'main'] of pairs) {
    c[from] ??= {};
    c[from][type] ??= [];
    while (c[from][type].length <= output) c[from][type].push([]);
    c[from][type][output].push({ node: to, type, index: 0 });
  }
  return c;
};
const workflow = (key, name, nodes, pairs, settings = {}) => ({
  id: IDS[key],
  name,
  nodes,
  connections: connect(pairs),
  settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all', ...settings },
  pinData: {},
  active: false,
  tags: [],
});

const CONFIG = [
  ['businessName', 'string', "={{ $env.BUSINESS_NAME || 'Northside Barbers' }}"],
  ['businessAddress', 'string', "={{ $env.BUSINESS_ADDRESS || 'Kerkstraat 12, Amsterdam' }}"],
  ['businessPhone', 'string', "={{ $env.BUSINESS_PHONE || '+31 20 123 4567' }}"],
  ['timezone', 'string', "={{ $env.BUSINESS_TIMEZONE || 'Europe/Amsterdam' }}"],
  ['currency', 'string', "={{ $env.CURRENCY || 'EUR' }}"],
  ['nowLocal', 'string', "={{ $now.setZone($env.BUSINESS_TIMEZONE || 'Europe/Amsterdam').toFormat(\"yyyy-MM-dd'T'HH:mm\") }}"],
  ['slotStepMinutes', 'number', '={{ Number($env.SLOT_STEP_MINUTES || 30) }}'],
  ['minLeadMinutes', 'number', '={{ Number($env.MIN_LEAD_MINUTES || 120) }}'],
  ['maxDaysAhead', 'number', '={{ Number($env.MAX_DAYS_AHEAD || 60) }}'],
  ['cancelNoticeMinutes', 'number', '={{ Number($env.CANCEL_NOTICE_MINUTES || 120) }}'],
  ['maxActiveBookings', 'number', '={{ Number($env.MAX_ACTIVE_BOOKINGS || 3) }}'],
  ['reminderHours', 'number', '={{ Number($env.REMINDER_HOURS || 24) }}'],
  ['rateLimitPerMinute', 'number', '={{ Number($env.RATE_LIMIT_PER_MINUTE || 8) }}'],
  ['maxMessageChars', 'number', '={{ Number($env.MAX_MESSAGE_CHARS || 1000) }}'],
  ['handoffPauseMinutes', 'number', '={{ Number($env.HANDOFF_PAUSE_MINUTES || 120) }}'],
  ['leaseSeconds', 'number', '={{ Number($env.LEASE_SECONDS || 300) }}'],
  ['maxAttempts', 'number', '={{ Number($env.MAX_ATTEMPTS || 3) }}'],
  ['calendarMaxAttempts', 'number', '={{ Number($env.CALENDAR_MAX_ATTEMPTS || 8) }}'],
  ['retentionDays', 'number', '={{ Number($env.RETENTION_DAYS || 90) }}'],
  ['agentMaxIterations', 'number', '={{ Number($env.AGENT_MAX_ITERATIONS || 8) }}'],
  ['memoryWindow', 'number', '={{ Number($env.MEMORY_WINDOW || 10) }}'],
  ['staffChatId', 'string', "={{ $env.STAFF_CHAT_ID || '' }}"],
  ['calendarBaseUrl', 'string', "={{ $env.GOOGLE_CALENDAR_BASE_URL || 'https://www.googleapis.com' }}"],
  ['calendarId', 'string', "={{ $env.GOOGLE_CALENDAR_ID || 'primary' }}"],
];
// `only` limits the fields (the intake is on Telegram's clock: every expression costs time before the 200).
const configNode = (b, position, only = null) => b.node('Config', 'n8n-nodes-base.set', 3.4, position, {
  mode: 'manual',
  includeOtherFields: true,
  assignments: {
    assignments: CONFIG.filter(([name]) => !only || only.includes(name))
      .map(([name, type, value]) => ({ id: uuid(`config/${name}`), name, type, value })),
  },
  options: {},
});
const CFG = "$('Config').first().json";

const BUSINESS_SQL = `SELECT
  (SELECT coalesce(json_agg(json_build_object('id', id, 'code', code, 'name', name, 'duration_min', duration_min,
                                              'price_cents', price_cents) ORDER BY id), '[]'::json)
     FROM services WHERE active) AS services,
  (SELECT coalesce(json_agg(json_build_object('weekday', weekday, 'opens', to_char(opens, 'HH24:MI'),
                                              'closes', to_char(closes, 'HH24:MI')) ORDER BY weekday, opens), '[]'::json)
     FROM opening_hours) AS hours,
  (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name) ORDER BY id), '[]'::json)
     FROM staff WHERE active) AS staff;`;
const LOCAL = (col, tz) => `to_char(${col} AT TIME ZONE ${tz}, 'YYYY-MM-DD"T"HH24:MI')`;

// =====================================================================================================
// 1. Intake: verify Telegram, store each update once, answer 200 at once, then hand over to the chat's queue.
// =====================================================================================================
const bi = builder('intake');
const intake = workflow('intake', 'Booking 1/6: Telegram intake (verify, dedupe, queue)', [
  bi.note('About', [-40, -200], [1700, 170],
    '## Telegram intake: answer fast, then hand over\nOnly requests carrying Telegram\'s secret header get in (403 otherwise). Each update is stored once (`update_id` is the key), so redeliveries are answered 200 and dropped. Then **200 OK** goes back and *Process message* starts without waiting: Telegram never waits on Claude.', 4),
  bi.node('Telegram webhook', 'n8n-nodes-base.webhook', 2, [0, 120], {
    httpMethod: 'POST', path: 'telegram', authentication: 'headerAuth', responseMode: 'responseNode', options: {},
  }, { webhookId: uuid('webhook/telegram'), credentials: CREDS.telegramSecret }),
  configNode(bi, [220, 120], ['staffChatId']),
  bi.code('Parse update', [440, 120], code('parse-update.js')),
  switchNode(bi, 'Route', [660, 120], '$json.route', ['accept', 'ignore', 'invalid']),
  bi.sql('Save update once', [900, 0],
    `WITH chat AS (
  INSERT INTO chats (chat_id, first_name, username, last_message_at)
  VALUES ($2, NULLIF($6, ''), NULLIF($7, ''), now())
  ON CONFLICT (chat_id) DO UPDATE
    SET last_message_at = now(),
        first_name = COALESCE(EXCLUDED.first_name, chats.first_name),
        username = COALESCE(EXCLUDED.username, chats.username)
  RETURNING chat_id
)
INSERT INTO updates (update_id, chat_id, kind, text, text_length, recent_count)
SELECT $1, chat.chat_id, $3, NULLIF($4, ''), $5,
       (SELECT count(*) + 1 FROM updates WHERE chat_id = $2 AND received_at > now() - interval '60 seconds')
FROM chat
ON CONFLICT (update_id) DO NOTHING
RETURNING update_id, chat_id;`,
    '={{ [$json.update.updateId, $json.update.chatId, $json.update.kind, $json.update.text, $json.update.textLength, $json.update.firstName, $json.update.username] }}',
    { alwaysOutputData: true, notes: 'The primary key on update_id makes a redelivered update a no-op, even when two copies arrive at the same moment.' }),
  ifNode(bi, 'New update?', [1120, 0], condition('={{ $json.update_id }}', 'notEmpty')),
  bi.respond('200 OK', [1340, -100], 200, '={{ { ok: true } }}'),
  bi.runWorkflow('Process message', [1560, -100], 'process', false),
  bi.respond('200 Duplicate', [1340, 100], 200, '={{ { ok: true, duplicate: true } }}'),
  bi.respond('200 Ignored', [900, 220], 200, '={{ { ok: true, ignored: true } }}'),
  bi.respond('400 Not an update', [900, 400], 400, '={{ { ok: false, error: $json.reason } }}'),
], [
  ['Telegram webhook', 'Config'],
  ['Config', 'Parse update'],
  ['Parse update', 'Route'],
  ['Route', 'Save update once', 0],
  ['Route', '200 Ignored', 1],
  ['Route', '400 Not an update', 2],
  ['Save update once', 'New update?'],
  ['New update?', '200 OK', 0],
  ['New update?', '200 Duplicate', 1],
  ['200 OK', 'Process message'],
], { errorWorkflow: IDS.error, saveDataSuccessExecution: 'none' }); // the updates table is the record; keep the hot path lean

// =====================================================================================================
// 2. Process message: one message per chat at a time (lease in Postgres), guards, then the AI agent.
// =====================================================================================================
const bp = builder('process');
const GATE = "$('Gate message').first().json";
const toolInputs = (tool, args) => ({
  mappingMode: 'defineBelow',
  value: { tool, chatId: `={{ ${GATE}.chatId }}`, ...Object.fromEntries(args.map(([n, desc, type = 'string']) => [n, `={{ $fromAI('${n}', ${JSON.stringify(desc)}, '${type}') }}`])) },
  matchingColumns: [],
  schema: [['tool'], ['chatId', '', 'number'], ...args].map(([n, , type = 'string']) => ({
    id: n, displayName: n, required: false, defaultMatch: false, display: true, canBeUsedToMatch: true, type, removed: false,
  })),
  attemptToConvertTypes: false,
  convertFieldsToString: false,
});
const tool = (name, position, description, args = []) => bp.node(name, '@n8n/n8n-nodes-langchain.toolWorkflow', 2.2, position, {
  description,
  source: 'database',
  workflowId: { __rl: true, value: IDS.tools, mode: 'id' },
  workflowInputs: toolInputs(name, args),
});
const REPLY_TEXT = `($('Final reply').isExecuted ? $('Final reply').first().json.reply : (${GATE}.reply || ''))`;
const ROUTE = `($('Final reply').isExecuted && $('Final reply').first().json.failed ? 'agent_failed' : ${GATE}.route)`;

const processMessage = workflow('process', 'Booking 2/6: process message (lease, guards, AI agent)', [
  bp.note('About', [-40, -420], [2900, 200],
    '## Process the next message of one chat\nA lease on the chat row allows one run per chat, so messages are answered one at a time, in order. Guards (paused, rate limit, length, non-text, /start) run before the model. Claude works through six narrow tools (*Booking tools*); its reply is escaped and sent. Finish releases the lease and starts the next waiting message; a crashed run\'s lease expires and *Maintenance* restarts the chat.', 4),
  bp.note('Tools note', [1080, 380], [1080, 120],
    '### Tools never take a chat id from the model\nEach tool passes `chatId` from the update; the model fills only the business arguments (`$fromAI`).', 6),
  bp.trigger('Chat id', [0, 0]),
  configNode(bp, [220, 0]),
  bp.sql('Claim next message', [440, 0],
    `WITH claim AS (
  UPDATE chats SET lease_until = now() + make_interval(secs => $2), lease_token = $3
  WHERE chat_id = $1
    AND (lease_until IS NULL OR lease_until < now())
    AND EXISTS (SELECT 1 FROM updates WHERE chat_id = $1 AND status IN ('pending', 'processing'))
  RETURNING chat_id, first_name, (paused_until IS NOT NULL AND paused_until > now()) AS paused
), next AS (
  UPDATE updates SET status = 'processing', attempts = attempts + 1, claimed_at = now()
  WHERE update_id = (SELECT update_id FROM updates
                     WHERE chat_id = $1 AND status IN ('pending', 'processing')
                     ORDER BY update_id LIMIT 1)
    AND EXISTS (SELECT 1 FROM claim)
  RETURNING update_id, chat_id, kind, text, text_length, recent_count, attempts
)
SELECT n.*, c.first_name, c.paused FROM next n JOIN claim c USING (chat_id);`,
    '={{ [Number($json.chat_id ?? $json.chatId), $json.leaseSeconds, String($execution.id)] }}',
    { notes: 'No row back = another run holds this chat (it will pick this message up) or nothing is waiting. The run simply ends.' }),
  bp.code('Gate message', [660, 0], code('gate-message.js')),
  bp.node('Route', 'n8n-nodes-base.switch', 3.2, [880, 0], {
    rules: {
      values: [
        { conditions: all(condition('={{ $json.route }}', 'equals', 'agent')), renameOutput: true, outputKey: 'agent' },
        { conditions: all(condition('={{ $json.resumeChatId }}', 'notEmpty', '', 'number')), renameOutput: true, outputKey: 'resume' },
        { conditions: all(condition('={{ $json.reply }}', 'notEmpty')), renameOutput: true, outputKey: 'reply' },
        { conditions: all(condition('={{ $json.route }}', 'notEmpty')), renameOutput: true, outputKey: 'silent' },
      ],
    },
    options: {},
  }),
  bp.sql('Load business', [1100, -160], BUSINESS_SQL),
  bp.code('Build prompt', [1320, -160], code('build-prompt.js', { withClock: true })),
  bp.node('AI Agent', '@n8n/n8n-nodes-langchain.agent', 3.1, [1580, -160], {
    promptType: 'define',
    text: '={{ $json.userMessage }}',
    options: {
      systemMessage: '={{ $json.systemPrompt }}',
      maxIterations: `={{ ${CFG}.agentMaxIterations }}`,
      enableStreaming: false,
    },
  }, { onError: 'continueRegularOutput', notes: 'If Claude is down or the agent loops, the customer gets a polite fallback (see Final reply) instead of silence.' }),
  bp.node('Claude', '@n8n/n8n-nodes-langchain.lmChatAnthropic', 1.6, [1360, 100], {
    model: { __rl: true, mode: 'id', value: "={{ $env.CLAUDE_MODEL || 'claude-sonnet-5-5' }}" },
    options: { maxTokensToSample: 1024 },
  }, { credentials: CREDS.anthropic }),
  bp.node('Chat memory', '@n8n/n8n-nodes-langchain.memoryPostgresChat', 1.4, [1540, 100], {
    sessionIdType: 'customKey',
    sessionKey: "={{ $('Build prompt').first().json.sessionKey }}",
    tableName: 'chat_memory',
    contextWindowLength: `={{ ${CFG}.memoryWindow }}`,
  }, { credentials: CREDS.postgres }),
  tool('list_services', [1100, 240], 'List the services with duration and price, and the opening hours.'),
  tool('check_availability', [1280, 240], 'Free start times for one service on one day. Call it before offering or booking a time.', [
    ['service', 'Service code from the system prompt, e.g. haircut'],
    ['date', 'Day to check, YYYY-MM-DD in local time'],
  ]),
  tool('book_appointment', [1460, 240], 'Book one appointment for this customer. Only use a start time that check_availability returned.', [
    ['service', 'Service code, e.g. haircut'],
    ['start', 'Local start time, YYYY-MM-DDTHH:MM'],
    ['name', "Customer's name as they gave it"],
    ['phone', "Customer's phone number as they gave it"],
  ]),
  tool('my_bookings', [1640, 240], "This customer's upcoming bookings with their booking numbers."),
  tool('cancel_booking', [1820, 240], 'Cancel one of this customer\'s bookings. Use a booking number from my_bookings.', [
    ['booking_id', 'Booking number from my_bookings', 'number'],
  ]),
  tool('handoff_to_human', [2000, 240], 'Ask a person from the team to take over this chat. The bot then stays quiet in this chat.', [
    ['reason', 'One sentence: why a person is needed'],
  ]),
  bp.code('Final reply', [1900, -160], code('final-reply.js')),
  bp.sql('Resume chat', [1100, 40],
    `WITH resumed AS (
  UPDATE chats SET paused_until = NULL, pause_reason = NULL WHERE chat_id = $1 RETURNING chat_id
), closed AS (
  UPDATE handoffs SET resumed_at = now() WHERE chat_id = $1 AND resumed_at IS NULL RETURNING id
)
SELECT $2::bigint AS "chatId",
       CASE WHEN EXISTS (SELECT 1 FROM resumed) THEN 'The bot is answering chat ' || $1 || ' again.'
            ELSE 'Unknown chat ' || $1 || '.' END AS reply;`,
    `={{ [${GATE}.resumeChatId, ${GATE}.chatId] }}`),
  bp.telegram('Send reply', [2140, 0], '={{ $json.chatId }}', '={{ $json.reply }}', {
    onError: 'continueErrorOutput',
    notes: 'Retried 3 times. If Telegram still refuses (e.g. the customer blocked the bot) the message is marked failed instead of being retried forever.',
  }),
  bp.sql('Finish', [2380, -40],
    `WITH done AS (
  UPDATE updates
  SET status = CASE WHEN $3 = 'gave_up' THEN 'failed' ELSE 'done' END,
      route = $3, reply_text = NULLIF($4, ''), processed_at = now()
  WHERE update_id = $1
  RETURNING chat_id
)
UPDATE chats SET lease_until = NULL, lease_token = NULL
WHERE chat_id = (SELECT chat_id FROM done) AND lease_token = $2
RETURNING chat_id;`,
    `={{ [${GATE}.updateId, String($execution.id), ${ROUTE}, ${REPLY_TEXT}] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  bp.sql('More waiting?', [2600, -40],
    "SELECT $1::bigint AS chat_id, EXISTS (SELECT 1 FROM updates WHERE chat_id = $1 AND status = 'pending') AS more;",
    `={{ [${GATE}.chatId] }}`,
    { notes: 'A separate statement on purpose: it sees every message committed before the lease was released, so none is left behind.' }),
  ifNode(bp, 'More?', [2820, -40], condition('={{ $json.more }}', 'true', '', 'boolean')),
  bp.runWorkflow('Process next message', [3040, -120], 'process', false),
  bp.sql('Record send failure', [2380, 160],
    `WITH failed AS (
  UPDATE updates SET status = 'failed', route = $3, processed_at = now() WHERE update_id = $1 RETURNING chat_id
), released AS (
  UPDATE chats SET lease_until = NULL, lease_token = NULL WHERE chat_id = (SELECT chat_id FROM failed) AND lease_token = $2
)
INSERT INTO workflow_errors (workflow, node, message, execution_id)
VALUES ($4, 'Send reply', $5, $2)
RETURNING id;`,
    `={{ [${GATE}.updateId, String($execution.id), ${ROUTE}, $workflow.name, 'chat ' + ${GATE}.chatId + ': ' + String($json.error?.message || $json.error || 'send failed').slice(0, 400)] }}`,
    { executeOnce: true }),
  bp.telegram('Alert staff', [2600, 160], `={{ ${CFG}.staffChatId }}`,
    `={{ '<b>Reply not delivered</b> to chat <code>' + ${GATE}.chatId + '</code> (message ' + ${GATE}.updateId + ', workflow_errors #' + $('Record send failure').first().json.id + '). Telegram refused it after 3 tries; the customer may have blocked the bot.' }}`,
    { onError: 'continueRegularOutput' }),
], [
  ['Chat id', 'Config'],
  ['Config', 'Claim next message'],
  ['Claim next message', 'Gate message'],
  ['Gate message', 'Route'],
  ['Route', 'Load business', 0],
  ['Route', 'Resume chat', 1],
  ['Route', 'Send reply', 2],
  ['Route', 'Finish', 3],
  ['Load business', 'Build prompt'],
  ['Build prompt', 'AI Agent'],
  ['AI Agent', 'Final reply'],
  ['Final reply', 'Send reply'],
  ['Resume chat', 'Send reply'],
  ['Send reply', 'Finish', 0],
  ['Send reply', 'Record send failure', 1],
  ['Finish', 'More waiting?'],
  ['More waiting?', 'More?'],
  ['More?', 'Process next message', 0],
  ['Record send failure', 'Alert staff'],
  ['Claude', 'AI Agent', 0, 'ai_languageModel'],
  ['Chat memory', 'AI Agent', 0, 'ai_memory'],
  ...['list_services', 'check_availability', 'book_appointment', 'my_bookings', 'cancel_booking', 'handoff_to_human']
    .map((t) => [t, 'AI Agent', 0, 'ai_tool']),
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 3. Booking tools: the only way the agent touches data. Validate in code, decide in SQL.
// =====================================================================================================
const bt = builder('tools');
const P = "$('Validate tool call').first().json.params";
const TC = "$('Validate tool call').first().json";
const tools = workflow('tools', 'Booking 3/6: booking tools (called by the agent)', [
  bt.note('About', [-40, -460], [2000, 190],
    '## Booking tools\nCalled by the agent\'s tool nodes. **Validate tool call** checks every argument against the business rules and answers refusals itself; only clean values reach SQL. **Postgres decides** bookings: `book_slot()` inserts under an exclusion constraint, so two customers cannot get one slot. Cancelling matches `id AND chat_id`.', 4),
  bt.trigger('Tool call', [0, 0]),
  configNode(bt, [220, 0]),
  bt.sql('Load business', [440, 0], BUSINESS_SQL, null, { executeOnce: true }),
  bt.code('Validate tool call', [660, 0], code('validate-tool-call.js', { withClock: true })),
  switchNode(bt, 'Route', [880, 0], '$json.route', ['respond', 'availability', 'book', 'my_bookings', 'cancel', 'handoff']),
  bt.returnJson('Answer', [1120, -300], '$json.result'),
  bt.sql('Busy times', [1120, -150],
    `SELECT staff_id, ${LOCAL('starts_at', '$3')} AS start_local, ${LOCAL('ends_at', '$3')} AS end_local
FROM appointments
WHERE status = 'booked'
  AND starts_at < ($2::timestamp AT TIME ZONE $3)
  AND ends_at > ($1::timestamp AT TIME ZONE $3)
ORDER BY starts_at;`,
    `={{ [${P}.dayStart, ${P}.dayEnd, ${CFG}.timezone] }}`,
    { alwaysOutputData: true }),
  bt.code('Free slots', [1340, -150], code('free-slots.js', { withClock: true })),
  bt.sql('Book slot', [1120, 0],
    'SELECT * FROM book_slot($1, $2, $3::timestamp, $4, $5, $6, $7);',
    `={{ [${TC}.chatId, ${P}.serviceId, ${P}.start, ${CFG}.timezone, ${P}.name, ${P}.phone, ${CFG}.maxActiveBookings] }}`,
    { notes: 'book_slot() in db/init.sql: per-chat lock, idempotent repeat, max active bookings, then INSERT under the exclusion constraint.' }),
  bt.code('Booking result', [1340, 0], code('booking-result.js', { withClock: true })),
  ifNode(bt, 'New booking?', [1560, 0], condition('={{ $json.startCalendarSync }}', 'true', '', 'boolean')),
  bt.runWorkflow('Sync to calendar', [1780, -60], 'calendar', false),
  bt.returnJson('Return booking', [2000, 0], "$('Booking result').first().json.result"),
  bt.sql('My bookings', [1120, 150],
    `SELECT true AS ok,
       coalesce(json_agg(json_build_object(
         'booking_id', a.id, 'service', s.name,
         'starts', to_char(a.starts_at AT TIME ZONE $2, 'FMDay FMDD Mon "at" HH24:MI'), 'with', st.name
       ) ORDER BY a.starts_at), '[]'::json) AS bookings
FROM appointments a
JOIN services s ON s.id = a.service_id
JOIN staff st ON st.id = a.staff_id
WHERE a.chat_id = $1 AND a.status = 'booked' AND a.starts_at > now();`,
    `={{ [${TC}.chatId, ${CFG}.timezone] }}`),
  bt.sql('Cancel booking', [1120, 300],
    `WITH target AS (
  SELECT id, status, starts_at FROM appointments WHERE id = $1 AND chat_id = $2
), done AS (
  UPDATE appointments a
  SET status = 'cancelled', cancelled_at = now(), updated_at = now(),
      calendar_attempts = 0, calendar_next_attempt_at = now()
  FROM target t
  WHERE a.id = t.id AND a.chat_id = $2 AND a.status = 'booked' AND a.starts_at > now() + make_interval(mins => $3)
  RETURNING a.id, a.service_id, a.starts_at
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM done) THEN 'cancelled'
            WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'not_found'
            WHEN (SELECT status FROM target) = 'cancelled' THEN 'already_cancelled'
            WHEN (SELECT starts_at FROM target) <= now() THEN 'in_past'
            ELSE 'too_late' END AS outcome,
       d.id, s.name AS service, ${LOCAL('d.starts_at', '$4')} AS start_local
FROM (SELECT 1) one
LEFT JOIN done d ON true
LEFT JOIN services s ON s.id = d.service_id;`,
    `={{ [${P}.bookingId, ${TC}.chatId, ${CFG}.cancelNoticeMinutes, ${CFG}.timezone] }}`,
    { notes: 'Ownership lives in the WHERE clause: id AND chat_id. Someone else\'s booking number is "not_found".' }),
  bt.code('Cancel result', [1340, 300], code('cancel-result.js', { withClock: true })),
  ifNode(bt, 'Cancelled?', [1560, 300], condition('={{ $json.startCalendarSync }}', 'true', '', 'boolean')),
  bt.runWorkflow('Remove from calendar', [1780, 240], 'calendar', false),
  bt.returnJson('Return cancel', [2000, 300], "$('Cancel result').first().json.result"),
  bt.sql('Pause chat', [1120, 460],
    `WITH paused AS (
  UPDATE chats SET paused_until = now() + make_interval(mins => $2), pause_reason = $3
  WHERE chat_id = $1
  RETURNING chat_id, first_name, username
), logged AS (
  INSERT INTO handoffs (chat_id, reason) SELECT chat_id, $3 FROM paused RETURNING id
)
SELECT p.*,
       (SELECT coalesce(json_agg(r.text ORDER BY r.update_id), '[]'::json)
          FROM (SELECT update_id, text FROM updates WHERE chat_id = $1 AND kind = 'text'
                ORDER BY update_id DESC LIMIT 3) r) AS recent_messages
FROM paused p;`,
    `={{ [${TC}.chatId, ${CFG}.handoffPauseMinutes, ${P}.reason] }}`),
  bt.code('Handoff message', [1340, 460], code('handoff-message.js')),
  bt.telegram('Alert staff', [1560, 460], '={{ $json.staffChatId }}', '={{ $json.staffText }}'),
  bt.returnJson('Return handoff', [1780, 460], "$('Handoff message').first().json.result"),
], [
  ['Tool call', 'Config'],
  ['Config', 'Load business'],
  ['Load business', 'Validate tool call'],
  ['Validate tool call', 'Route'],
  ['Route', 'Answer', 0],
  ['Route', 'Busy times', 1],
  ['Route', 'Book slot', 2],
  ['Route', 'My bookings', 3],
  ['Route', 'Cancel booking', 4],
  ['Route', 'Pause chat', 5],
  ['Busy times', 'Free slots'],
  ['Book slot', 'Booking result'],
  ['Booking result', 'New booking?'],
  ['New booking?', 'Sync to calendar', 0],
  ['New booking?', 'Return booking', 1],
  ['Sync to calendar', 'Return booking'],
  ['Cancel booking', 'Cancel result'],
  ['Cancel result', 'Cancelled?'],
  ['Cancelled?', 'Remove from calendar', 0],
  ['Cancelled?', 'Return cancel', 1],
  ['Remove from calendar', 'Return cancel'],
  ['Pause chat', 'Handoff message'],
  ['Handoff message', 'Alert staff'],
  ['Alert staff', 'Return handoff'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 4. Calendar sync: mirror one appointment to Google Calendar. A failure never touches the booking.
// =====================================================================================================
const bc = builder('calendar');
const REQ = "$('Calendar request').first().json";
const calendarUrl = `{{ ${CFG}.calendarBaseUrl }}/calendar/v3/calendars/{{ encodeURIComponent(${CFG}.calendarId) }}/events`;
const googleRequest = (name, position, method, url, extra = {}) => bc.node(name, 'n8n-nodes-base.httpRequest', 4.2, position, {
  method,
  url,
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'googleCalendarOAuth2Api',
  ...extra,
  options: { timeout: 15000, response: { response: { fullResponse: true, neverError: true } } },
}, { credentials: CREDS.google, onError: 'continueRegularOutput' });
const calendar = workflow('calendar', 'Booking 4/6: calendar sync (one appointment)', [
  bc.note('About', [-40, -320], [1900, 170],
    '## Mirror one appointment to Google Calendar\nThe booking is already safe in Postgres; this only copies it. The event id is chosen at booking time, so a retried create gets **409** and counts as done, never a duplicate. Failures back off (1, 2, 4 ... 60 min) and *Maintenance* retries them; after CALENDAR_MAX_ATTEMPTS the staff group is told.', 4),
  bc.trigger('Appointment id', [0, 0]),
  configNode(bc, [220, 0]),
  bc.sql('Claim appointment', [440, 0],
    `UPDATE appointments a
SET calendar_claimed_at = now(), calendar_attempts = a.calendar_attempts + 1, updated_at = now()
FROM services s, staff st
WHERE a.id = $1 AND s.id = a.service_id AND st.id = a.staff_id
  AND ((a.status = 'booked' AND a.calendar_status IN ('pending', 'failed'))
    OR (a.status = 'cancelled' AND a.calendar_status IN ('pending', 'synced', 'failed')))
  AND (a.calendar_claimed_at IS NULL OR a.calendar_claimed_at < now() - interval '2 minutes')
RETURNING a.id, a.status, a.calendar_event_id, a.calendar_attempts, a.customer_name, a.customer_phone,
          s.name AS service_name, st.name AS staff_name,
          ${LOCAL('a.starts_at', '$2')} AS start_local, ${LOCAL('a.ends_at', '$2')} AS end_local;`,
    '={{ [Number($json.appointmentId ?? $json.id), $json.timezone] }}',
    { notes: 'No row = nothing to do, or another run is syncing it right now.' }),
  bc.code('Calendar request', [660, 0], code('calendar-request.js')),
  switchNode(bc, 'Create or delete', [880, 0], '$json.action', ['create', 'delete']),
  googleRequest('Google: create event', [1100, -100], 'POST', `=${calendarUrl}`, {
    sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.event) }}',
  }),
  googleRequest('Google: delete event', [1100, 100], 'DELETE', `=${calendarUrl}/{{ $json.eventId }}`),
  bc.code('Sync outcome', [1340, 0], [
    '// Reads Google\'s answer (full response, never thrown) and decides what to store.',
    "const config = $('Config').first().json;",
    "const req = $('Calendar request').first().json;",
    'const r = $input.first().json;',
    'const status = Number(r.statusCode || 0);',
    "const ok = req.action === 'create' ? [200, 201, 409].includes(status) : [200, 204, 404, 410].includes(status);",
    "const detail = r.body?.error?.message || r.error?.message || r.error || '';",
    'const backoff = Math.min(60, 2 ** Math.max(0, req.attempt - 1));',
    'return [{ json: {',
    '  appointmentId: req.appointmentId,',
    "  calendarStatus: ok ? (req.action === 'create' ? 'synced' : 'deleted') : 'failed',",
    "  error: ok ? null : `${req.action} failed: ${status ? `HTTP ${status}` : 'no response'} ${String(detail).slice(0, 200)}`.trim(),",
    '  retryInMinutes: ok ? 0 : backoff,',
    '  gaveUp: !ok && req.attempt >= config.calendarMaxAttempts,',
    '} }];',
  ].join('\n')),
  bc.sql('Save sync result', [1560, 0],
    `UPDATE appointments
SET calendar_status = $2, calendar_error = $3, calendar_claimed_at = NULL,
    calendar_next_attempt_at = now() + make_interval(mins => $4), updated_at = now()
WHERE id = $1
RETURNING id, calendar_status;`,
    '={{ [$json.appointmentId, $json.calendarStatus, $json.error, $json.retryInMinutes] }}',
    { notes: 'If the booking was cancelled while its event was being created, the row is now cancelled + synced, which Maintenance picks up and deletes.' }),
  ifNode(bc, 'Gave up?', [1780, 0], condition(`={{ $('Sync outcome').first().json.gaveUp }}`, 'true', '', 'boolean')),
  bc.telegram('Tell staff', [2000, -80], `={{ ${CFG}.staffChatId }}`,
    `={{ '<b>Calendar sync gave up</b> for booking #' + $('Sync outcome').first().json.appointmentId + ' after ' + ${REQ}.attempt + ' attempts: ' + $('Sync outcome').first().json.error + '. The booking itself is fine; add it to the calendar by hand.' }}`,
    { onError: 'continueRegularOutput' }),
], [
  ['Appointment id', 'Config'],
  ['Config', 'Claim appointment'],
  ['Claim appointment', 'Calendar request'],
  ['Calendar request', 'Create or delete'],
  ['Create or delete', 'Google: create event', 0],
  ['Create or delete', 'Google: delete event', 1],
  ['Google: create event', 'Sync outcome'],
  ['Google: delete event', 'Sync outcome'],
  ['Sync outcome', 'Save sync result'],
  ['Save sync result', 'Gave up?'],
  ['Gave up?', 'Tell staff', 0],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 5. Maintenance: reminders, calendar retries, restart stuck chats, retention. Every minute or on demand.
// =====================================================================================================
const bm = builder('maintenance');
const FORCE = `(${CFG}.body?.force === true)`;
const maintenance = workflow('maintenance', 'Booking 5/6: maintenance (reminders, retries, recovery)', [
  bm.note('About', [-40, -340], [2700, 170],
    '## Maintenance, every minute\nOne reminder per appointment (`reminded_at` is set by the same statement that selects it), calendar retries after their backoff, restarts chats whose run crashed, deletes old message texts. On demand: `POST /webhook/booking-maintenance` with `X-Admin-Secret`.', 6),
  bm.node('Every minute', 'n8n-nodes-base.scheduleTrigger', 1.2, [0, -80], {
    rule: { interval: [{ field: 'minutes', minutesInterval: 1 }] },
  }),
  bm.node('Run now', 'n8n-nodes-base.webhook', 2, [0, 120], {
    httpMethod: 'POST', path: 'booking-maintenance', authentication: 'headerAuth', responseMode: 'lastNode', options: {},
  }, { webhookId: uuid('webhook/booking-maintenance'), credentials: CREDS.adminSecret }),
  configNode(bm, [220, 20]),
  bm.sql('Claim due reminders', [440, 20],
    `UPDATE appointments a SET reminded_at = now(), updated_at = now()
FROM services s
WHERE s.id = a.service_id AND a.status = 'booked' AND a.reminded_at IS NULL
  AND a.starts_at > now() AND a.starts_at <= now() + make_interval(hours => $1)
  AND a.created_at < now() - interval '2 hours'
RETURNING a.id, a.chat_id, s.name AS service, ${LOCAL('a.starts_at', '$2')} AS start_local;`,
    '={{ [$json.reminderHours, $json.timezone] }}',
    { alwaysOutputData: true, notes: 'At most once per appointment. Bookings made in the last 2 hours get no reminder (the customer just booked).' }),
  ifNode(bm, 'Any reminders?', [660, 20], condition('={{ $json.id }}', 'notEmpty')),
  bm.code('Reminder text', [880, -100], code('reminder-text.js', { withClock: true })),
  bm.telegram('Send reminder', [1100, -100], '={{ $json.chatId }}', '={{ $json.text }}', { onError: 'continueRegularOutput' }),
  bm.sql('Calendar work', [1320, 20],
    `SELECT a.id FROM appointments a
WHERE ((a.status = 'booked' AND a.calendar_status IN ('pending', 'failed'))
    OR (a.status = 'cancelled' AND a.calendar_status IN ('pending', 'synced', 'failed')))
  AND a.calendar_attempts < $1
  AND (a.calendar_next_attempt_at <= now() OR $2)
  AND (a.calendar_claimed_at IS NULL OR a.calendar_claimed_at < now() - interval '2 minutes')
  AND (a.updated_at < now() - interval '20 seconds' OR $2)
ORDER BY a.id
LIMIT 50;`,
    `={{ [${CFG}.calendarMaxAttempts, ${FORCE}] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  ifNode(bm, 'Any calendar work?', [1540, 20], condition('={{ $json.id }}', 'notEmpty')),
  bm.runWorkflow('Sync calendar', [1760, -80], 'calendar', true, {
    onError: 'continueRegularOutput', alwaysOutputData: true, notes: 'One appointment at a time; a failure does not stop the others.',
  }),
  bm.sql('Stuck chats', [1980, 20],
    `SELECT c.chat_id FROM chats c
WHERE (c.lease_until IS NULL OR c.lease_until < now())
  AND EXISTS (SELECT 1 FROM updates u
              WHERE u.chat_id = c.chat_id AND u.status IN ('pending', 'processing')
                AND u.received_at < now() - make_interval(secs => $1))
ORDER BY c.chat_id
LIMIT 100;`,
    `={{ [${FORCE} ? 0 : 30] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  ifNode(bm, 'Any stuck?', [2200, 20], condition('={{ $json.chat_id }}', 'notEmpty')),
  bm.runWorkflow('Restart chat', [2420, -80], 'process', false),
  bm.sql('Purge old messages', [2640, 20],
    `WITH gone AS (
  DELETE FROM updates
  WHERE status IN ('done', 'failed') AND received_at < now() - make_interval(days => $1)
  RETURNING 1
)
SELECT count(*)::int AS purged FROM gone;`,
    `={{ [${CFG}.retentionDays] }}`,
    { executeOnce: true }),
  bm.code('Summary', [2860, 20], code('maintenance-summary.js')),
], [
  ['Every minute', 'Config'],
  ['Run now', 'Config'],
  ['Config', 'Claim due reminders'],
  ['Claim due reminders', 'Any reminders?'],
  ['Any reminders?', 'Reminder text', 0],
  ['Any reminders?', 'Calendar work', 1],
  ['Reminder text', 'Send reminder'],
  ['Send reminder', 'Calendar work'],
  ['Calendar work', 'Any calendar work?'],
  ['Any calendar work?', 'Sync calendar', 0],
  ['Any calendar work?', 'Stuck chats', 1],
  ['Sync calendar', 'Stuck chats'],
  ['Stuck chats', 'Any stuck?'],
  ['Any stuck?', 'Restart chat', 0],
  ['Any stuck?', 'Purge old messages', 1],
  ['Restart chat', 'Purge old messages'],
  ['Purge old messages', 'Summary'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 6. Error alert: any failure in the workflows above -> workflow_errors + the staff Telegram group.
// =====================================================================================================
const be = builder('error');
const errorAlert = workflow('error', 'Booking 6/6: error alert', [
  be.note('About', [-40, -200], [1100, 130],
    '## Error alert\nCalled by n8n when any booking workflow fails. Logs the failure to `workflow_errors` and posts it to the staff Telegram group with a link to the run. The message itself is retried by *Maintenance* when its lease expires.', 3),
  be.node('On workflow error', 'n8n-nodes-base.errorTrigger', 1, [0, 0], {}),
  configNode(be, [220, 0]),
  be.code('Format alert', [440, 0], code('format-alert.js')),
  be.sql('Log error', [660, 0],
    'INSERT INTO workflow_errors (workflow, node, message, execution_id) VALUES ($1, $2, $3, $4);',
    '={{ [$json.workflow, $json.node, $json.message, $json.executionId] }}',
    { onError: 'continueRegularOutput' }),
  be.telegram('Alert staff', [880, 0], "={{ $('Format alert').first().json.staffChatId }}", "={{ $('Format alert').first().json.text }}"),
], [
  ['On workflow error', 'Config'],
  ['Config', 'Format alert'],
  ['Format alert', 'Log error'],
  ['Log error', 'Alert staff'],
]);

// =====================================================================================================
// Canvas layout: node positions and the coloured section boxes behind them (sticky notes sized to their nodes).
// Rows wrap about 460 px lower; branches stack inside their section; the About note sits in an empty corner.
// =====================================================================================================
const LAYOUT = [
  [intake, {
    about: [840, 460, 600],
    nodes: {
      'Telegram webhook': [0, 0], Config: [200, 0], 'Parse update': [400, 0], Route: [600, 0],
      'Save update once': [0, 460], 'New update?': [200, 460], '200 OK': [400, 460], 'Process message': [600, 460],
      '200 Duplicate': [400, 660],
      '200 Ignored': [900, 0], '400 Not an update': [900, 200],
    },
    sections: [
      ['1 · Verify and parse', 5, 'Secret header checked by the webhook; the update is parsed and routed', ['Telegram webhook', 'Config', 'Parse update', 'Route']],
      ['2 · Store once, answer 200, hand over', 4, '`update_id` is the key: redeliveries are dropped', ['Save update once', 'New update?', '200 OK', 'Process message', '200 Duplicate']],
      ['3 · Not for the bot', 3, 'Other updates: 200 and ignored; junk: 400', ['200 Ignored', '400 Not an update']],
    ],
  }],
  [processMessage, {
    about: [1380, 760, 780],
    notes: { 'Tools note': [-20, 720, 340, 220] },
    nodes: {
      'Chat id': [0, 0], Config: [200, 0], 'Claim next message': [400, 0], 'Gate message': [600, 0], Route: [800, 0],
      'Load business': [0, 500], 'Build prompt': [200, 500], 'AI Agent': [440, 500], 'Final reply': [1000, 500],
      Claude: [360, 740], 'Chat memory': [540, 740],
      list_services: [740, 740], check_availability: [920, 740], book_appointment: [1100, 740],
      my_bookings: [740, 940], cancel_booking: [920, 940], handoff_to_human: [1100, 940],
      'Resume chat': [1160, 0], 'Send reply': [1360, 0], 'Record send failure': [1360, 200], 'Alert staff': [1560, 200],
      Finish: [1400, 500], 'More waiting?': [1600, 500], 'More?': [1800, 500], 'Process next message': [2000, 500],
    },
    sections: [
      ['1 · Claim the chat, gate the message', 5, 'Lease on the chat row; guards decide before any model call', ['Chat id', 'Config', 'Claim next message', 'Gate message', 'Route']],
      ['2 · Ask the agent', 6, 'Claude + Postgres memory + six tools; business data reloaded per message', ['Load business', 'Build prompt', 'AI Agent', 'Final reply', 'Claude', 'Chat memory', 'list_services', 'check_availability', 'book_appointment', 'my_bookings', 'cancel_booking', 'handoff_to_human']],
      ['3 · Send the reply', 4, 'Escaped HTML; a refused reply is logged and staff are told', ['Resume chat', 'Send reply', 'Record send failure', 'Alert staff']],
      ['4 · Release, then the next message', 2, 'A message that arrived meanwhile starts a new run', ['Finish', 'More waiting?', 'More?', 'Process next message']],
    ],
  }],
  [tools, {
    about: [1540, 400, 600],
    nodes: {
      'Tool call': [0, 0], Config: [200, 0], 'Load business': [400, 0], 'Validate tool call': [600, 0], Route: [800, 0],
      Answer: [1100, 0], 'Busy times': [1100, 200], 'Free slots': [1300, 200], 'My bookings': [1100, 400],
      'Pause chat': [1600, 0], 'Handoff message': [1800, 0], 'Alert staff': [2000, 0], 'Return handoff': [2000, 200],
      'Book slot': [0, 760], 'Booking result': [200, 760], 'New booking?': [400, 760], 'Return booking': [800, 760],
      'Sync to calendar': [600, 940],
      'Cancel booking': [1100, 760], 'Cancel result': [1300, 760], 'Cancelled?': [1500, 760], 'Return cancel': [1900, 760],
      'Remove from calendar': [1700, 940],
    },
    sections: [
      ['1 · Check the call', 5, 'Every argument checked against the business rules', ['Tool call', 'Config', 'Load business', 'Validate tool call', 'Route']],
      ['2 · Answer, free times, own bookings', 4, 'Refusals answered in place; reads only', ['Answer', 'Busy times', 'Free slots', 'My bookings']],
      ['3 · Book: Postgres decides', 6, '`book_slot()`: the exclusion constraint picks one winner', ['Book slot', 'Booking result', 'New booking?', 'Sync to calendar', 'Return booking']],
      ['4 · Cancel own bookings only', 3, 'Matches id AND chat_id; other ids read as not found', ['Cancel booking', 'Cancel result', 'Cancelled?', 'Remove from calendar', 'Return cancel']],
      ['5 · Hand over to a person', 2, 'Bot paused for this chat; staff group alerted', ['Pause chat', 'Handoff message', 'Alert staff', 'Return handoff']],
    ],
  }],
  [calendar, {
    about: [840, 400, 600],
    nodes: {
      'Appointment id': [0, 0], Config: [200, 0], 'Claim appointment': [400, 0], 'Calendar request': [600, 0],
      'Create or delete': [900, 0], 'Google: create event': [1100, -100], 'Google: delete event': [1100, 100],
      'Sync outcome': [0, 460], 'Save sync result': [200, 460], 'Gave up?': [400, 460], 'Tell staff': [600, 460],
    },
    sections: [
      ['1 · Claim the appointment', 5, '2-minute lease: two runs never sync one appointment', ['Appointment id', 'Config', 'Claim appointment', 'Calendar request']],
      ['2 · Call Google', 6, 'Create with a fixed id (409 = done); delete (404/410 = gone)', ['Create or delete', 'Google: create event', 'Google: delete event']],
      ['3 · Record the outcome', 4, 'Backoff 1, 2, 4 ... 60 min; staff told when it gives up', ['Sync outcome', 'Save sync result', 'Gave up?', 'Tell staff']],
    ],
  }],
  [maintenance, {
    about: [1320, 400, 400],
    nodes: {
      'Every minute': [0, -100], 'Run now': [0, 100], Config: [200, 0],
      'Claim due reminders': [480, 0], 'Any reminders?': [680, 0], 'Reminder text': [880, 0], 'Send reminder': [1080, 0],
      'Purge old messages': [1360, 0], Summary: [1560, 0],
      'Calendar work': [0, 460], 'Any calendar work?': [200, 460], 'Sync calendar': [400, 460],
      'Stuck chats': [680, 460], 'Any stuck?': [880, 460], 'Restart chat': [1080, 460],
    },
    sections: [
      ['Triggers', 7, 'Every minute, or POST with X-Admin-Secret', ['Every minute', 'Run now', 'Config']],
      ['1 · Reminders, once', 4, '`reminded_at` is claimed with the select', ['Claim due reminders', 'Any reminders?', 'Reminder text', 'Send reminder']],
      ['2 · Calendar retries', 6, 'Failed syncs whose backoff is over', ['Calendar work', 'Any calendar work?', 'Sync calendar']],
      ['3 · Restart stuck chats', 5, 'Waiting over 30 s with no live lease', ['Stuck chats', 'Any stuck?', 'Restart chat']],
      ['4 · Retention, summary', 2, 'Old message texts deleted', ['Purge old messages', 'Summary']],
    ],
  }],
  [errorAlert, {
    about: [0, 220, 1000],
    nodes: { 'On workflow error': [0, 0], Config: [200, 0], 'Format alert': [400, 0], 'Log error': [600, 0], 'Alert staff': [800, 0] },
    sections: [['Log and alert', 3, '`workflow_errors` table + staff Telegram group, with a link to the run', ['On workflow error', 'Config', 'Format alert', 'Log error', 'Alert staff']]],
  }],
];

for (const [wf, L] of LAYOUT) {
  const b = builder(`${wf.id}-layout`);
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.stickyNote') continue;
    if (!L.nodes[n.name]) throw new Error(`layout: no position for ${wf.name} / ${n.name}`);
    n.position = L.nodes[n.name];
  }
  const about = wf.nodes.find((n) => n.name === 'About');
  about.position = [L.about[0], L.about[1]];
  about.parameters = { ...about.parameters, width: L.about[2], height: 220, color: 7 };
  for (const [name, [x, y, width, height]] of Object.entries(L.notes ?? {})) {
    const n = wf.nodes.find((m) => m.name === name);
    n.position = [x, y];
    n.parameters = { ...n.parameters, width, height };
  }
  const boxes = L.sections.map(([title, color, sub, members]) => {
    const pts = members.map((m) => L.nodes[m]);
    const minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0]));
    const minY = Math.min(...pts.map((p) => p[1])), maxY = Math.max(...pts.map((p) => p[1]));
    return b.note(title, [minX - 60, minY - 130], [maxX - minX + 220, maxY - minY + 290], `## ${title}\n${sub}`, color);
  });
  // Section boxes and the About note must not overlap each other.
  const rect = (n) => [n.position[0], n.position[1], n.position[0] + n.parameters.width, n.position[1] + n.parameters.height];
  const rects = [...boxes, about].map((n) => [n.name, rect(n)]);
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const [[an, a], [bn, c]] = [rects[i], rects[j]];
    if (a[0] < c[2] && c[0] < a[2] && a[1] < c[3] && c[1] < a[3]) throw new Error(`layout: "${an}" overlaps "${bn}" in ${wf.name}`);
  }
  wf.nodes = [...boxes, ...wf.nodes];
}

mkdirSync(join(root, 'workflows'), { recursive: true });
const files = [
  ['1-telegram-intake.json', intake],
  ['2-process-message.json', processMessage],
  ['3-booking-tools.json', tools],
  ['4-calendar-sync.json', calendar],
  ['5-maintenance.json', maintenance],
  ['6-error-alert.json', errorAlert],
];
for (const [file, wf] of files) writeFileSync(join(root, 'workflows', file), JSON.stringify(wf, null, 2) + '\n');
console.log(`built ${files.length} workflows in workflows/`);
