-- 0013: photos of the received items, taken at the origin warehouse (UAE / China) and shown to the customer on the tracking page.
--  A photo always belongs to ONE order line (never to a parcel or carton that may hold other customers' goods), so a customer can
--  only ever see photos of their own order. The file itself is an ordinary private attachment (served by short-lived signed links).
CREATE TABLE item_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_item_id     uuid NOT NULL REFERENCES order_items(id),
  attachment_id     uuid NOT NULL UNIQUE REFERENCES attachments(id),
  receipt_id        uuid REFERENCES item_receipts(id),
  warehouse_id      uuid REFERENCES warehouses(id),
  customer_visible  boolean NOT NULL DEFAULT true,
  added_by          uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  removed_at        timestamptz,
  removed_by        uuid REFERENCES users(id),
  CONSTRAINT chk_item_photo_removed CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE INDEX ix_item_photos_item ON item_photos (order_item_id) WHERE removed_at IS NULL;
CREATE TRIGGER trg_audit_item_photos AFTER INSERT OR UPDATE OR DELETE ON item_photos FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_updated_item_photos BEFORE UPDATE ON item_photos FOR EACH ROW EXECUTE FUNCTION set_updated_at();
