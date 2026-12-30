-- "Do not ask for the code on this device": a browser on which the second sign-in step was completed and the person chose to be remembered.
-- Only the hash of the browser's token is kept. It replaces the code, never the password, and lasts `security.trusted_device_days` from
-- created_at. A row is deleted when the password, the roles, the state or the second step of the user changes.
CREATE TABLE trusted_devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_trusted_devices_user ON trusted_devices (user_id);
