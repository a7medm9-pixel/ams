-- 0006: database-level guards — audit triggers, append-only ledgers, allocation limits, closed-shipment lock

-- ───────────── generic row audit (actor/reason come from per-transaction settings set by the app) ─────────────
CREATE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  v_before jsonb;
  v_after  jsonb;
  v_id     text;
  v_strip  text[] := ARRAY['password_hash','totp_secret_enc','recovery_codes','token_hash','tracking_token_hash','code_hash'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_before := NULL;
    v_after  := to_jsonb(NEW) - v_strip;
    v_id     := to_jsonb(NEW) ->> 'id';
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT jsonb_object_agg(n.key, n.value) INTO v_after
      FROM jsonb_each(to_jsonb(NEW) - v_strip) n
     WHERE (to_jsonb(OLD) -> n.key) IS DISTINCT FROM n.value;
    IF v_after IS NULL THEN RETURN NEW; END IF;      -- nothing (audited) changed
    SELECT jsonb_object_agg(o.key, o.value) INTO v_before
      FROM jsonb_each(to_jsonb(OLD) - v_strip) o
     WHERE o.key IN (SELECT jsonb_object_keys(v_after));
    v_id := to_jsonb(NEW) ->> 'id';
  ELSE
    v_before := to_jsonb(OLD) - v_strip;
    v_after  := NULL;
    v_id     := to_jsonb(OLD) ->> 'id';
  END IF;
  INSERT INTO audit_logs(actor_id, actor_name, action, entity_type, entity_id, before, after, reason, ip, request_id)
  VALUES (NULLIF(current_setting('app.actor_id', true), '')::uuid,
          NULLIF(current_setting('app.actor_name', true), ''),
          lower(TG_OP), TG_TABLE_NAME, v_id, v_before, v_after,
          NULLIF(current_setting('app.reason', true), ''),
          NULLIF(current_setting('app.ip', true), ''),
          NULLIF(current_setting('app.request_id', true), ''));
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','roles','role_permissions','user_roles','user_permission_overrides','user_scopes','settings',
    'customers','customer_addresses','orders','order_items','order_adjustments','exceptions',
    'suppliers','purchases','purchase_items','warehouses','packages','package_items','shipments','shipment_packages',
    'deliveries','delivery_items','payments','supplier_payments','expenses','expense_categories','settlements','settlement_items',
    'fx_rates','commission_policies','commission_runs','commission_run_employees','financial_closures','task_rules','notification_templates','imports'
  ] LOOP
    EXECUTE format('CREATE TRIGGER trg_audit_%1$s AFTER INSERT OR UPDATE OR DELETE ON %1$s FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'users','customers','customer_addresses','orders','order_items','order_adjustments','exceptions','suppliers','purchases',
    'warehouses','packages','shipments','deliveries','payments','expense_categories','expenses','commission_policies',
    'commission_runs','tasks','notifications'
  ] LOOP
    EXECUTE format('CREATE TRIGGER trg_updated_%1$s BEFORE UPDATE ON %1$s FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t);
  END LOOP;
END $$;

-- ───────────── append-only tables ─────────────
CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% not allowed)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_immutable_audit_logs BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER trg_immutable_tracking_events BEFORE UPDATE OR DELETE ON tracking_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER trg_immutable_inventory_movements BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER trg_immutable_supplier_payment_items BEFORE UPDATE OR DELETE ON supplier_payment_items FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER trg_immutable_delivery_attempts BEFORE UPDATE OR DELETE ON delivery_attempts FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Customer payments: no delete, core columns frozen; only workflow columns may change.
CREATE FUNCTION guard_payments() RETURNS trigger AS $$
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
    RAISE EXCEPTION 'an approved payment cannot be un-approved: record a reversal entry' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_payments BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION guard_payments();

CREATE FUNCTION guard_supplier_payments() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'supplier_payments are append-only: record a reversal entry instead' USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_supplier_payments BEFORE UPDATE OR DELETE ON supplier_payments FOR EACH ROW EXECUTE FUNCTION guard_supplier_payments();

-- Expenses: pending ones are editable; approved ones may only be voided (with reason) — corrections are adjustment rows.
CREATE FUNCTION guard_expenses() RETURNS trigger AS $$
DECLARE v_closed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'expenses cannot be deleted: void or adjust them' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('approved','void') THEN
    IF (NEW.kind, NEW.adjusts_expense_id, NEW.category_id, NEW.owner_type, NEW.owner_order_id, NEW.owner_shipment_id,
        NEW.slice_shipment_id, NEW.amount, NEW.currency, NEW.fx_rate, NEW.usd_amount, NEW.expense_date)
       IS DISTINCT FROM
       (OLD.kind, OLD.adjusts_expense_id, OLD.category_id, OLD.owner_type, OLD.owner_order_id, OLD.owner_shipment_id,
        OLD.slice_shipment_id, OLD.amount, OLD.currency, OLD.fx_rate, OLD.usd_amount, OLD.expense_date) THEN
      RAISE EXCEPTION 'approved expense is immutable: record an adjustment entry' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'void' AND NEW.status <> 'void' THEN
      RAISE EXCEPTION 'a void expense cannot be revived' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.kind <> 'adjustment' AND COALESCE(NEW.owner_shipment_id, NEW.slice_shipment_id) IS NOT NULL THEN
    SELECT financial_status = 'closed' INTO v_closed FROM shipments WHERE id = COALESCE(NEW.owner_shipment_id, NEW.slice_shipment_id);
    IF v_closed AND (TG_OP = 'INSERT' OR OLD.status = NEW.status AND OLD.status = 'pending' OR NEW.status <> 'void') THEN
      RAISE EXCEPTION 'shipment is financially closed: reopen it or record an adjustment entry' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_expenses BEFORE INSERT OR UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION guard_expenses();

-- Settlement items are immutable; voiding happens on the settlement header.
CREATE FUNCTION guard_settlements() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settlements cannot be deleted: void them' USING ERRCODE = '42501'; END IF;
  IF OLD.status = 'void' THEN RAISE EXCEPTION 'a void settlement is final' USING ERRCODE = '42501'; END IF;
  IF (NEW.ref, NEW.courier_id, NEW.settled_at) IS DISTINCT FROM (OLD.ref, OLD.courier_id, OLD.settled_at) THEN
    RAISE EXCEPTION 'settlement core fields are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_settlements BEFORE UPDATE OR DELETE ON settlements FOR EACH ROW EXECUTE FUNCTION guard_settlements();
CREATE FUNCTION guard_settlement_items() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'settlement items are append-only' USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_settlement_items BEFORE UPDATE OR DELETE ON settlement_items FOR EACH ROW EXECUTE FUNCTION guard_settlement_items();

-- Approved / paid commission runs are frozen
CREATE FUNCTION guard_commission_lines() RETURNS trigger AS $$
DECLARE v_status text; v_run uuid;
BEGIN
  v_run := CASE WHEN TG_OP = 'DELETE' THEN OLD.run_id ELSE NEW.run_id END;
  SELECT status INTO v_status FROM commission_runs WHERE id = v_run;
  IF v_status IN ('approved','paid') THEN
    RAISE EXCEPTION 'commission run is % and frozen', v_status USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_commission_lines BEFORE INSERT OR UPDATE OR DELETE ON commission_lines FOR EACH ROW EXECUTE FUNCTION guard_commission_lines();

-- Closed shipments: package membership and shipment definition are locked.
CREATE FUNCTION guard_closed_shipment_packages() RETURNS trigger AS $$
DECLARE v_closed boolean; v_ship uuid;
BEGIN
  v_ship := CASE WHEN TG_OP = 'DELETE' THEN OLD.shipment_id ELSE NEW.shipment_id END;
  SELECT financial_status = 'closed' INTO v_closed FROM shipments WHERE id = v_ship;
  IF v_closed THEN
    RAISE EXCEPTION 'shipment is financially closed: reopen it first' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_closed_shipment_packages BEFORE INSERT OR UPDATE OR DELETE ON shipment_packages FOR EACH ROW EXECUTE FUNCTION guard_closed_shipment_packages();

CREATE FUNCTION guard_closed_shipment() RETURNS trigger AS $$
BEGIN
  IF OLD.financial_status = 'closed' AND NEW.financial_status = 'closed' THEN
    IF (NEW.cost_method, NEW.revenue_leg, NEW.status, NEW.origin_country, NEW.destination_country)
       IS DISTINCT FROM (OLD.cost_method, OLD.revenue_leg, OLD.status, OLD.origin_country, OLD.destination_country) THEN
      RAISE EXCEPTION 'shipment is financially closed: reopen it first' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_closed_shipment BEFORE UPDATE ON shipments FOR EACH ROW EXECUTE FUNCTION guard_closed_shipment();

-- ───────────── allocation limits (race-safe: lock the order item row first) ─────────────
CREATE FUNCTION guard_purchase_item_alloc() RETURNS trigger AS $$
DECLARE v_active int; v_sum int;
BEGIN
  IF NEW.cancelled THEN RETURN NEW; END IF;
  SELECT qty - qty_cancelled INTO v_active FROM order_items WHERE id = NEW.order_item_id FOR UPDATE;
  SELECT COALESCE(SUM(qty), 0) INTO v_sum FROM purchase_items
   WHERE order_item_id = NEW.order_item_id AND NOT cancelled AND (TG_OP = 'INSERT' OR id <> NEW.id);
  IF v_sum + NEW.qty > v_active THEN
    RAISE EXCEPTION 'purchased quantity (%) exceeds the active order quantity (%)', v_sum + NEW.qty, v_active USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_purchase_item_alloc BEFORE INSERT OR UPDATE ON purchase_items FOR EACH ROW EXECUTE FUNCTION guard_purchase_item_alloc();

CREATE FUNCTION guard_package_item_alloc() RETURNS trigger AS $$
DECLARE v_active int; v_sum int;
BEGIN
  SELECT qty - qty_cancelled INTO v_active FROM order_items WHERE id = NEW.order_item_id FOR UPDATE;
  SELECT COALESCE(SUM(qty - qty_lost), 0) INTO v_sum FROM package_items
   WHERE order_item_id = NEW.order_item_id AND (TG_OP = 'INSERT' OR id <> NEW.id);
  IF v_sum + (NEW.qty - NEW.qty_lost) > v_active THEN
    RAISE EXCEPTION 'packaged quantity (%) exceeds the active order quantity (%)', v_sum + (NEW.qty - NEW.qty_lost), v_active USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_package_item_alloc BEFORE INSERT OR UPDATE ON package_items FOR EACH ROW EXECUTE FUNCTION guard_package_item_alloc();
