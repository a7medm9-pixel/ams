-- 0010: cash boxes (e.g. the Damascus box held by the courier who delivers and collects).
--  A box's balance is computed, never stored: customer cash paid into it (incl. the holder's delivery collections), minus expenses
--  paid from it, plus/minus its own movements (opening balance, owner withdrawals, hand-overs to the owner for purchasing,
--  owner deposits, counting differences). Owner withdrawals and hand-overs are NOT expenses: they never touch profit.
--  A daily closing records the counted cash per currency against the expected balance and freezes everything dated before it.
CREATE TABLE cash_boxes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  holder_id   uuid REFERENCES users(id),
  is_active   boolean NOT NULL DEFAULT true,
  notes       text,
  opened_at   timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- one active box per holder: the courier's collections go to "his" box without asking
CREATE UNIQUE INDEX ux_cash_boxes_holder ON cash_boxes (holder_id) WHERE is_active AND holder_id IS NOT NULL;

ALTER TABLE payments ADD COLUMN cash_box_id uuid REFERENCES cash_boxes(id);
ALTER TABLE expenses ADD COLUMN cash_box_id uuid REFERENCES cash_boxes(id);
CREATE INDEX ix_payments_cash_box ON payments (cash_box_id) WHERE cash_box_id IS NOT NULL;
CREATE INDEX ix_expenses_cash_box ON expenses (cash_box_id) WHERE cash_box_id IS NOT NULL;

CREATE TABLE cash_closings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref         text NOT NULL UNIQUE,
  box_id      uuid NOT NULL REFERENCES cash_boxes(id),
  closed_at   timestamptz NOT NULL DEFAULT now(),
  lines       jsonb NOT NULL,           -- [{currency, expected, counted, difference}]
  note        text,
  settlement_id uuid REFERENCES settlements(id),   -- the holder's delivery collections confirmed by this count
  closed_by   uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_cash_closings_box ON cash_closings (box_id, closed_at DESC);

CREATE TABLE cash_movements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  box_id      uuid NOT NULL REFERENCES cash_boxes(id),
  kind        text NOT NULL CHECK (kind IN ('opening','owner_draw','capital_transfer','owner_deposit','count_difference')),
  direction   smallint NOT NULL CHECK (direction IN (1,-1)),
  amount      numeric(18,4) NOT NULL CHECK (amount > 0),
  currency    currency_code NOT NULL,
  fx_rate     numeric(20,8) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  usd_amount  numeric(18,4) NOT NULL CHECK (usd_amount >= 0),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  recipient   text,
  note        text,
  closing_id  uuid REFERENCES cash_closings(id),
  status      text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','void')),
  void_reason text,
  voided_by   uuid REFERENCES users(id),
  voided_at   timestamptz,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_cash_movement_direction CHECK (
       (kind IN ('opening','owner_deposit') AND direction = 1)
    OR (kind IN ('owner_draw','capital_transfer') AND direction = -1)
    OR kind = 'count_difference')
);
CREATE INDEX ix_cash_movements_box ON cash_movements (box_id, occurred_at);

-- money rows are append-only: only the void flag of a movement may change
CREATE FUNCTION guard_cash_movements() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cash movements cannot be deleted: void them' USING ERRCODE = '42501';
  END IF;
  IF (NEW.box_id, NEW.kind, NEW.direction, NEW.amount, NEW.currency, NEW.fx_rate, NEW.usd_amount, NEW.occurred_at, NEW.closing_id, NEW.created_by)
     IS DISTINCT FROM (OLD.box_id, OLD.kind, OLD.direction, OLD.amount, OLD.currency, OLD.fx_rate, OLD.usd_amount, OLD.occurred_at, OLD.closing_id, OLD.created_by) THEN
    RAISE EXCEPTION 'cash movement core fields are immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'void' AND NEW.status <> 'void' THEN
    RAISE EXCEPTION 'a void cash movement cannot be restored' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_cash_movements BEFORE UPDATE OR DELETE ON cash_movements FOR EACH ROW EXECUTE FUNCTION guard_cash_movements();

CREATE FUNCTION guard_cash_closings() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'cash closings are permanent' USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_guard_cash_closings BEFORE UPDATE OR DELETE ON cash_closings FOR EACH ROW EXECUTE FUNCTION guard_cash_closings();

CREATE TRIGGER trg_audit_cash_boxes AFTER INSERT OR UPDATE OR DELETE ON cash_boxes FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_audit_cash_movements AFTER INSERT OR UPDATE OR DELETE ON cash_movements FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_audit_cash_closings AFTER INSERT OR UPDATE OR DELETE ON cash_closings FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER trg_updated_cash_boxes BEFORE UPDATE ON cash_boxes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- permissions (labels are refreshed by seed-base); existing roles get them so upgrades behave like fresh installs
INSERT INTO permissions(key, module, label_ar, sensitive) VALUES
  ('cashbox.use', 'المالية', 'صندوقه: مصاريف من الصندوق، تسليم مبالغ، تسكير يومي', false),
  ('cashbox.manage', 'المالية', 'إدارة الصناديق وتسكيرها والسحوبات الشخصية', true)
ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permissions(role_id, permission_key)
  SELECT r.id, k FROM roles r CROSS JOIN (VALUES ('cashbox.use')) v(k) WHERE r.key = 'delivery'
  UNION ALL
  SELECT r.id, k FROM roles r CROSS JOIN (VALUES ('cashbox.manage')) v(k) WHERE r.key IN ('accountant','admin')
ON CONFLICT DO NOTHING;
