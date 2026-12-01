-- 0004: FX, customer payments ledger, supplier payments, expenses, settlements, commissions
-- Convention: fx_rate is "currency units per 1 USD" (AED 3.6725, SYP 13000 ...). usd_amount = round(amount / fx_rate, 2).

CREATE TABLE fx_rates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  currency     currency_code NOT NULL,
  rate         numeric(20,8) NOT NULL CHECK (rate > 0),
  effective_at timestamptz NOT NULL DEFAULT now(),
  source       text,
  note         text,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_fx_rates_lookup ON fx_rates (currency, effective_at DESC);

-- Append-only customer payment ledger. A void is a reversal row, never an edit.
CREATE TABLE payments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              uuid NOT NULL REFERENCES orders(id),
  kind                  text NOT NULL CHECK (kind IN ('deposit','later','delivery_collection','refund')),
  entry_kind            text NOT NULL DEFAULT 'payment' CHECK (entry_kind IN ('payment','reversal')),
  reverses_payment_id   uuid REFERENCES payments(id),
  amount                numeric(18,4) NOT NULL CHECK (amount > 0),
  currency              currency_code NOT NULL,
  fx_rate               numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  usd_amount            numeric(18,4) NOT NULL CHECK (usd_amount >= 0),
  credited_amount       numeric(18,4) NOT NULL CHECK (credited_amount >= 0),   -- in the ORDER currency, applied to the balance
  method                text NOT NULL DEFAULT 'cash',
  reference             text,
  receipt_attachment_id uuid REFERENCES attachments(id),
  received_by           uuid REFERENCES users(id),        -- staff member / courier who physically received it
  delivery_id           uuid REFERENCES deliveries(id),
  paid_at               timestamptz NOT NULL DEFAULT now(),
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  approved_by           uuid REFERENCES users(id),
  approved_at           timestamptz,
  reject_reason         text,
  reversed_at           timestamptz,
  note                  text,
  legacy_ref            text UNIQUE,
  idempotency_key       text UNIQUE,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  effect_sign           smallint GENERATED ALWAYS AS (CASE WHEN (kind = 'refund') <> (entry_kind = 'reversal') THEN -1 ELSE 1 END) STORED,
  CONSTRAINT chk_payment_reversal CHECK ((entry_kind = 'reversal') = (reverses_payment_id IS NOT NULL))
);
CREATE INDEX ix_payments_order ON payments (order_id);
CREATE INDEX ix_payments_status ON payments (status);
CREATE INDEX ix_payments_received_by ON payments (received_by);
CREATE INDEX ix_payments_paid_at ON payments (paid_at);

CREATE TABLE supplier_payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id        uuid NOT NULL REFERENCES suppliers(id),
  purchase_id        uuid REFERENCES purchases(id),
  entry_kind         text NOT NULL DEFAULT 'payment' CHECK (entry_kind IN ('payment','reversal')),
  reverses_id        uuid REFERENCES supplier_payments(id),
  amount             numeric(18,4) NOT NULL CHECK (amount > 0),
  currency           currency_code NOT NULL,
  fx_rate            numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  usd_amount         numeric(18,4) NOT NULL CHECK (usd_amount >= 0),
  method             text NOT NULL DEFAULT 'bank_transfer',
  reference          text,
  paid_at            timestamptz NOT NULL DEFAULT now(),
  note               text,
  idempotency_key    text UNIQUE,
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  effect_sign        smallint GENERATED ALWAYS AS (CASE WHEN entry_kind = 'reversal' THEN -1 ELSE 1 END) STORED,
  CONSTRAINT chk_supplier_payment_reversal CHECK ((entry_kind = 'reversal') = (reverses_id IS NOT NULL))
);
CREATE INDEX ix_supplier_payments_supplier ON supplier_payments (supplier_id);

CREATE TABLE supplier_payment_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_payment_id uuid NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
  purchase_item_id    uuid NOT NULL REFERENCES purchase_items(id),
  amount              numeric(18,4) NOT NULL CHECK (amount > 0),
  UNIQUE (supplier_payment_id, purchase_item_id)
);

CREATE TABLE expense_categories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key             text NOT NULL UNIQUE,
  name_ar         text NOT NULL,
  suggested_owner text NOT NULL DEFAULT 'general' CHECK (suggested_owner IN ('order','shipment','general')),
  is_active       boolean NOT NULL DEFAULT true,
  sort            int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Every expense has exactly ONE financial owner: an order, a shipment, or the company (general).
CREATE TABLE expenses (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind               text NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense','adjustment')),
  adjusts_expense_id uuid REFERENCES expenses(id),
  category_id        uuid NOT NULL REFERENCES expense_categories(id),
  owner_type         text NOT NULL CHECK (owner_type IN ('order','shipment','general')),
  owner_order_id     uuid REFERENCES orders(id),
  owner_shipment_id  uuid REFERENCES shipments(id),
  slice_shipment_id  uuid REFERENCES shipments(id),   -- order-owned expense that belongs to the order's slice in this shipment
  amount             numeric(18,4) NOT NULL,
  currency           currency_code NOT NULL,
  fx_rate            numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  usd_amount         numeric(18,4) NOT NULL,
  expense_date       timestamptz NOT NULL DEFAULT now(),
  paid_to            text,
  method             text,
  description        text,
  receipt_attachment_id uuid REFERENCES attachments(id),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','void')),
  reason             text,
  legacy_ref         text UNIQUE,
  idempotency_key    text UNIQUE,
  created_by         uuid REFERENCES users(id),
  approved_by        uuid REFERENCES users(id),
  approved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_expense_single_owner CHECK (
       (owner_type = 'order'    AND owner_order_id IS NOT NULL AND owner_shipment_id IS NULL)
    OR (owner_type = 'shipment' AND owner_shipment_id IS NOT NULL AND owner_order_id IS NULL AND slice_shipment_id IS NULL)
    OR (owner_type = 'general'  AND owner_order_id IS NULL AND owner_shipment_id IS NULL AND slice_shipment_id IS NULL)),
  CONSTRAINT chk_expense_amount CHECK ((kind = 'expense' AND amount > 0 AND usd_amount >= 0) OR (kind = 'adjustment' AND amount <> 0)),
  CONSTRAINT chk_expense_adjustment CHECK ((kind = 'adjustment') = (adjusts_expense_id IS NOT NULL) AND (kind <> 'adjustment' OR reason IS NOT NULL))
);
CREATE INDEX ix_expenses_order ON expenses (owner_order_id);
CREATE INDEX ix_expenses_shipment ON expenses (owner_shipment_id);
CREATE INDEX ix_expenses_slice ON expenses (slice_shipment_id);
CREATE INDEX ix_expenses_date ON expenses (expense_date);

-- Courier settlement with the accountant (separate from delivery and from collection)
CREATE TABLE settlements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref         text NOT NULL UNIQUE,
  courier_id  uuid NOT NULL REFERENCES users(id),
  settled_at  timestamptz NOT NULL DEFAULT now(),
  note        text,
  status      text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','void')),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  voided_by   uuid REFERENCES users(id),
  voided_at   timestamptz,
  void_reason text,
  idempotency_key text UNIQUE
);
CREATE INDEX ix_settlements_courier ON settlements (courier_id);

CREATE TABLE settlement_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
  payment_id    uuid NOT NULL REFERENCES payments(id),
  amount        numeric(18,4) NOT NULL CHECK (amount > 0),     -- in the payment currency
  currency      currency_code NOT NULL,
  usd_amount    numeric(18,4) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_settlement_items_payment ON settlement_items (payment_id);

CREATE TABLE commission_policies (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                       text NOT NULL,
  version                    int NOT NULL DEFAULT 1,
  effective_from             date NOT NULL,
  effective_to               date,
  calc_method                text NOT NULL DEFAULT 'whole' CHECK (calc_method IN ('whole','marginal')),
  eligibility                text NOT NULL DEFAULT 'delivered' CHECK (eligibility IN ('delivered','collected','accountant_approved')),
  tiers                      jsonb NOT NULL,    -- [{"above":0,"rate":0.15},{"above":500,"rate":0.18},...]  ("above" = strictly greater than)
  delivery_individual_usd    numeric(18,4) NOT NULL DEFAULT 1,
  delivery_wholesale_max_usd numeric(18,4) NOT NULL DEFAULT 6,
  status                     text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  approved_by                uuid REFERENCES users(id),
  approved_at                timestamptz,
  notes                      text,
  created_by                 uuid REFERENCES users(id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commission_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                text NOT NULL UNIQUE,
  period_month       text NOT NULL CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$'),
  policy_id          uuid NOT NULL REFERENCES commission_policies(id),
  policy_was_approved boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'estimate' CHECK (status IN ('estimate','calculated','approved','paid','void')),
  generated_at       timestamptz NOT NULL DEFAULT now(),
  generated_by       uuid REFERENCES users(id),
  approved_by        uuid REFERENCES users(id),
  approved_at        timestamptz,
  paid_at            timestamptz,
  note               text,
  warnings           jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_commission_runs_month ON commission_runs (period_month) WHERE status <> 'void';

CREATE TABLE commission_run_employees (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                   uuid NOT NULL REFERENCES commission_runs(id) ON DELETE CASCADE,
  employee_id              uuid NOT NULL REFERENCES users(id),
  sales_gp_usd             numeric(18,4) NOT NULL DEFAULT 0,
  sales_commission_usd     numeric(18,4) NOT NULL DEFAULT 0,
  effective_rate           numeric(12,8),
  delivery_commission_usd  numeric(18,4) NOT NULL DEFAULT 0,
  adjustments_usd          numeric(18,4) NOT NULL DEFAULT 0,
  total_usd                numeric(18,4) NOT NULL DEFAULT 0,
  status                   text NOT NULL DEFAULT 'estimate' CHECK (status IN ('estimate','calculated','approved','paid')),
  paid_at                  timestamptz,
  paid_by                  uuid REFERENCES users(id),
  UNIQUE (run_id, employee_id)
);

CREATE TABLE commission_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        uuid NOT NULL REFERENCES commission_runs(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES users(id),
  kind          text NOT NULL CHECK (kind IN ('sales','delivery','adjustment')),
  order_id      uuid REFERENCES orders(id),
  order_item_id uuid REFERENCES order_items(id),
  shipment_id   uuid REFERENCES shipments(id),
  delivery_id   uuid REFERENCES deliveries(id),
  base_usd      numeric(18,4) NOT NULL,
  amount_usd    numeric(18,4) NOT NULL,
  note          text,
  event_at      timestamptz
);
CREATE INDEX ix_commission_lines_run ON commission_lines (run_id, employee_id);
CREATE INDEX ix_commission_lines_shipment ON commission_lines (shipment_id);
CREATE INDEX ix_commission_lines_order ON commission_lines (order_id);
