-- 0019: a customer payment that was handed to a cash box counts only once the HOLDER of that box confirms receiving it.
--  Until then the payment is 'pending', points at the box with confirm_box_id, and is NOT in the box (cash_box_id stays empty), so no balance,
--  ledger or closing can count it by mistake. The confirmation approves it and puts it in the box in one step, dated at that moment (boxed_at).
--  «لم أستلمه» leaves it pending with the holder's note: it may still arrive, or be rejected / withdrawn.
--  Payments already recorded keep their state (confirm_box_id is empty for them).
ALTER TABLE payments ADD COLUMN confirm_box_id   uuid REFERENCES cash_boxes(id);
ALTER TABLE payments ADD COLUMN boxed_at         timestamptz;   -- when it entered the box (the holder's confirmation), not when it was recorded
ALTER TABLE payments ADD COLUMN box_problem_at   timestamptz;
ALTER TABLE payments ADD COLUMN box_problem_note text;
ALTER TABLE payments ADD CONSTRAINT chk_payment_box_confirm CHECK (
  CASE WHEN confirm_box_id IS NULL THEN boxed_at IS NULL AND box_problem_at IS NULL
       ELSE entry_kind = 'payment' AND kind IN ('deposit','later')
        AND (status = 'approved') = (cash_box_id IS NOT NULL) AND (cash_box_id IS NULL) = (boxed_at IS NULL)
        AND (cash_box_id IS NULL OR cash_box_id = confirm_box_id) END);
ALTER TABLE payments ADD CONSTRAINT chk_payment_box_problem CHECK (box_problem_at IS NULL OR length(btrim(COALESCE(box_problem_note, ''))) > 0);
CREATE INDEX ix_payments_confirm_box ON payments (confirm_box_id) WHERE confirm_box_id IS NOT NULL AND status = 'pending';

CREATE OR REPLACE FUNCTION guard_payments() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments are append-only: record a reversal entry instead' USING ERRCODE = '42501';
  END IF;
  IF (NEW.order_id, NEW.kind, NEW.entry_kind, NEW.reverses_payment_id, NEW.amount, NEW.currency, NEW.fx_rate,
      NEW.usd_amount, NEW.credited_amount, NEW.paid_at, NEW.delivery_id, NEW.created_by, NEW.confirm_box_id)
     IS DISTINCT FROM
     (OLD.order_id, OLD.kind, OLD.entry_kind, OLD.reverses_payment_id, OLD.amount, OLD.currency, OLD.fx_rate,
      OLD.usd_amount, OLD.credited_amount, OLD.paid_at, OLD.delivery_id, OLD.created_by, OLD.confirm_box_id) THEN
    RAISE EXCEPTION 'payment core fields are immutable: record a reversal entry instead' USING ERRCODE = '42501';
  END IF;
  -- money enters a box once: by the holder's confirmation, and it never moves to another box
  IF (NEW.cash_box_id, NEW.boxed_at) IS DISTINCT FROM (OLD.cash_box_id, OLD.boxed_at)
     AND NOT (OLD.status = 'pending' AND OLD.confirm_box_id IS NOT NULL AND OLD.cash_box_id IS NULL) THEN
    RAISE EXCEPTION 'the cash box of a payment cannot change' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'approved' THEN
    IF NOT (OLD.kind = 'delivery_collection' AND OLD.entry_kind = 'payment' AND OLD.reversed_at IS NULL AND NEW.status = 'pending'
            AND COALESCE(current_setting('ams.settlement_void', true), '') = 'on') THEN
      RAISE EXCEPTION 'an approved payment cannot be un-approved: record a reversal entry' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
