-- Commission rule by shipping warehouse.
--  * UAE warehouse: the cost is per carton, so the commission basis stays sale − website price.
--  * China warehouse: the cost of an order is known, so shipping, customs and delivery are deducted before the commission.
-- The rule belongs to the policy version: statements computed under an older policy keep the basis they were approved with.
ALTER TABLE commission_policies ADD COLUMN deduct_cn_costs boolean NOT NULL DEFAULT false;

-- which expense categories are deducted from the commission basis of China orders (editable in the settings)
ALTER TABLE expense_categories ADD COLUMN deduct_from_commission boolean NOT NULL DEFAULT false;
UPDATE expense_categories SET deduct_from_commission = true WHERE key IN ('intl_shipping', 'domestic_shipping', 'customs', 'local_delivery');
