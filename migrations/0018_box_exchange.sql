-- Currency exchange inside one box («صرّف سوري لدولار»): what left the box in one currency and what came back in another, as two linked
-- movements with the real amounts. It is neither an expense nor income.
ALTER TABLE cash_movements DROP CONSTRAINT cash_movements_kind_check;
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_kind_check
  CHECK (kind IN ('opening','owner_draw','capital_transfer','owner_deposit','count_difference','transfer_out','transfer_in','exchange_out','exchange_in'));
ALTER TABLE cash_movements DROP CONSTRAINT chk_cash_movement_direction;
ALTER TABLE cash_movements ADD CONSTRAINT chk_cash_movement_direction CHECK (
     (kind IN ('opening','owner_deposit','transfer_in','exchange_in') AND direction = 1)
  OR (kind IN ('owner_draw','capital_transfer','transfer_out','exchange_out') AND direction = -1)
  OR kind = 'count_difference');
ALTER TABLE cash_movements DROP CONSTRAINT chk_cash_movement_transfer;
ALTER TABLE cash_movements ADD CONSTRAINT chk_cash_movement_transfer CHECK (
  CASE WHEN kind IN ('transfer_out','transfer_in') THEN transfer_id IS NOT NULL AND counterpart_box_id IS NOT NULL
       WHEN kind IN ('exchange_out','exchange_in') THEN transfer_id IS NOT NULL AND counterpart_box_id IS NULL
       ELSE transfer_id IS NULL AND counterpart_box_id IS NULL END);
