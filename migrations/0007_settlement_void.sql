-- 0007: voiding a courier settlement may take a collection back from "approved" to "pending".
--
-- A courier collection is approved only while its cash is fully settled with the accountant. Voiding a settlement removes that
-- coverage, so the collection has to return to "pending" (cash held by the courier again) — otherwise a mistaken full settlement
-- could never be corrected: the payment could not be reversed while it sits in a posted settlement, and the settlement could not
-- be voided while its payment stays approved.
--
-- This is the ONLY un-approval the database lets through: it must be a delivery collection, going back to `pending`, inside a
-- transaction that explicitly opted in (the app sets `ams.settlement_void` locally while voiding). Everything else keeps the rule
-- "an approved payment is corrected with a reversal entry".
CREATE OR REPLACE FUNCTION guard_payments() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments are append-only: record a reversal entry instead' USING ERRCODE = '42501';
  END IF;
  IF (NEW.order_id, NEW.kind, NEW.entry_kind, NEW.reverses_payment_id, NEW.amount, NEW.currency, NEW.fx_rate,
      NEW.usd_amount, NEW.credited_amount, NEW.paid_at, NEW.delivery_id, NEW.created_by)
     IS DISTINCT FROM
     (OLD.order_id, OLD.kind, OLD.entry_kind, OLD.reverses_payment_id, OLD.amount, OLD.currency, OLD.fx_rate,
      OLD.usd_amount, OLD.credited_amount, OLD.paid_at, OLD.delivery_id, OLD.created_by) THEN
    RAISE EXCEPTION 'payment core fields are immutable: record a reversal entry instead' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'approved' THEN
    IF NOT (OLD.kind = 'delivery_collection' AND OLD.entry_kind = 'payment' AND OLD.reversed_at IS NULL AND NEW.status = 'pending'
            AND COALESCE(current_setting('ams.settlement_void', true), '') = 'on') THEN
      RAISE EXCEPTION 'an approved payment cannot be un-approved: record a reversal entry' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
