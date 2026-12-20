-- Cash handed from one box to another (e.g. between two couriers in Damascus): two linked movements, out of one box and into the other.
ALTER TABLE cash_movements DROP CONSTRAINT cash_movements_kind_check;
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_kind_check
  CHECK (kind IN ('opening','owner_draw','capital_transfer','owner_deposit','count_difference','transfer_out','transfer_in'));
ALTER TABLE cash_movements DROP CONSTRAINT chk_cash_movement_direction;
ALTER TABLE cash_movements ADD CONSTRAINT chk_cash_movement_direction CHECK (
     (kind IN ('opening','owner_deposit','transfer_in') AND direction = 1)
  OR (kind IN ('owner_draw','capital_transfer','transfer_out') AND direction = -1)
  OR kind = 'count_difference');
ALTER TABLE cash_movements
  ADD COLUMN transfer_id uuid,
  ADD COLUMN counterpart_box_id uuid REFERENCES cash_boxes(id),
  ADD CONSTRAINT chk_cash_movement_transfer CHECK ((kind IN ('transfer_out','transfer_in')) = (transfer_id IS NOT NULL AND counterpart_box_id IS NOT NULL));
CREATE INDEX idx_cash_movements_transfer ON cash_movements(transfer_id) WHERE transfer_id IS NOT NULL;
