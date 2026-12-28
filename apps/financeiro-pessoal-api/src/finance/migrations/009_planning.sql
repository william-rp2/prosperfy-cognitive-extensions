-- finance:foreign_keys=off
-- ProsperfyFinance v3: management layer on top of the bank data.
--
-- Rules kept from 001/002/008:
--   * Pluggy rows are never edited. Everything here is managerial data.
--   * Money is integer cents. Percentages are basis points (10000 = 100%).
--   * Nothing here moves money: no PIX, transfer, payment or investment.

-- 1. Areas: personal, companies, projects and cost centers, as a tree.
CREATE TABLE IF NOT EXISTS financial_areas (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  parent_id   TEXT REFERENCES financial_areas(id),
  kind        TEXT NOT NULL DEFAULT 'cost_center'
              CHECK (kind IN ('personal', 'company', 'project', 'cost_center')),
  color       TEXT,
  icon        TEXT,
  description TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_financial_areas_name
  ON financial_areas(coalesce(parent_id, ''), lower(name))
  WHERE status = 'active';

-- Starting points only. The user renames, archives or adds more.
INSERT OR IGNORE INTO financial_areas (id, name, parent_id, kind, sort_order, created_at, updated_at) VALUES
  ('area_pessoal',      'Pessoal',      NULL,            'personal', 10, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'),
  ('area_prosperfy',    'Prosperfy',    NULL,            'company',  20, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'),
  ('area_prosperscreen','ProsperScreen','area_prosperfy','project',  21, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z');

-- 2. Categories: rebuilt to drop the global UNIQUE(name). "Equipamentos"
-- may exist under two parents. Ids, kinds, parents and scopes are kept.
CREATE TABLE financial_categories_v3 (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense', 'income', 'both')),
  parent_id   TEXT REFERENCES financial_categories(id),
  scope       TEXT NOT NULL DEFAULT 'personal',
  area_id     TEXT REFERENCES financial_areas(id),
  color       TEXT,
  icon        TEXT,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT
);

INSERT INTO financial_categories_v3 (id, name, kind, parent_id, scope, area_id, created_at, updated_at)
SELECT id, name, kind, parent_id, scope,
       CASE WHEN scope = 'business' THEN
              CASE WHEN id LIKE 'cat_prosperscreen%' THEN 'area_prosperscreen' ELSE 'area_prosperfy' END
            ELSE 'area_pessoal' END,
       created_at, created_at
  FROM financial_categories;

DROP TABLE financial_categories;
ALTER TABLE financial_categories_v3 RENAME TO financial_categories;

CREATE UNIQUE INDEX IF NOT EXISTS ux_financial_categories_name
  ON financial_categories(coalesce(parent_id, ''), lower(name))
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS ix_financial_categories_parent ON financial_categories(parent_id);

-- 3. Transaction classification (bank or manual), by area and category.
-- One row per piece: a whole transaction is one row at 10000 bp.
-- Replaces nothing: legacy overrides/splits/scope still read when absent.
CREATE TABLE IF NOT EXISTS financial_tx_allocations (
  id               TEXT PRIMARY KEY,
  transaction_id   TEXT NOT NULL,
  transaction_src  TEXT NOT NULL CHECK (transaction_src IN ('pluggy', 'manual')),
  area_id          TEXT REFERENCES financial_areas(id),
  category_id      TEXT REFERENCES financial_categories(id),
  amount_cents     INTEGER NOT NULL,
  share_bp         INTEGER,
  source           TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_tx_allocations_tx ON financial_tx_allocations(transaction_src, transaction_id);

-- 4. Budget: recurring templates and month items.
CREATE TABLE IF NOT EXISTS financial_budget_templates (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  category_id        TEXT REFERENCES financial_categories(id),
  area_id            TEXT REFERENCES financial_areas(id),
  amount_cents       INTEGER NOT NULL CHECK (amount_cents >= 0),
  periodicity        TEXT NOT NULL DEFAULT 'monthly'
                     CHECK (periodicity IN ('monthly', 'bimonthly', 'quarterly', 'semiannual', 'yearly', 'installments')),
  total_installments INTEGER,
  due_day            INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  start_month        TEXT NOT NULL,
  end_month          TEXT,
  priority           TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('critical', 'high', 'normal', 'low')),
  nature             TEXT NOT NULL DEFAULT 'mandatory' CHECK (nature IN ('mandatory', 'negotiable', 'temporary')),
  responsible        TEXT,
  payment_method     TEXT,
  card_label         TEXT,
  notes              TEXT,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended', 'cancelled')),
  external_key       TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_templates_external_key
  ON financial_budget_templates(external_key) WHERE external_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS financial_budget_items (
  id                 TEXT PRIMARY KEY,
  month              TEXT NOT NULL,
  template_id        TEXT REFERENCES financial_budget_templates(id),
  name               TEXT NOT NULL,
  category_id        TEXT REFERENCES financial_categories(id),
  area_id            TEXT REFERENCES financial_areas(id),
  planned_cents      INTEGER NOT NULL CHECK (planned_cents >= 0),
  due_date           TEXT,
  priority           TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('critical', 'high', 'normal', 'low')),
  nature             TEXT NOT NULL DEFAULT 'mandatory' CHECK (nature IN ('mandatory', 'negotiable', 'temporary')),
  responsible        TEXT,
  payment_method     TEXT,
  installment_number INTEGER,
  status             TEXT NOT NULL DEFAULT 'planned'
                     CHECK (status IN ('planned', 'awaiting_charge', 'charge_identified', 'partially_paid', 'paid', 'overdue', 'cancelled', 'negotiating', 'unfunded')),
  detached           INTEGER NOT NULL DEFAULT 0,
  external_key       TEXT,
  notes              TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- A template yields at most one item per month: generation is idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_items_template_month
  ON financial_budget_items(template_id, month) WHERE template_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_items_external_key
  ON financial_budget_items(external_key) WHERE external_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_budget_items_month ON financial_budget_items(month);

-- Realized amount: bank or manual transactions matched to an item.
CREATE TABLE IF NOT EXISTS financial_budget_matches (
  id              TEXT PRIMARY KEY,
  budget_item_id  TEXT NOT NULL REFERENCES financial_budget_items(id),
  transaction_id  TEXT NOT NULL,
  transaction_src TEXT NOT NULL CHECK (transaction_src IN ('pluggy', 'manual')),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  status          TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('suggested', 'confirmed', 'rejected')),
  created_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_match
  ON financial_budget_matches(budget_item_id, transaction_src, transaction_id);

-- 5. Income sources, expected income and receipts.
CREATE TABLE IF NOT EXISTS financial_income_sources (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  category_id   TEXT REFERENCES financial_categories(id),
  area_id       TEXT REFERENCES financial_areas(id),
  kind          TEXT NOT NULL DEFAULT 'other'
                CHECK (kind IN ('client', 'salary', 'asset_sale', 'family', 'food_benefit', 'advertiser', 'business_profit', 'other')),
  expected_cents INTEGER NOT NULL DEFAULT 0 CHECK (expected_cents >= 0),
  periodicity   TEXT NOT NULL DEFAULT 'monthly'
                CHECK (periodicity IN ('once', 'monthly', 'bimonthly', 'quarterly', 'semiannual', 'yearly', 'installments')),
  total_installments INTEGER,
  expected_day  INTEGER CHECK (expected_day IS NULL OR (expected_day BETWEEN 1 AND 31)),
  start_month   TEXT NOT NULL,
  end_month     TEXT,
  restrictions  TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended', 'cancelled')),
  notes         TEXT,
  external_key  TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_income_sources_external_key
  ON financial_income_sources(external_key) WHERE external_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS financial_expected_incomes (
  id             TEXT PRIMARY KEY,
  source_id      TEXT REFERENCES financial_income_sources(id),
  month          TEXT NOT NULL,
  name           TEXT NOT NULL,
  expected_cents INTEGER NOT NULL CHECK (expected_cents >= 0),
  expected_date  TEXT,
  status         TEXT NOT NULL DEFAULT 'expected'
                 CHECK (status IN ('expected', 'negotiating', 'proposal', 'goal', 'received', 'partially_received', 'late', 'cancelled')),
  area_id        TEXT REFERENCES financial_areas(id),
  category_id    TEXT REFERENCES financial_categories(id),
  detached       INTEGER NOT NULL DEFAULT 0,
  external_key   TEXT,
  notes          TEXT,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_expected_income_source_month
  ON financial_expected_incomes(source_id, month) WHERE source_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_expected_income_external_key
  ON financial_expected_incomes(external_key) WHERE external_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_expected_income_month ON financial_expected_incomes(month);

-- Receipts: several per expected income, partial or with a different value.
-- transaction_id is NULL for money confirmed outside the synced banks.
CREATE TABLE IF NOT EXISTS financial_income_receipts (
  id                 TEXT PRIMARY KEY,
  expected_income_id TEXT NOT NULL REFERENCES financial_expected_incomes(id),
  transaction_id     TEXT,
  transaction_src    TEXT CHECK (transaction_src IS NULL OR transaction_src IN ('pluggy', 'manual')),
  amount_cents       INTEGER NOT NULL CHECK (amount_cents > 0),
  received_at        TEXT NOT NULL,
  notes              TEXT,
  created_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_income_receipt_tx
  ON financial_income_receipts(transaction_src, transaction_id) WHERE transaction_id IS NOT NULL;

-- 6. Funding: which money pays which expense. Many to many.
CREATE TABLE IF NOT EXISTS financial_funding_allocations (
  id                 TEXT PRIMARY KEY,
  expected_income_id TEXT NOT NULL REFERENCES financial_expected_incomes(id),
  budget_item_id     TEXT NOT NULL REFERENCES financial_budget_items(id),
  mode               TEXT NOT NULL CHECK (mode IN ('fixed', 'percent')),
  amount_cents       INTEGER CHECK (amount_cents IS NULL OR amount_cents > 0),
  share_bp           INTEGER CHECK (share_bp IS NULL OR (share_bp > 0 AND share_bp <= 10000)),
  priority           INTEGER NOT NULL DEFAULT 100,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'transferred', 'cancelled')),
  transferred_to_id  TEXT REFERENCES financial_funding_allocations(id),
  notes              TEXT,
  external_key       TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_funding_external_key
  ON financial_funding_allocations(external_key) WHERE external_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_funding_income ON financial_funding_allocations(expected_income_id);
CREATE INDEX IF NOT EXISTS ix_funding_item ON financial_funding_allocations(budget_item_id);

-- 7. Classification rules v2 (the 008 merchant rules keep working).
CREATE TABLE IF NOT EXISTS financial_rules (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  priority    INTEGER NOT NULL DEFAULT 100,
  conditions  TEXT NOT NULL,
  suggestion  TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'suggest' CHECK (mode IN ('suggest', 'review')),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  hits        INTEGER NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS financial_review_items (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  transaction_id  TEXT,
  transaction_src TEXT,
  reference_id    TEXT,
  payload         TEXT NOT NULL,
  confidence_bp   INTEGER,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
  resolution      TEXT,
  dedupe_key      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_review_dedupe ON financial_review_items(dedupe_key);
CREATE INDEX IF NOT EXISTS ix_review_status ON financial_review_items(status, kind);

-- 8. Goals and scenarios.
CREATE TABLE IF NOT EXISTS financial_goals (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  area_id       TEXT REFERENCES financial_areas(id),
  kind          TEXT NOT NULL DEFAULT 'financial' CHECK (kind IN ('financial', 'commercial')),
  metric        TEXT NOT NULL DEFAULT 'amount' CHECK (metric IN ('amount', 'count')),
  target_value  INTEGER NOT NULL,
  current_value INTEGER NOT NULL DEFAULT 0,
  direction     TEXT NOT NULL DEFAULT 'increase' CHECK (direction IN ('increase', 'decrease')),
  baseline_value INTEGER,
  deadline      TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'achieved', 'missed', 'paused', 'cancelled')),
  owner         TEXT,
  links         TEXT,
  scenario      TEXT,
  notes         TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- 9. Savings plans and barters. Neither counts as cash.
CREATE TABLE IF NOT EXISTS financial_savings_plans (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  action              TEXT NOT NULL
                      CHECK (action IN ('cancel', 'renegotiate', 'downgrade', 'barter', 'switch_supplier', 'new_income', 'other')),
  template_id         TEXT REFERENCES financial_budget_templates(id),
  area_id             TEXT REFERENCES financial_areas(id),
  current_cents       INTEGER NOT NULL CHECK (current_cents >= 0),
  target_cents        INTEGER NOT NULL CHECK (target_cents >= 0),
  deadline            TEXT,
  status              TEXT NOT NULL DEFAULT 'idea'
                      CHECK (status IN ('idea', 'negotiating', 'confirmed', 'rejected', 'cancelled')),
  effective_month     TEXT,
  realized_cents      INTEGER,
  notes               TEXT,
  version             INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS financial_barters (
  id                   TEXT PRIMARY KEY,
  partner              TEXT NOT NULL,
  description          TEXT NOT NULL,
  area_id              TEXT REFERENCES financial_areas(id),
  template_id          TEXT REFERENCES financial_budget_templates(id),
  monthly_value_cents  INTEGER NOT NULL CHECK (monthly_value_cents >= 0),
  we_give              TEXT,
  we_receive           TEXT,
  start_month          TEXT,
  end_month            TEXT,
  status               TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'negotiating', 'active', 'ended', 'cancelled')),
  notes                TEXT,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

-- 10. Audit and idempotency.
CREATE TABLE IF NOT EXISTS financial_audit_log (
  id           TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  origin       TEXT NOT NULL CHECK (origin IN ('ui', 'api', 'mcp', 'system')),
  actor        TEXT NOT NULL,
  entity       TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  action       TEXT NOT NULL,
  before_json  TEXT,
  after_json   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_entity ON financial_audit_log(entity, entity_id, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_created ON financial_audit_log(created_at);

CREATE TABLE IF NOT EXISTS financial_idempotency (
  key          TEXT PRIMARY KEY,
  route        TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code  INTEGER NOT NULL,
  response     TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
