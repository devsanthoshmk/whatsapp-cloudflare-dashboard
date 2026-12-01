import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogValidationService } from '../src/services/catalog-validation.ts';

// Mock D1Database for catalog queries
function createMockDb(catalogRows) {
  return {
    async batch(statements) { return Promise.all(statements.map(statement => statement.run())); },
    prepare(query) {
      return {
        bind(...params) {
          return {
            async first() {
              const q = query.toLowerCase();
              if (q.includes('select * from product_catalog where sku = ?1 collate nocase')) {
                const sku = params[0].toLowerCase();
                return catalogRows.find(r => r.sku.toLowerCase() === sku && r.is_active === 1) || null;
              }
              if (q.includes('select * from product_catalog where (name = ?1 collate nocase or classical_name = ?1 collate nocase)')) {
                const term = params[0].toLowerCase();
                return catalogRows.find(r => (r.name.toLowerCase() === term || (r.classical_name && r.classical_name.toLowerCase() === term)) && r.is_active === 1) || null;
              }
              return null;
            },
            async all() {
              const q = query.toLowerCase();
              if (q.includes('like ?1')) {
                const term = params[0].replace(/%/g, '').toLowerCase();
                const matched = catalogRows.filter(r => (r.name.toLowerCase().includes(term) || (r.classical_name && r.classical_name.toLowerCase().includes(term))) && r.is_active === 1);
                return { results: matched };
              }
              return { results: [] };
            },
            async run() {
              return { meta: { changes: 1 } };
            },
          };
        },
        async first() { return { cnt: catalogRows.length }; }
      };
    }
  };
}

const mockCatalog = [
  {
    id: 'prod_1',
    sku: 'AYU-TRI-001',
    name: 'Triphala Churna',
    classical_name: 'Triphala Churnam',
    category: 'churna',
    hsn_code: '3004 90 11',
    gst_rate: 0.05,
    unit_mrp: 120.0,
    unit_measure: '100g pack',
    stock_quantity: 100,
    is_active: 1
  },
  {
    id: 'prod_2',
    sku: 'AYU-ASH-002',
    name: 'Ashwagandha Tablets',
    classical_name: 'Ashwagandha Vati',
    category: 'classical_medicine',
    hsn_code: '3004 90 11',
    gst_rate: 0.05,
    unit_mrp: 250.0,
    unit_measure: '60 tablets',
    stock_quantity: 50,
    is_active: 1
  },
  {
    id: 'prod_3',
    sku: 'AYU-KOT-003',
    name: 'Kottamchukkadi Tailam',
    classical_name: 'Kottamchukkadi Thailam',
    category: 'oil_tailam',
    hsn_code: '3004 90 11',
    gst_rate: 0.05,
    unit_mrp: 180.0,
    unit_measure: '200ml bottle',
    stock_quantity: 30,
    is_active: 1
  },
  {
    id: 'prod_4',
    sku: 'AYU-MAH-004',
    name: 'Mahanarayan Tailam',
    classical_name: 'Mahanarayana Thailam',
    category: 'oil_tailam',
    hsn_code: '3004 90 11',
    gst_rate: 0.05,
    unit_mrp: 220.0,
    unit_measure: '200ml bottle',
    stock_quantity: 40,
    is_active: 1
  }
];

test('CatalogValidationService: Matches catalog product by name', async () => {
  const db = createMockDb(mockCatalog);
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['msg_1'] }
  ]);

  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].sku, 'AYU-TRI-001');
  assert.equal(result.items[0].priceSource, 'catalog');
  assert.equal(result.items[0].unitPricePaise, 12000); // ₹120.00 MRP
  assert.equal(result.items[0].quantity, 2);
  assert.equal(result.items[0].totalPaise, 24000); // ₹240.00 tax-inclusive MRP
  assert.equal(result.items[0].taxPaise, 1143); // 5% tax extracted (11.43)
});

test('CatalogValidationService: Unknown product uses AI estimatedUnitPricePaise (demo_estimate)', async () => {
  const db = createMockDb(mockCatalog);
  // Simulate AI returning estimatedUnitPricePaise = 7500 (₹75) for an unknown product
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Dolo 650', quantity: 1, estimatedUnitPricePaise: 7500, sourceMessageIds: ['msg_2'] }
  ]);

  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].sku, undefined);
  assert.equal(result.items[0].priceSource, 'demo_estimate');
  assert.equal(result.items[0].unitPricePaise, 7500);  // AI estimate, NOT fixed 100
  assert.equal(result.items[0].gstRate, 0.0);           // No invented GST
  assert.equal(result.items[0].totalPaise, 7500);
});

test('CatalogValidationService: Unknown product without AI price uses demo_fallback, not demo_estimate', async () => {
  const db = createMockDb(mockCatalog);
  // No estimatedUnitPricePaise provided — simulates legacy tool caller or malformed AI output
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Rare Brahmi Elixir Special', quantity: 1, sourceMessageIds: ['msg_fb'] }
  ], 10000);

  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].priceSource, 'demo_fallback');  // Explicit fallback, NOT demo_estimate
  assert.equal(result.items[0].unitPricePaise, 10000);          // env fallback value
  assert.equal(result.items[0].gstRate, 0.0);
});

test('CatalogValidationService: Missing quantity defaults to 1 (demo auto-place policy, no clarification)', async () => {
  const db = createMockDb(mockCatalog);
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Triphala Churna', quantity: undefined, sourceMessageIds: ['msg_3'] }
  ]);

  // Must NOT request clarification — quantity defaults to 1
  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.clarifications.length, 0);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].quantity, 1);
  assert.equal(result.items[0].priceSource, 'catalog');
  assert.equal(result.items[0].unitPricePaise, 12000);
});

test('CatalogValidationService: productIdentityUnknown=true triggers clarification (the ONLY identity blocker)', async () => {
  const db = createMockDb(mockCatalog);
  const result = await CatalogValidationService.validateItems(db, [
    {
      rawName: 'scrawled illegible text',
      quantity: 1,
      estimatedUnitPricePaise: 500,
      productIdentityUnknown: true,
      sourceMessageIds: ['msg_4']
    }
  ]);

  assert.equal(result.hasAmbiguities, true);
  assert.equal(result.clarifications.length, 1);
  assert.ok(result.clarifications[0].toLowerCase().includes('identify'));
  assert.equal(result.items.length, 0); // Item skipped, not placed
});

test('CatalogValidationService: Multiple catalog variants use the requested name and AI estimate', async () => {
  const db = createMockDb(mockCatalog);
  // Searching generic "Tailam" matches both Kottamchukkadi and Mahanarayan Tailam
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Tailam', quantity: 1, estimatedUnitPricePaise: 1500, sourceMessageIds: ['msg_5'] }
  ]);

  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.items[0].name, 'Tailam');
  assert.equal(result.items[0].unitPricePaise, 1500);
  assert.equal(result.items[0].priceSource, 'demo_estimate');
});

test('CatalogValidationService: Category/price uncertainty without productIdentityUnknown does NOT block order', async () => {
  const db = createMockDb(mockCatalog);
  // Allopathic product — clear name, known price from AI — must proceed, never ask for category clarification
  const result = await CatalogValidationService.validateItems(db, [
    { rawName: 'Dolo 650', quantity: 1, estimatedUnitPricePaise: 65, sourceMessageIds: ['msg_6'] }
  ]);

  assert.equal(result.hasAmbiguities, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].name, 'Dolo 650');
  assert.equal(result.items[0].priceSource, 'demo_estimate');
  assert.equal(result.items[0].unitPricePaise, 65);
});
