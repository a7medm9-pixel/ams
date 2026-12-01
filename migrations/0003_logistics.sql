-- 0003: suppliers, purchases, warehouses, packages, shipments, movements, deliveries

CREATE TABLE suppliers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  platform   text NOT NULL DEFAULT 'other' CHECK (platform IN ('amazon','noon','aliexpress','alibaba','other')),
  country    text,
  contact    text,
  website    text,
  notes      text,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE warehouses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL UNIQUE,
  name       text NOT NULL,
  country    text NOT NULL,
  city       text,
  address    text,
  kind       text NOT NULL DEFAULT 'origin' CHECK (kind IN ('origin','transit','destination')),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE purchases (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                      text NOT NULL UNIQUE,
  supplier_id              uuid NOT NULL REFERENCES suppliers(id),
  supplier_order_ref       text,
  invoice_number           text,
  purchase_date            timestamptz NOT NULL DEFAULT now(),
  currency                 currency_code NOT NULL,
  fx_rate                  numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),   -- currency units per 1 USD, locked at purchase time
  status                   text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered','shipped','partially_received','received','cancelled')),
  expected_arrival_at      timestamptz,
  supplier_tracking_ref    text,
  destination_warehouse_id uuid REFERENCES warehouses(id),
  notes                    text,
  version                  int NOT NULL DEFAULT 1,
  created_by               uuid REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_purchases_supplier ON purchases (supplier_id);
CREATE INDEX ix_purchases_status ON purchases (status);

CREATE TABLE purchase_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id   uuid NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  qty           int NOT NULL CHECK (qty > 0),
  unit_cost     numeric(18,4) NOT NULL CHECK (unit_cost >= 0),   -- purchase currency
  qty_received  int NOT NULL DEFAULT 0 CHECK (qty_received >= 0 AND qty_received <= qty),
  cancelled     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (purchase_id, order_item_id)
);
CREATE INDEX ix_purchase_items_item ON purchase_items (order_item_id);

CREATE TABLE packages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                 text NOT NULL UNIQUE,
  status               text NOT NULL DEFAULT 'origin_received' CHECK (status IN (
                         'origin_received','preparing','international_transit','customs','destination_received',
                         'ready_for_delivery','out_for_delivery','delivered','returned','lost','cancelled')),
  shipping_method      text NOT NULL DEFAULT 'fast' CHECK (shipping_method IN ('fast','slow')),
  origin_country       text,
  destination_country  text NOT NULL DEFAULT 'SY',
  warehouse_id         uuid REFERENCES warehouses(id),     -- current warehouse (NULL while in transit)
  holder_id            uuid REFERENCES users(id),          -- current holder
  purchase_id          uuid REFERENCES purchases(id),
  supplier_tracking_ref text,
  weight_kg            numeric(10,3) CHECK (weight_kg IS NULL OR weight_kg >= 0),
  length_cm            numeric(10,2) CHECK (length_cm IS NULL OR length_cm >= 0),
  width_cm             numeric(10,2) CHECK (width_cm IS NULL OR width_cm >= 0),
  height_cm            numeric(10,2) CHECK (height_cm IS NULL OR height_cm >= 0),
  volumetric_kg        numeric(10,3),
  cbm                  numeric(10,4),
  photo_attachment_id  uuid REFERENCES attachments(id),
  notes                text,
  damage_notes         text,
  is_damaged           boolean NOT NULL DEFAULT false,
  needs_matching       boolean NOT NULL DEFAULT false,
  received_at          timestamptz,
  received_by          uuid REFERENCES users(id),
  label_printed_at     timestamptz,
  version              int NOT NULL DEFAULT 1,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_packages_status ON packages (status);
CREATE INDEX ix_packages_warehouse ON packages (warehouse_id);
CREATE INDEX ix_packages_tracking ON packages (supplier_tracking_ref);

CREATE TABLE package_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id    uuid NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  qty           int NOT NULL CHECK (qty > 0),
  qty_delivered int NOT NULL DEFAULT 0 CHECK (qty_delivered >= 0),
  qty_returned  int NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  qty_lost      int NOT NULL DEFAULT 0 CHECK (qty_lost >= 0),      -- confirmed lost/short (cancelled from the sale)
  qty_missing   int NOT NULL DEFAULT 0 CHECK (qty_missing >= 0),   -- reported short at receipt, unresolved
  qty_damaged   int NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (package_id, order_item_id),
  CONSTRAINT chk_package_item_qty CHECK (qty_delivered + qty_returned + qty_lost <= qty)
);
CREATE INDEX ix_package_items_item ON package_items (order_item_id);

CREATE TABLE shipments (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                      text NOT NULL UNIQUE,
  origin_country           text NOT NULL,
  destination_country      text NOT NULL DEFAULT 'SY',
  shipping_method          text NOT NULL CHECK (shipping_method IN ('fast','slow')),
  carrier                  text,
  origin_warehouse_id      uuid REFERENCES warehouses(id),
  destination_warehouse_id uuid REFERENCES warehouses(id),
  status                   text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','departed','arrived','received','cancelled')),
  cost_method              text NOT NULL DEFAULT 'grouped' CHECK (cost_method IN ('grouped','individual','mixed')),
  financial_status         text NOT NULL DEFAULT 'open' CHECK (financial_status IN ('open','pending_settlement','closed')),
  revenue_leg              boolean NOT NULL DEFAULT true,
  requires_customs         boolean NOT NULL DEFAULT false,
  customs_status           text NOT NULL DEFAULT 'not_required' CHECK (customs_status IN ('not_required','pending','cleared')),
  departed_at              timestamptz,
  eta_expected             timestamptz,
  arrived_at               timestamptz,
  received_at              timestamptz,
  weight_actual_kg         numeric(12,3),
  weight_volumetric_kg     numeric(12,3),
  cbm                      numeric(12,4),
  notes                    text,
  closed_at                timestamptz,
  closed_by                uuid REFERENCES users(id),
  version                  int NOT NULL DEFAULT 1,
  created_by               uuid REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_shipments_status ON shipments (status);
CREATE INDEX ix_shipments_created ON shipments (created_at DESC);

CREATE TABLE shipment_packages (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id    uuid NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  package_id     uuid NOT NULL REFERENCES packages(id),
  active         boolean NOT NULL DEFAULT true,
  receipt_status text NOT NULL DEFAULT 'pending' CHECK (receipt_status IN ('pending','received','partial','missing')),
  receipt_note   text,
  added_at       timestamptz NOT NULL DEFAULT now(),
  added_by       uuid REFERENCES users(id),
  ended_at       timestamptz,
  end_reason     text CHECK (end_reason IS NULL OR end_reason IN ('removed','received','missing','cancelled')),
  UNIQUE (shipment_id, package_id)
);
-- A package can belong to only ONE active shipment at a time (multi-leg transport is sequential).
CREATE UNIQUE INDEX ux_shipment_package_active ON shipment_packages (package_id) WHERE active;
CREATE INDEX ix_shipment_packages_shipment ON shipment_packages (shipment_id);

CREATE TABLE inventory_movements (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  package_id        uuid NOT NULL REFERENCES packages(id),
  movement_type     text NOT NULL CHECK (movement_type IN ('receive','transfer','dispatch','arrive','handover','deliver','return','adjust')),
  from_warehouse_id uuid REFERENCES warehouses(id),
  to_warehouse_id   uuid REFERENCES warehouses(id),
  shipment_id       uuid REFERENCES shipments(id),
  from_status       text,
  to_status         text,
  holder_id         uuid REFERENCES users(id),
  occurred_at       timestamptz NOT NULL DEFAULT now(),
  actor_id          uuid REFERENCES users(id),
  note              text,
  dedupe_key        text UNIQUE
);
CREATE INDEX ix_inventory_movements_package ON inventory_movements (package_id, occurred_at);

CREATE TABLE financial_closures (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES shipments(id),
  version_no  int NOT NULL,
  closed_at   timestamptz NOT NULL DEFAULT now(),
  closed_by   uuid REFERENCES users(id),
  snapshot    jsonb NOT NULL,
  checklist   jsonb,
  note        text,
  reopened_at timestamptz,
  reopened_by uuid REFERENCES users(id),
  reopen_reason text,
  UNIQUE (shipment_id, version_no)
);

CREATE TABLE deliveries (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                text NOT NULL UNIQUE,
  courier_id         uuid NOT NULL REFERENCES users(id),
  customer_id        uuid NOT NULL REFERENCES customers(id),
  kind               text NOT NULL DEFAULT 'individual' CHECK (kind IN ('individual','wholesale')),
  status             text NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','out','delivered','partial','failed','returned','cancelled')),
  delivery_governorate text,
  delivery_address   text,
  contact_phone      text,
  amount_due         numeric(18,4) NOT NULL DEFAULT 0 CHECK (amount_due >= 0),
  amount_currency    currency_code NOT NULL DEFAULT 'USD',
  scheduled_for      timestamptz,
  assigned_at        timestamptz NOT NULL DEFAULT now(),
  assigned_by        uuid REFERENCES users(id),
  out_at             timestamptz,
  completed_at       timestamptz,
  commission_usd     numeric(18,4) CHECK (commission_usd IS NULL OR commission_usd >= 0),
  commission_set_by  uuid REFERENCES users(id),
  notes              text,
  version            int NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_deliveries_courier ON deliveries (courier_id, status);
CREATE INDEX ix_deliveries_customer ON deliveries (customer_id);

CREATE TABLE delivery_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id   uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  package_id    uuid NOT NULL REFERENCES packages(id),
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  qty           int NOT NULL CHECK (qty > 0),
  qty_delivered int NOT NULL DEFAULT 0 CHECK (qty_delivered >= 0),
  qty_returned  int NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  outcome       text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','delivered','failed','returned')),
  reason        text,
  outcome_at    timestamptz,
  UNIQUE (delivery_id, package_id, order_item_id),
  CONSTRAINT chk_delivery_item_qty CHECK (qty_delivered + qty_returned <= qty)
);
CREATE INDEX ix_delivery_items_item ON delivery_items (order_item_id);

CREATE TABLE delivery_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id     uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_no      int NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('failed','partial','delivered','returned')),
  reason          text,
  next_attempt_at timestamptz,
  at              timestamptz NOT NULL DEFAULT now(),
  actor_id        uuid REFERENCES users(id)
);

-- late-bound FKs from earlier tables
ALTER TABLE tracking_events ADD CONSTRAINT fk_tracking_package FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL;
ALTER TABLE tracking_events ADD CONSTRAINT fk_tracking_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id) ON DELETE SET NULL;
ALTER TABLE exceptions ADD CONSTRAINT fk_exceptions_package FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL;
ALTER TABLE exceptions ADD CONSTRAINT fk_exceptions_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id) ON DELETE SET NULL;
