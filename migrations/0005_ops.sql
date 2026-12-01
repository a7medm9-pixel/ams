-- 0005: tasks, notifications, OTP / customer sessions, imports

CREATE TABLE task_rules (
  key           text PRIMARY KEY,
  name_ar       text NOT NULL,
  description   text,
  enabled       boolean NOT NULL DEFAULT true,
  params        jsonb NOT NULL DEFAULT '{}'::jsonb,
  assignee_role text,
  priority      text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES users(id)
);

CREATE TABLE tasks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title          text NOT NULL,
  description    text,
  kind           text NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual','auto')),
  rule_key       text REFERENCES task_rules(key),
  dedupe_key     text UNIQUE,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','dismissed')),
  priority       text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  due_at         timestamptz,
  assignee_id    uuid REFERENCES users(id),
  assignee_role  text,
  order_id       uuid REFERENCES orders(id),
  shipment_id    uuid REFERENCES shipments(id),
  package_id     uuid REFERENCES packages(id),
  delivery_id    uuid REFERENCES deliveries(id),
  customer_id    uuid REFERENCES customers(id),
  purchase_id    uuid REFERENCES purchases(id),
  snoozed_until  timestamptz,
  completed_at   timestamptz,
  completed_by   uuid REFERENCES users(id),
  auto_closed    boolean NOT NULL DEFAULT false,
  resolution_note text,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_tasks_open ON tasks (status, due_at) WHERE status IN ('open','in_progress');
CREATE INDEX ix_tasks_assignee ON tasks (assignee_id, status);
CREATE INDEX ix_tasks_order ON tasks (order_id);
CREATE INDEX ix_tasks_role ON tasks (assignee_role, status);

CREATE TABLE task_events (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id  uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at       timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES users(id),
  action   text NOT NULL,
  note     text,
  data     jsonb
);
CREATE INDEX ix_task_events_task ON task_events (task_id, at);

CREATE TABLE notification_templates (
  key        text PRIMARY KEY,
  name_ar    text NOT NULL,
  event_key  text,
  body_ar    text NOT NULL,
  body_en    text,
  enabled    boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id)
);

CREATE TABLE notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid REFERENCES orders(id),
  customer_id         uuid REFERENCES customers(id),
  channel             text NOT NULL CHECK (channel IN ('whatsapp_link','whatsapp_api')),
  template_key        text,
  to_phone            text NOT NULL,
  body                text NOT NULL,
  status              text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','queued','sent','delivered','read','failed','not_configured','cancelled')),
  provider            text,
  provider_message_id text,
  attempts            int NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz,
  last_error          text,
  dedupe_key          text UNIQUE,
  prepared_by         uuid REFERENCES users(id),
  confirmed_by        uuid REFERENCES users(id),
  sent_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_notifications_order ON notifications (order_id);
CREATE INDEX ix_notifications_queue ON notifications (status, next_attempt_at) WHERE status IN ('queued','failed');

CREATE TABLE otp_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL,
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  ip          text,
  provider    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_otp_phone ON otp_challenges (phone, created_at DESC);

CREATE TABLE customer_sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone      text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  ip         text,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE imports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('orders','payments','expenses','followup')),
  filename      text,
  file_sha256   text,
  attachment_id uuid REFERENCES attachments(id),
  status        text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','mapped','validated','committed','failed')),
  headers       jsonb,
  mapping       jsonb,
  options       jsonb,
  stats         jsonb,
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  committed_at  timestamptz,
  committed_by  uuid REFERENCES users(id)
);

CREATE TABLE import_rows (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id   uuid NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  row_no      int NOT NULL,
  raw         jsonb NOT NULL,
  mapped      jsonb,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','valid','invalid','duplicate','imported','skipped')),
  error       text,
  entity_type text,
  entity_id   uuid,
  UNIQUE (import_id, row_no)
);
