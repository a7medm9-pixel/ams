-- 0009: receive order items, then pack them into shipping cartons.
--  The warehouse opens every supplier parcel (Amazon, Noon, AliExpress…), records WHICH order lines and how many units arrived
--  (item_receipts = "received, not packed yet"), and later packs units of several orders together into one carton for shipping.
--  A carton is an ordinary `packages` row (packed_from_stock = true) so shipments, labels, deliveries and finance are unchanged.
CREATE TABLE item_receipts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_item_id         uuid NOT NULL REFERENCES order_items(id),
  warehouse_id          uuid NOT NULL REFERENCES warehouses(id),
  qty                   int NOT NULL CHECK (qty > 0),
  qty_packed            int NOT NULL DEFAULT 0 CHECK (qty_packed >= 0),
  qty_voided            int NOT NULL DEFAULT 0 CHECK (qty_voided >= 0),   -- entered by mistake (returned to "awaiting receipt")
  supplier_tracking_ref text,
  is_damaged            boolean NOT NULL DEFAULT false,
  damage_notes          text,
  notes                 text,
  received_at           timestamptz NOT NULL DEFAULT now(),
  received_by           uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_receipt_qty CHECK (qty_packed + qty_voided <= qty)
);
CREATE INDEX ix_item_receipts_item ON item_receipts (order_item_id);
CREATE INDEX ix_item_receipts_open ON item_receipts (warehouse_id) WHERE qty_packed + qty_voided < qty;

-- exactly which received units went into which carton, so a carton can be unpacked back into stock precisely
CREATE TABLE receipt_packings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id  uuid NOT NULL REFERENCES item_receipts(id),
  package_id  uuid NOT NULL REFERENCES packages(id),
  qty         int NOT NULL CHECK (qty > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (receipt_id, package_id)
);
CREATE INDEX ix_receipt_packings_package ON receipt_packings (package_id);

ALTER TABLE packages ADD COLUMN packed_from_stock boolean NOT NULL DEFAULT false;

CREATE TRIGGER trg_audit_item_receipts AFTER INSERT OR UPDATE OR DELETE ON item_receipts FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_audit_receipt_packings AFTER INSERT OR UPDATE OR DELETE ON receipt_packings FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_updated_item_receipts BEFORE UPDATE ON item_receipts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A cancelled package (wrong entry, or a carton that was unpacked) no longer holds its units: they must not count against the order line.
CREATE OR REPLACE FUNCTION guard_package_item_alloc() RETURNS trigger AS $$
DECLARE v_active int; v_sum int;
BEGIN
  SELECT qty - qty_cancelled INTO v_active FROM order_items WHERE id = NEW.order_item_id FOR UPDATE;
  SELECT COALESCE(SUM(pi.qty - pi.qty_lost), 0) INTO v_sum FROM package_items pi JOIN packages p ON p.id = pi.package_id
   WHERE pi.order_item_id = NEW.order_item_id AND p.status <> 'cancelled' AND (TG_OP = 'INSERT' OR pi.id <> NEW.id);
  IF v_sum + (NEW.qty - NEW.qty_lost) > v_active THEN
    RAISE EXCEPTION 'packaged quantity (%) exceeds the active order quantity (%)', v_sum + (NEW.qty - NEW.qty_lost), v_active USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
