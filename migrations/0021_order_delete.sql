-- 0021: an order can be deleted for good, with everything that exists only because of it (a trial order, an order entered by mistake).
--
-- The ledgers stay append-only: nothing below can be deleted by any ordinary operation. The only exception is a transaction that explicitly
-- opted in (the app sets `ams.order_delete` locally, only inside the management's "delete order" operation, src/server/orders/remove.ts).
-- Changing a recorded row stays impossible even there, and the audit log keeps its own guard: every deleted row is still written to it.
CREATE FUNCTION order_delete_on() RETURNS boolean AS $$
  SELECT COALESCE(current_setting('ams.order_delete', true), '') = 'on'
$$ LANGUAGE sql STABLE;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('payments',               'trg_guard_payments',                   'UPDATE',           'guard_payments'),
      ('supplier_payments',      'trg_guard_supplier_payments',          'UPDATE',           'guard_supplier_payments'),
      ('supplier_payment_items', 'trg_immutable_supplier_payment_items', 'UPDATE',           'forbid_change'),
      ('expenses',               'trg_guard_expenses',                   'INSERT OR UPDATE', 'guard_expenses'),
      ('settlements',            'trg_guard_settlements',                'UPDATE',           'guard_settlements'),
      ('settlement_items',       'trg_guard_settlement_items',           'UPDATE',           'guard_settlement_items'),
      ('tracking_events',        'trg_immutable_tracking_events',        'UPDATE',           'forbid_change'),
      ('inventory_movements',    'trg_immutable_inventory_movements',    'UPDATE',           'forbid_change'),
      ('delivery_attempts',      'trg_immutable_delivery_attempts',      'UPDATE',           'forbid_change'),
      ('order_consents',         'trg_immutable_order_consents',         'UPDATE',           'forbid_change'),
      ('shipment_packages',      'trg_guard_closed_shipment_packages',   'INSERT OR UPDATE', 'guard_closed_shipment_packages')
    ) AS t(tbl, trg, ops, fn)
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %I', r.trg, r.tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE %s ON %I FOR EACH ROW EXECUTE FUNCTION %I()', r.trg, r.ops, r.tbl, r.fn);
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW WHEN (NOT order_delete_on()) EXECUTE FUNCTION %I()', r.trg || '_del', r.tbl, r.fn);
  END LOOP;
END $$;
