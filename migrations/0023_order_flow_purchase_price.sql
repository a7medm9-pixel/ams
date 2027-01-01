-- The customer's approval on the link sends the order to purchasing at once: it no longer waits for the cash box holder to confirm the deposit
-- (that confirmation stays, and the money still counts only after it). The setting remains for whoever wants the old rule back.
UPDATE settings SET value = 'false'::jsonb, updated_at = now() WHERE key = 'orders.require_deposit_to_confirm' AND value <> 'false'::jsonb;

-- A purchase may now be recorded as one total for several items: the price of a unit then needs more digits than 4, or the total would not add up.
ALTER TABLE purchase_items ALTER COLUMN unit_cost TYPE numeric(20,8);
