-- Order Automation, Outbox, Private Bills & Admin Events Schema

-- Inbound work markers
CREATE TABLE IF NOT EXISTS inbound_markers (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  customer_wa_id TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_markers_unprocessed ON inbound_markers(customer_wa_id, processed, created_at);

-- Orders table (batch_key is UNIQUE; bill token derived via HMAC, not stored plaintext)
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

-- Private Bills table (token_hash ONLY at rest; no plaintext token stored)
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
