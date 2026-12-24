-- 0016: money the management sends to a cash box holder outside of any order (e.g. from the UAE to the Damascus box).
--  It does NOT touch the box until the holder confirms receiving it: only then is one 'owner_deposit' movement booked, dated at the confirmation.
--  Until then it stays "open" and is shown to the management so it can be followed up. Never income, never an expense.
--    pending   = sent, waiting for the holder            problem   = the holder says it did not arrive / the amount is different (answer_note)
--    received  = confirmed by the holder (in the box)     cancelled = withdrawn by the management, or its movement was voided afterwards
CREATE TABLE cash_sends (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref           text NOT NULL UNIQUE,
  box_id        uuid NOT NULL REFERENCES cash_boxes(id),
  holder_id     uuid NOT NULL REFERENCES users(id),        -- who must confirm (the box holder when it was sent)
  amount        numeric(18,4) NOT NULL CHECK (amount > 0),
  currency      currency_code NOT NULL,
  method        text,                                      -- how it was sent: an exchange office, with a person …
  note          text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','problem','received','cancelled')),
  sent_by       uuid NOT NULL REFERENCES users(id),
  sent_at       timestamptz NOT NULL DEFAULT now(),
  answered_at   timestamptz,                               -- the holder's last answer (received, or a problem)
  answer_note   text,
  movement_id   uuid UNIQUE REFERENCES cash_movements(id),
  cancelled_by  uuid REFERENCES users(id),
  cancelled_at  timestamptz,
  cancel_reason text,
  CONSTRAINT chk_cash_send_received CHECK (status <> 'received' OR (movement_id IS NOT NULL AND answered_at IS NOT NULL)),
  CONSTRAINT chk_cash_send_open CHECK (status NOT IN ('pending','problem') OR movement_id IS NULL),
  CONSTRAINT chk_cash_send_problem CHECK (status <> 'problem' OR length(btrim(COALESCE(answer_note, ''))) > 0),
  CONSTRAINT chk_cash_send_cancelled CHECK (status <> 'cancelled' OR (cancelled_at IS NOT NULL AND length(btrim(COALESCE(cancel_reason, ''))) > 0))
);
CREATE INDEX ix_cash_sends_box ON cash_sends (box_id, sent_at DESC);
CREATE INDEX ix_cash_sends_open ON cash_sends (sent_at) WHERE status IN ('pending','problem');

-- what was sent never changes, and an answer cannot be taken back (a wrong confirmation is undone by voiding its movement → cancelled)
CREATE FUNCTION guard_cash_sends() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cash sends cannot be deleted: cancel them' USING ERRCODE = '42501';
  END IF;
  IF (NEW.ref, NEW.box_id, NEW.holder_id, NEW.amount, NEW.currency, NEW.sent_by, NEW.sent_at)
     IS DISTINCT FROM (OLD.ref, OLD.box_id, OLD.holder_id, OLD.amount, OLD.currency, OLD.sent_by, OLD.sent_at) THEN
    RAISE EXCEPTION 'cash send core fields are immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.movement_id IS NOT NULL AND NEW.movement_id IS DISTINCT FROM OLD.movement_id THEN
    RAISE EXCEPTION 'the movement of a confirmed cash send cannot change' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'cancelled' OR (OLD.status = 'received' AND NEW.status <> 'cancelled') OR (OLD.status = 'problem' AND NEW.status = 'pending') THEN
    RAISE EXCEPTION 'invalid cash send status change: % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_cash_sends BEFORE UPDATE OR DELETE ON cash_sends FOR EACH ROW EXECUTE FUNCTION guard_cash_sends();
CREATE TRIGGER trg_audit_cash_sends AFTER INSERT OR UPDATE OR DELETE ON cash_sends FOR EACH ROW EXECUTE FUNCTION audit_row();
