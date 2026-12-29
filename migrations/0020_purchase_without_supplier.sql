-- 0020: goods are often bought from a website or a shop that is not a supplier we keep an account with, so a purchase may have no supplier.
--  Such a purchase is money already paid: nothing is owed to anyone for it, so it is in no supplier's balance, and the cash-flow report counts it
--  on the purchase date. A supplier may still be set later; from then on it is an ordinary purchase that waits for its supplier payments.
ALTER TABLE purchases ALTER COLUMN supplier_id DROP NOT NULL;
