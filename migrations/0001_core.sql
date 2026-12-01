-- AS GROUP AMS — 0001 core: identity, RBAC, settings, audit, files, infrastructure
-- All money columns elsewhere use NUMERIC (never floating point). Timestamps are timestamptz (UTC).

CREATE DOMAIN currency_code AS text CHECK (VALUE ~ '^[A-Z]{3}$');

-- Gap-free, per-year reference counters (incremented inside the creating transaction)
CREATE TABLE counters (
  name  text NOT NULL,
  year  int  NOT NULL,
  value int  NOT NULL DEFAULT 0,
  PRIMARY KEY (name, year)
);

CREATE FUNCTION next_counter(p_name text, p_year int) RETURNS int AS $$
  INSERT INTO counters(name, year, value) VALUES (p_name, p_year, 1)
  ON CONFLICT (name, year) DO UPDATE SET value = counters.value + 1
  RETURNING value;
$$ LANGUAGE sql;

CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- ───────────── identity ─────────────
CREATE TABLE users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username             text NOT NULL CHECK (username = lower(username) AND length(username) >= 3),
  full_name            text NOT NULL,
  email                text,
  phone                text,
  password_hash        text,
  must_change_password boolean NOT NULL DEFAULT false,
  is_active            boolean NOT NULL DEFAULT true,
  timezone             text NOT NULL DEFAULT 'Asia/Damascus',
  language             text NOT NULL DEFAULT 'ar' CHECK (language IN ('ar','en')),
  totp_secret_enc      text,
  totp_enabled         boolean NOT NULL DEFAULT false,
  recovery_codes       jsonb NOT NULL DEFAULT '[]'::jsonb,
  failed_login_count   int NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  last_login_at        timestamptz,
  last_login_ip        text,
  deactivated_at       timestamptz,
  deactivated_by       uuid,
  notes                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_users_username ON users (username);
CREATE UNIQUE INDEX ux_users_email ON users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key         text NOT NULL UNIQUE,
  name_ar     text NOT NULL,
  description text,
  is_system   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE permissions (
  key         text PRIMARY KEY,
  module      text NOT NULL,
  label_ar    text NOT NULL,
  sensitive   boolean NOT NULL DEFAULT false
);

CREATE TABLE role_permissions (
  role_id        uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key text NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

CREATE TABLE user_roles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

-- Per-user customisation on top of roles (deny wins over allow)
CREATE TABLE user_permission_overrides (
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_key text NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  effect         text NOT NULL CHECK (effect IN ('allow','deny')),
  PRIMARY KEY (user_id, permission_key)
);

-- Scope: which warehouses / shipments a user is assigned to
CREATE TABLE user_scopes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_type text NOT NULL CHECK (scope_type IN ('warehouse','shipment')),
  scope_id   uuid NOT NULL,
  PRIMARY KEY (user_id, scope_type, scope_id)
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  mfa_verified boolean NOT NULL DEFAULT false,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX ix_sessions_user ON sessions (user_id);

CREATE TABLE login_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid,
  username   text,
  success    boolean NOT NULL,
  reason     text,
  ip         text,
  user_agent text,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_login_events_user ON login_events (user_id, at DESC);

CREATE TABLE password_resets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────── settings / audit / files / infra ─────────────
CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);

CREATE TABLE audit_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid,
  actor_name  text,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  reason      text,
  ip          text,
  request_id  text
);
CREATE INDEX ix_audit_entity ON audit_logs (entity_type, entity_id);
CREATE INDEX ix_audit_at ON audit_logs (at DESC);
CREATE INDEX ix_audit_actor ON audit_logs (actor_id, at DESC);

CREATE TABLE attachments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key   text NOT NULL UNIQUE,
  original_name text NOT NULL,
  mime          text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  sha256        text NOT NULL,
  kind          text NOT NULL DEFAULT 'other',
  entity_type   text,
  entity_id     text,
  uploaded_by   uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);
CREATE INDEX ix_attachments_entity ON attachments (entity_type, entity_id);

CREATE TABLE idempotency_keys (
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  status_code  int  NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE rate_limits (
  bucket       text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  count        int NOT NULL
);
