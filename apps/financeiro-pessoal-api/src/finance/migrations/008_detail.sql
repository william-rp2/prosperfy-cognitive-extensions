-- Card metadata, classification, documents and future commitments.
-- Raw Pluggy rows stay untouched. These columns are a projection of raw_data.

ALTER TABLE financial_transactions ADD COLUMN installment_number INTEGER;
ALTER TABLE financial_transactions ADD COLUMN total_installments INTEGER;
ALTER TABLE financial_transactions ADD COLUMN remaining_installments INTEGER;
ALTER TABLE financial_transactions ADD COLUMN purchase_date TEXT;
ALTER TABLE financial_transactions ADD COLUMN purchase_amount_cents INTEGER;
ALTER TABLE financial_transactions ADD COLUMN pluggy_bill_id TEXT;
ALTER TABLE financial_transactions ADD COLUMN foreign_currency TEXT;
ALTER TABLE financial_transactions ADD COLUMN foreign_amount_cents INTEGER;
ALTER TABLE financial_transactions ADD COLUMN brl_amount_cents INTEGER;
ALTER TABLE financial_transactions ADD COLUMN is_iof INTEGER NOT NULL DEFAULT 0;

ALTER TABLE financial_categories ADD COLUMN parent_id TEXT REFERENCES financial_categories(id);
ALTER TABLE financial_categories ADD COLUMN scope TEXT NOT NULL DEFAULT 'personal';

INSERT OR IGNORE INTO financial_categories (id, name, kind, created_at) VALUES
  ('cat_prosperscreen', 'ProsperScreen', 'expense', '2026-01-01T00:00:00.000Z'),
  ('cat_prosperscreen_equip', 'Equipamentos ProsperScreen', 'expense', '2026-01-01T00:00:00.000Z');

UPDATE financial_categories
   SET scope = 'business'
 WHERE id IN ('cat_prosperscreen', 'cat_prosperscreen_equip');

UPDATE financial_categories
   SET parent_id = 'cat_prosperscreen'
 WHERE id = 'cat_prosperscreen_equip';

CREATE TABLE IF NOT EXISTS financial_transaction_scope (
  pluggy_transaction_id TEXT PRIMARY KEY REFERENCES financial_transactions(pluggy_transaction_id),
  scope                 TEXT NOT NULL CHECK (scope IN ('personal', 'business')),
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS financial_category_suggestions (
  id                    TEXT PRIMARY KEY,
  pluggy_transaction_id TEXT NOT NULL REFERENCES financial_transactions(pluggy_transaction_id),
  category_id           TEXT NOT NULL REFERENCES financial_categories(id),
  scope                 TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'business')),
  source                TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending',
  created_at            TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_category_suggestion_pending
  ON financial_category_suggestions(pluggy_transaction_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS financial_merchant_rules (
  id          TEXT PRIMARY KEY,
  pattern     TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES financial_categories(id),
  scope       TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'business')),
  created_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_merchant_pattern ON financial_merchant_rules(pattern);

CREATE TABLE IF NOT EXISTS financial_transaction_splits (
  id                    TEXT PRIMARY KEY,
  pluggy_transaction_id TEXT NOT NULL REFERENCES financial_transactions(pluggy_transaction_id),
  category_id           TEXT NOT NULL REFERENCES financial_categories(id),
  percent               INTEGER NOT NULL CHECK (percent > 0 AND percent <= 100),
  amount_cents          INTEGER NOT NULL,
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS financial_tx_links (
  id                    TEXT PRIMARY KEY,
  link_type             TEXT NOT NULL CHECK (link_type IN ('iof', 'own_transfer', 'bill_payment', 'refund')),
  source_transaction_id TEXT NOT NULL REFERENCES financial_transactions(pluggy_transaction_id),
  target_transaction_id TEXT REFERENCES financial_transactions(pluggy_transaction_id),
  target_bill_id        TEXT,
  status                TEXT NOT NULL CHECK (status IN ('suggested', 'confirmed', 'rejected')),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_tx_link_source_type
  ON financial_tx_links(source_transaction_id, link_type);

CREATE TABLE IF NOT EXISTS financial_documents (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  store              TEXT,
  purchased_at       TEXT,
  payment_terms      TEXT,
  installment_count  INTEGER,
  category_id        TEXT REFERENCES financial_categories(id),
  reference          TEXT,
  total_cents        INTEGER NOT NULL,
  source             TEXT NOT NULL,
  external_key       TEXT,
  created_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_external_key
  ON financial_documents(external_key)
  WHERE external_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS financial_document_items (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES financial_documents(id),
  product         TEXT NOT NULL,
  quantity        REAL NOT NULL,
  unit_cents      INTEGER NOT NULL,
  total_cents     INTEGER NOT NULL,
  category_id     TEXT REFERENCES financial_categories(id)
);

CREATE TABLE IF NOT EXISTS financial_document_matches (
  id                    TEXT PRIMARY KEY,
  document_id           TEXT NOT NULL REFERENCES financial_documents(id),
  pluggy_transaction_id TEXT NOT NULL REFERENCES financial_transactions(pluggy_transaction_id),
  status                TEXT NOT NULL CHECK (status IN ('suggested', 'confirmed', 'rejected')),
  created_at            TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_document_match
  ON financial_document_matches(document_id, pluggy_transaction_id);
