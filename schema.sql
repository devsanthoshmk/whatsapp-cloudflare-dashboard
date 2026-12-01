-- Complete Combined Schema for Cloudflare D1 Database

-- Encrypted AI provider configuration; singleton revision enables atomic compare-and-swap.
CREATE TABLE IF NOT EXISTS ai_provider_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  providers_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_provider_health (
  provider_id TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  failure_code TEXT,
  updated_at INTEGER NOT NULL,
  open_until INTEGER,
  PRIMARY KEY (provider_id, url_hash)
);

-- Customers table with denormalized CSW tracker
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  wa_id TEXT UNIQUE NOT NULL,
  phone_number TEXT NOT NULL,
  name TEXT,
  last_inbound_at INTEGER NOT NULL,
  csw_expires_at INTEGER NOT NULL,
  csw_source TEXT DEFAULT 'organic',
  total_messages_count INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Messages table
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
  direction TEXT NOT NULL,
  type TEXT NOT NULL,
  body TEXT,
  media_r2_key TEXT,
  media_url TEXT,
  media_mime TEXT,
  media_filename TEXT,
  media_size INTEGER,
  status TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  raw_payload TEXT,
  created_at INTEGER NOT NULL
);

-- Daily and Monthly quota counters
CREATE TABLE IF NOT EXISTS usage_counters (
  period_key TEXT PRIMARY KEY,
  period_type TEXT NOT NULL,
  service_messages_sent INTEGER DEFAULT 0,
  unique_recipients_count INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- R2 Usage Tracking Table for Zero-Billing Guard
CREATE TABLE IF NOT EXISTS r2_usage (
  period_key TEXT PRIMARY KEY,
  metric_type TEXT NOT NULL,
  storage_bytes INTEGER DEFAULT 0,
  class_a_ops INTEGER DEFAULT 0,
  class_b_ops INTEGER DEFAULT 0,
  is_capped INTEGER DEFAULT 0,
  last_updated INTEGER NOT NULL
);

-- Indices
CREATE INDEX IF NOT EXISTS idx_messages_customer ON messages(customer_wa_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customers_csw ON customers(csw_expires_at);
CREATE INDEX IF NOT EXISTS idx_messages_r2_active ON messages(created_at, media_r2_key, status) WHERE media_r2_key IS NOT NULL;

-- Waitlist table for unapproved sign-in attempts
CREATE TABLE IF NOT EXISTS waitlist (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  status TEXT DEFAULT 'pending',
  attempt_count INTEGER DEFAULT 1,
  last_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waitlist_created ON waitlist(created_at DESC);

-- AI Ready Billing & Vector RAG Schema Extensions
CREATE TABLE IF NOT EXISTS chat_embeddings (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  chunk_text TEXT NOT NULL,
  embedding_dimension INTEGER NOT NULL,
  embedding_vector TEXT NOT NULL,
  is_normalized INTEGER NOT NULL DEFAULT 1,
  metadata TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_embeddings_customer ON chat_embeddings(customer_wa_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_embeddings_message ON chat_embeddings(message_id);

-- AYUSH Product Catalog
CREATE TABLE IF NOT EXISTS product_catalog (
  id TEXT PRIMARY KEY,
  sku TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  classical_name TEXT,
  category TEXT NOT NULL,
  hsn_code TEXT NOT NULL,
  gst_rate REAL NOT NULL,
  unit_mrp REAL NOT NULL,
  unit_measure TEXT NOT NULL,
  stock_quantity INTEGER NOT NULL DEFAULT 100,
  is_active INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_catalog_sku ON product_catalog(sku);
CREATE INDEX IF NOT EXISTS idx_catalog_name ON product_catalog(name);
CREATE INDEX IF NOT EXISTS idx_catalog_category ON product_catalog(category);
CREATE INDEX IF NOT EXISTS idx_catalog_sku_nocase ON product_catalog(sku COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_catalog_name_nocase ON product_catalog(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_catalog_classical_name_nocase ON product_catalog(classical_name COLLATE NOCASE);

-- Billing & Invoices (Legacy compatibility)
CREATE TABLE IF NOT EXISTS billing_records (
  id TEXT PRIMARY KEY,
  invoice_number TEXT UNIQUE NOT NULL,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
  status TEXT NOT NULL DEFAULT 'draft',
  source_message_id TEXT REFERENCES messages(id),
  source_media_type TEXT,
  extraction_metadata TEXT,
  items_json TEXT NOT NULL,
  subtotal REAL NOT NULL,
  tax_total REAL NOT NULL,
  tax_breakdown_json TEXT NOT NULL,
  discount_total REAL NOT NULL DEFAULT 0.0,
  shipping_fee REAL NOT NULL DEFAULT 0.0,
  rounding_adjustment REAL NOT NULL DEFAULT 0.0,
  grand_total REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  payment_link TEXT,
  notes TEXT,
  formatted_wa_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_billing_customer ON billing_records(customer_wa_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_invoice ON billing_records(invoice_number);
CREATE INDEX IF NOT EXISTS idx_billing_status ON billing_records(status);

-- ===================================================
-- Order Automation, Outbox, Private Bills & Admin Events
-- ===================================================

-- Inbound work markers
CREATE TABLE IF NOT EXISTS inbound_markers (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  customer_wa_id TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_markers_unprocessed ON inbound_markers(customer_wa_id, processed, created_at);

-- Orders table (batch_key is UNIQUE)
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
  batch_key TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  revision INTEGER NOT NULL DEFAULT 1,
  demo_flag INTEGER NOT NULL DEFAULT 1,
  subtotal_paise INTEGER NOT NULL DEFAULT 0,
  tax_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  shipping_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'INR',
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_wa_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_batch ON orders(batch_key);

-- Order Items table
CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sku TEXT,
  name TEXT NOT NULL,
  raw_input_name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  unit_price_paise INTEGER NOT NULL DEFAULT 0,
  tax_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL DEFAULT 0,
  price_source TEXT NOT NULL DEFAULT 'catalog',
  hsn_code TEXT,
  gst_rate REAL DEFAULT 0.0,
  clarification_prompt TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

-- Order Messages join table
CREATE TABLE IF NOT EXISTS order_messages (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_order_messages_msg ON order_messages(message_id);

-- Automation Jobs table
CREATE TABLE IF NOT EXISTS automation_jobs (
  id TEXT PRIMARY KEY,
  batch_key TEXT UNIQUE NOT NULL,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
  phase TEXT NOT NULL DEFAULT 'pending',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_expires_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_batch ON automation_jobs(batch_key);
CREATE INDEX IF NOT EXISTS idx_jobs_status_lease ON automation_jobs(status, lease_expires_at);

-- Outbox table (dedupe_key is UNIQUE)
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT UNIQUE NOT NULL,
  customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
  message_type TEXT NOT NULL DEFAULT 'text',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  error_message TEXT,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_outbox_customer ON outbox(customer_wa_id, created_at DESC);

WITH legacy AS (
  SELECT id, UPPER(REPLACE(COALESCE(error_message, ''), '_', ' ')) AS error
  FROM outbox WHERE status = 'failed' AND attempts < 3
)
UPDATE outbox SET attempts = 3
WHERE id IN (
  SELECT id FROM legacy WHERE INSTR(error, 'HTTP 4') > 0
    AND SUBSTR(error, INSTR(error, 'HTTP 4') + 5, 3) GLOB '4[0-9][0-9]'
    AND SUBSTR(error, INSTR(error, 'HTTP 4') + 5, 3) NOT IN ('408', '429')
);

-- Private Bills table (token_hash ONLY at rest)
CREATE TABLE IF NOT EXISTS private_bills (
  id TEXT PRIMARY KEY,
  order_id TEXT UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_bills_token ON private_bills(token_hash);
CREATE INDEX IF NOT EXISTS idx_private_bills_order ON private_bills(order_id);

-- Admin Events log table
CREATE TABLE IF NOT EXISTS admin_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cursor_id TEXT UNIQUE NOT NULL,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  customer_wa_id TEXT,
  details_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_events_cursor ON admin_events(id ASC);
CREATE INDEX IF NOT EXISTS idx_admin_events_entity ON admin_events(entity_type, entity_id);

-- Automation configuration table
CREATE TABLE IF NOT EXISTS automation_config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
