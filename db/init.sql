-- Runs once when the Postgres container is first created.
-- Two databases: "n8n" (n8n's own data) and "booking" (this project's data).
CREATE DATABASE booking;
\connect booking

CREATE EXTENSION IF NOT EXISTS btree_gist; -- lets one EXCLUDE constraint mix "=" (staff) and "&&" (time ranges)

-- ---------------------------------------------------------------------------------------------------
-- The business. Edit these rows, not the workflows: the agent's prompt and every tool read them.
-- ---------------------------------------------------------------------------------------------------
CREATE TABLE staff (
  id      serial PRIMARY KEY,
  name    text    NOT NULL,
  active  boolean NOT NULL DEFAULT true
);

CREATE TABLE services (
  id            serial PRIMARY KEY,
  code          text    NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_]+$'),
  name          text    NOT NULL,
  duration_min  int     NOT NULL CHECK (duration_min BETWEEN 5 AND 480),
  price_cents   int     NOT NULL CHECK (price_cents >= 0),
  active        boolean NOT NULL DEFAULT true
);

-- Opening hours in local business time. ISO weekday: 1 = Monday ... 7 = Sunday. No row = closed.
-- Several rows per day are allowed (a lunch break is two rows).
CREATE TABLE opening_hours (
  weekday  smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  opens    time     NOT NULL,
  closes   time     NOT NULL,
  PRIMARY KEY (weekday, opens),
  CHECK (closes > opens)
);

INSERT INTO staff (name) VALUES ('Alex');
INSERT INTO services (code, name, duration_min, price_cents) VALUES
  ('haircut',       'Haircut',              30, 2500),
  ('beard_trim',    'Beard trim',           20, 1500),
  ('haircut_beard', 'Haircut + beard trim', 50, 3500),
  ('kids_cut',      'Kids cut (under 12)',  30, 1800);
INSERT INTO opening_hours (weekday, opens, closes) VALUES
  (1, '09:00', '18:00'), (2, '09:00', '18:00'), (3, '09:00', '18:00'), (4, '09:00', '18:00'), (5, '09:00', '18:00'),
  (6, '10:00', '16:00');

-- ---------------------------------------------------------------------------------------------------
-- Conversations
-- ---------------------------------------------------------------------------------------------------
-- One row per Telegram chat. The lease makes sure one message per chat is processed at a time.
CREATE TABLE chats (
  chat_id          bigint PRIMARY KEY,
  first_name       text,
  username         text,
  paused_until     timestamptz,           -- set by handoff_to_human: the bot stays silent until then
  pause_reason     text,
  lease_until      timestamptz,           -- a run holds this chat until then (crash = lease expires)
  lease_token      text,                  -- n8n execution id of the holder
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_message_at  timestamptz
);

-- Every Telegram update we accepted. update_id is Telegram's own id: the primary key makes redelivery harmless.
--   pending -> processing -> done
--                 \-> (run crashed, lease expired) -> processing again (attempts + 1) -> failed after MAX_ATTEMPTS
CREATE TABLE updates (
  update_id     bigint PRIMARY KEY,
  chat_id       bigint      NOT NULL REFERENCES chats (chat_id),
  kind          text        NOT NULL CHECK (kind IN ('text', 'other')),
  text          text,
  text_length   int         NOT NULL DEFAULT 0,
  recent_count  int         NOT NULL DEFAULT 1,   -- messages from this chat in the 60 s before this one (rate limit)
  status        text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  route         text,                             -- what the gate decided: agent, paused, rate_limited, too_long ...
  attempts      int         NOT NULL DEFAULT 0,
  reply_text    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  claimed_at    timestamptz,
  processed_at  timestamptz
);
CREATE INDEX updates_chat_pending_idx ON updates (chat_id, update_id) WHERE status IN ('pending', 'processing');
CREATE INDEX updates_chat_received_idx ON updates (chat_id, received_at);

CREATE TABLE handoffs (
  id           bigserial PRIMARY KEY,
  chat_id      bigint      NOT NULL REFERENCES chats (chat_id),
  reason       text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resumed_at   timestamptz
);

-- ---------------------------------------------------------------------------------------------------
-- Appointments. Times are stored in UTC (timestamptz); the tools talk local time and Postgres converts.
-- ---------------------------------------------------------------------------------------------------
CREATE TABLE appointments (
  id                        bigserial PRIMARY KEY,
  chat_id                   bigint      NOT NULL REFERENCES chats (chat_id),
  staff_id                  int         NOT NULL REFERENCES staff (id),
  service_id                int         NOT NULL REFERENCES services (id),
  customer_name             text        NOT NULL,
  customer_phone            text        NOT NULL,
  starts_at                 timestamptz NOT NULL,
  ends_at                   timestamptz NOT NULL,
  price_cents               int         NOT NULL,
  status                    text        NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
  created_at                timestamptz NOT NULL DEFAULT now(),
  cancelled_at              timestamptz,
  reminded_at               timestamptz,  -- reminder sent (never twice)
  -- Google Calendar mirror. The event id is chosen here, at booking time, so a retried "create" cannot make a
  -- second event (Google answers 409 for an id that exists, which the sync treats as success).
  calendar_event_id         text        NOT NULL DEFAULT 'bk' || replace(gen_random_uuid()::text, '-', ''),
  calendar_status           text        NOT NULL DEFAULT 'pending'
                            CHECK (calendar_status IN ('pending', 'synced', 'failed', 'deleted')),
  calendar_attempts         int         NOT NULL DEFAULT 0,
  calendar_error            text,
  calendar_next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  calendar_claimed_at       timestamptz,
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- The rule that matters: one staff member can never hold two overlapping booked appointments.
  -- Checked by Postgres inside the INSERT, so two customers racing for the same slot cannot both win.
  CONSTRAINT appointments_no_overlap
    EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE (status = 'booked')
);
CREATE INDEX appointments_chat_idx ON appointments (chat_id, starts_at);
CREATE INDEX appointments_calendar_idx ON appointments (calendar_next_attempt_at) WHERE calendar_status IN ('pending', 'failed');
CREATE INDEX appointments_reminder_idx ON appointments (starts_at) WHERE status = 'booked' AND reminded_at IS NULL;

-- Books one slot for one chat. The caller has already checked opening hours, lead time and the service;
-- this function owns the parts that must be atomic:
--   * one booking request per chat at a time (advisory lock), so a double tap cannot book twice;
--   * the same request repeated returns the first booking (idempotent);
--   * a chat may hold at most p_max_active upcoming bookings;
--   * staff are tried in order; the exclusion constraint decides who is free, even under concurrency.
-- Outcomes: booked | already_booked | overlaps_own | too_many | slot_taken
CREATE FUNCTION book_slot(
  p_chat_id bigint, p_service_id int, p_start_local timestamp, p_tz text,
  p_name text, p_phone text, p_max_active int
) RETURNS TABLE (outcome text, appointment_id bigint, staff_name text)
LANGUAGE plpgsql AS $$
DECLARE
  v_start timestamptz := p_start_local AT TIME ZONE p_tz;
  v_end   timestamptz;
  v_price int;
  v_staff record;
  v_id    bigint;
BEGIN
  SELECT v_start + make_interval(mins => s.duration_min), s.price_cents INTO v_end, v_price
  FROM services s WHERE s.id = p_service_id AND s.active;
  IF v_end IS NULL THEN RAISE EXCEPTION 'unknown or inactive service %', p_service_id; END IF;

  PERFORM pg_advisory_xact_lock(p_chat_id);

  SELECT a.id, st.name INTO v_id, staff_name
  FROM appointments a JOIN staff st ON st.id = a.staff_id
  WHERE a.chat_id = p_chat_id AND a.status = 'booked' AND a.service_id = p_service_id AND a.starts_at = v_start;
  IF v_id IS NOT NULL THEN
    outcome := 'already_booked'; appointment_id := v_id; RETURN NEXT; RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM appointments a WHERE a.chat_id = p_chat_id AND a.status = 'booked'
             AND tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(v_start, v_end, '[)')) THEN
    outcome := 'overlaps_own'; RETURN NEXT; RETURN;
  END IF;

  IF (SELECT count(*) FROM appointments a WHERE a.chat_id = p_chat_id AND a.status = 'booked' AND a.starts_at > now())
     >= p_max_active THEN
    outcome := 'too_many'; RETURN NEXT; RETURN;
  END IF;

  FOR v_staff IN SELECT st.id, st.name FROM staff st WHERE st.active ORDER BY st.id LOOP
    BEGIN
      INSERT INTO appointments (chat_id, staff_id, service_id, customer_name, customer_phone, starts_at, ends_at, price_cents)
      VALUES (p_chat_id, v_staff.id, p_service_id, p_name, p_phone, v_start, v_end, v_price)
      RETURNING id INTO v_id;
      outcome := 'booked'; appointment_id := v_id; staff_name := v_staff.name;
      RETURN NEXT; RETURN;
    EXCEPTION WHEN exclusion_violation THEN
      NULL; -- this person is busy then (maybe booked a millisecond ago): try the next one
    END;
  END LOOP;

  outcome := 'slot_taken'; RETURN NEXT;
END $$;

-- ---------------------------------------------------------------------------------------------------
-- Operations
-- ---------------------------------------------------------------------------------------------------
CREATE TABLE workflow_errors (
  id            bigserial PRIMARY KEY,
  workflow      text,
  node          text,
  message       text,
  execution_id  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Daily numbers for the owner: conversations, bookings, how fast the bot answers.
CREATE VIEW bot_daily AS
WITH m AS (
  SELECT
    date_trunc('day', received_at)::date                                           AS day,
    count(*)                                                                       AS messages,
    count(DISTINCT chat_id)                                                        AS chats,
    count(*) FILTER (WHERE route = 'agent')                                        AS answered_by_ai,
    count(*) FILTER (WHERE route IN ('rate_limited', 'too_long', 'unsupported'))   AS refused_by_guards,
    count(*) FILTER (WHERE route = 'paused')                                       AS held_for_staff,
    count(*) FILTER (WHERE status = 'failed')                                      AS failed,
    round(percentile_cont(0.5) WITHIN GROUP
          (ORDER BY extract(epoch FROM processed_at - received_at))::numeric, 2)   AS median_seconds_to_reply
  FROM updates
  GROUP BY 1
), b AS (
  SELECT date_trunc('day', created_at)::date AS day,
         count(*)                                    AS bookings_made,
         count(*) FILTER (WHERE status = 'cancelled') AS bookings_cancelled
  FROM appointments
  GROUP BY 1
)
SELECT m.*, coalesce(b.bookings_made, 0) AS bookings_made, coalesce(b.bookings_cancelled, 0) AS bookings_cancelled
FROM m LEFT JOIN b USING (day)
ORDER BY day DESC;
