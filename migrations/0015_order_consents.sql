-- 0015: the customer's own agreement to an order, given on the secret order link before the order goes ahead.
--  Every row is evidence and never changes: what the customer was shown (snapshot), the full policy text they agreed to, when and from where.
--  An approval counts only while `terms_hash` still equals the order's current products / quantities / prices, so any later change
--  automatically needs a new approval; nothing has to be "cleared".
--    approved = the customer agreed      changes = the customer asked for a correction (note)      waived = management went ahead without it (note = why)
CREATE TABLE order_consents (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  kind         text NOT NULL CHECK (kind IN ('approved','changes','waived')),
  terms_hash   text NOT NULL,
  snapshot     jsonb NOT NULL,
  policy_text  text NOT NULL,
  policy_hash  text NOT NULL,
  note         text,
  actor_id     uuid REFERENCES users(id),                -- staff member of a 'waived' row; NULL = the customer
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_consent_note CHECK (kind = 'approved' OR length(btrim(COALESCE(note, ''))) > 0),
  CONSTRAINT chk_consent_actor CHECK ((kind = 'waived') = (actor_id IS NOT NULL))
);
CREATE INDEX ix_order_consents_order ON order_consents (order_id, id DESC);
CREATE TRIGGER trg_immutable_order_consents BEFORE UPDATE OR DELETE ON order_consents FOR EACH ROW EXECUTE FUNCTION forbid_change();
