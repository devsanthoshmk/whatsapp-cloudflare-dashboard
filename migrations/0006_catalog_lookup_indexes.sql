CREATE INDEX IF NOT EXISTS idx_catalog_sku_nocase ON product_catalog(sku COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_catalog_name_nocase ON product_catalog(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_catalog_classical_name_nocase ON product_catalog(classical_name COLLATE NOCASE);
