-- 0002: customers, orders, items, adjustments, tracking, exceptions, feedback

CREATE TABLE customers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone             text NOT NULL,                       -- unified E.164
  full_name         text NOT NULL,
  whatsapp_phone    text,
  classification    text NOT NULL DEFAULT 'individual' CHECK (classification IN ('individual','wholesale','vip')),
  marketing_consent boolean NOT NULL DEFAULT false,
  contact_preference text NOT NULL DEFAULT 'whatsapp' CHECK (contact_preference IN ('whatsapp','call','sms')),
  internal_notes    text,
  assigned_sales_id uuid REFERENCES users(id),
  merged_into_id    uuid REFERENCES customers(id),
  source            text,
  version           int NOT NULL DEFAULT 1,
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_customers_phone ON customers (phone) WHERE merged_into_id IS NULL;
CREATE INDEX ix_customers_name ON customers (lower(full_name));
CREATE INDEX ix_customers_sales ON customers (assigned_sales_id);

CREATE TABLE customer_addresses (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id  uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label        text,
  governorate  text,
  area         text,
  address_line text,
  notes        text,
  is_default   boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_customer_addresses_customer ON customer_addresses (customer_id);

CREATE TABLE orders (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                    text NOT NULL UNIQUE,
  legacy_ref             text UNIQUE,
  tracking_token_hash    text NOT NULL UNIQUE,          -- SHA-256 of the public token (token itself is HMAC-derived, 128-bit)
  tracking_token_version int  NOT NULL DEFAULT 1,
  customer_id            uuid NOT NULL REFERENCES customers(id),
  address_id             uuid REFERENCES customer_addresses(id),
  delivery_governorate   text,
  delivery_address       text,
  sales_id               uuid REFERENCES users(id),
  source                 text NOT NULL DEFAULT 'other',
  service_type           text NOT NULL CHECK (service_type IN ('retail','wholesale','shipping_only')),
  purchase_country       text,
  destination_country    text NOT NULL DEFAULT 'SY',
  shipping_method        text NOT NULL DEFAULT 'fast' CHECK (shipping_method IN ('fast','slow')),
  currency               currency_code NOT NULL DEFAULT 'USD',
  fx_rate                numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),   -- currency units per 1 USD
  is_draft               boolean NOT NULL DEFAULT true,
  confirmed_at           timestamptz,
  confirmed_by           uuid REFERENCES users(id),
  confirm_override_reason text,
  cancelled_at           timestamptz,
  cancel_reason          text,
  deposit_required       numeric(18,4) NOT NULL DEFAULT 0 CHECK (deposit_required >= 0),
  derived_status         text NOT NULL DEFAULT 'draft' CHECK (derived_status IN (
                           'draft','received','awaiting_deposit','confirmed','purchased','supplier_transit',
                           'origin_received','preparing','international_transit','customs','destination_received',
                           'ready_for_delivery','out_for_delivery','delivered','cancelled')),
  status_parts           jsonb NOT NULL DEFAULT '{}'::jsonb,
  status_updated_at      timestamptz NOT NULL DEFAULT now(),
  is_paused              boolean NOT NULL DEFAULT false,
  pause_reason           text,
  payment_status         text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid','overpaid')),
  dispute_status         text NOT NULL DEFAULT 'none' CHECK (dispute_status IN ('none','open','resolved')),
  expected_at            timestamptz,
  eta_from               timestamptz,
  eta_to                 timestamptz,
  internal_notes         text,
  customer_notes         text,
  accounting_approved_at timestamptz,
  accounting_approved_by uuid REFERENCES users(id),
  delivered_at           timestamptz,
  version                int NOT NULL DEFAULT 1,
  created_by             uuid REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_orders_customer ON orders (customer_id);
CREATE INDEX ix_orders_sales ON orders (sales_id);
CREATE INDEX ix_orders_status ON orders (derived_status);
CREATE INDEX ix_orders_created ON orders (created_at DESC);
CREATE INDEX ix_orders_delivered ON orders (delivered_at);
CREATE INDEX ix_orders_expected ON orders (expected_at);

CREATE TABLE order_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  position            int NOT NULL DEFAULT 0,
  name                text NOT NULL,
  url                 text,
  image_attachment_id uuid REFERENCES attachments(id),
  qty                 int NOT NULL CHECK (qty > 0),
  sell_unit_price     numeric(18,4) NOT NULL DEFAULT 0 CHECK (sell_unit_price >= 0),   -- order currency
  buy_unit_price      numeric(18,4) CHECK (buy_unit_price IS NULL OR buy_unit_price >= 0), -- planned; NULL = unknown (never 0)
  buy_currency        currency_code,
  buy_fx_rate         numeric(20,8) CHECK (buy_fx_rate IS NULL OR buy_fx_rate > 0),
  supplier_order_ref  text,
  is_customer_owned   boolean NOT NULL DEFAULT false,
  qty_cancelled       int NOT NULL DEFAULT 0 CHECK (qty_cancelled >= 0),
  qty_returned        int NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_item_qty CHECK (qty_cancelled <= qty AND qty_returned <= qty AND qty_cancelled + qty_returned <= qty),
  CONSTRAINT chk_item_buy CHECK ((buy_unit_price IS NULL) OR (buy_currency IS NOT NULL AND buy_fx_rate IS NOT NULL))
);
CREATE INDEX ix_order_items_order ON order_items (order_id);

-- Order-level price adjustments. Only 'approved' ones count. Discounts reduce, others increase.
CREATE TABLE order_adjustments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('discount','surcharge','shipping_fee','other')),
  amount      numeric(18,4) NOT NULL CHECK (amount > 0),      -- order currency
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_by  uuid REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_order_adjustments_order ON order_adjustments (order_id);

-- Immutable customer-facing + internal history
CREATE TABLE tracking_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_item_id uuid REFERENCES order_items(id) ON DELETE SET NULL,
  package_id    uuid,
  shipment_id   uuid,
  status_key    text NOT NULL,
  qty_reached   int,
  qty_total     int,
  visibility    text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','internal')),
  title         text,
  note          text,
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  source        text NOT NULL DEFAULT 'system' CHECK (source IN ('system','staff','import')),
  actor_id      uuid REFERENCES users(id),
  dedupe_key    text UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_tracking_order ON tracking_events (order_id, occurred_at);

CREATE TABLE exceptions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_item_id uuid REFERENCES order_items(id),
  package_id    uuid,
  shipment_id   uuid,
  type          text NOT NULL CHECK (type IN ('supplier_delay','out_of_stock','shortage','damage','partial_arrival','delivery_failed','return','complaint','other')),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  priority      text NOT NULL DEFAULT 'high' CHECK (priority IN ('low','normal','high','urgent')),
  qty           int,
  description   text,
  resolution    text,
  opened_by     uuid REFERENCES users(id),
  resolved_by   uuid REFERENCES users(id),
  resolved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_exceptions_order ON exceptions (order_id);
CREATE INDEX ix_exceptions_open ON exceptions (status) WHERE status = 'open';

CREATE TABLE feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  rating       smallint CHECK (rating BETWEEN 1 AND 5),
  comment      text,
  submitted_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
