-- The currencies a cash box keeps. Each one has its own balance (it always had); this list says which balances are always shown, even
-- at zero, and which ones the daily count asks for. «صندوق الشام» keeps US dollars and Syrian pounds.
ALTER TABLE cash_boxes
  ADD COLUMN currencies text[] NOT NULL DEFAULT ARRAY['USD','SYP']::text[],
  ADD CONSTRAINT chk_cash_box_currencies CHECK (cardinality(currencies) BETWEEN 1 AND 6);
