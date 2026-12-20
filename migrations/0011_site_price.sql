-- The purchase price the sales employee sees on the supplier's website. It is HIS figure: it only sets the gross profit his
-- commission is calculated on. The company's profit keeps using the actual purchase cost recorded on the purchase.
ALTER TABLE order_items
  ADD COLUMN site_unit_price numeric(18,4) CHECK (site_unit_price IS NULL OR site_unit_price >= 0),
  ADD COLUMN site_currency   currency_code,
  ADD COLUMN site_fx_rate    numeric(20,8) CHECK (site_fx_rate IS NULL OR site_fx_rate > 0),
  ADD CONSTRAINT chk_item_site CHECK ((site_unit_price IS NULL) OR (site_currency IS NOT NULL AND site_fx_rate IS NOT NULL));
