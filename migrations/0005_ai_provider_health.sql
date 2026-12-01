CREATE TABLE IF NOT EXISTS ai_provider_health (
  provider_id TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  failure_code TEXT,
  updated_at INTEGER NOT NULL,
  open_until INTEGER,
  PRIMARY KEY (provider_id, url_hash)
);
