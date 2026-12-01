/**
 * Demo auto-order regression suite.
 *
 * Tests the full pipeline (OrderProcessor + CatalogValidationService) using a mock DB and
 * mocked AIGatewayService.extract. No real network calls; no real payments.
 *
 * Key invariants checked:
 *   - "Hi I need one dolo 650 tablet can I get that?" → placed, qty 1, AI price (not ₹100 accidental)
 *   - Non-medicine general product → placed with default qty 1 when unspecified
 *   - Pure price enquiry → enquiry_handled, no order placed
 *   - Old AYUSH-rejection context in recentHistory does NOT block new clear order
 *   - estimatedUnitPricePaise from AI flows to order items (priceSource: demo_estimate)
 *   - productIdentityUnknown=true → clarification_needed, not placed
 *   - Explicit quantity preserved; missing quantity defaults to 1
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderProcessor } from '../src/services/order-processor.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { CatalogValidationService } from '../src/services/catalog-validation.ts';

// ---------------------------------------------------------------------------
// Minimal mock DB — empty catalog so all products are "unknown" (use AI price)
// ---------------------------------------------------------------------------
function createMockDb({ catalogRows = [], orders = [] } = {}) {
  const store = {
    orders: [...orders],
    order_items: [],
    order_messages: [],
    private_bills: [],
    billing_records: [],
    outbox: [],
    admin_events: []
  };

  function stmt(sql, bound = []) {
    return {
      bind(...params) { return stmt(sql, params); },
      async first() {
        const q = sql.toLowerCase();
        if (q.includes("from automation_config where key = 'automation_paused'")) return null;
        if (q.includes('select name from customers where wa_id')) return { name: 'Demo Customer' };
        if (q.includes('select id, status from orders where batch_key')) {
          const o = store.orders.find(o => o.batch_key === bound[0]);
          return o ? { id: o.id, status: o.status } : null;
        }
        if (q.includes('from product_catalog where lower(sku)')) {
          return catalogRows.find(r => r.sku.toLowerCase() === (bound[0] || '').toLowerCase()) || null;
        }
        if (q.includes('from product_catalog where (lower(name) = lower(?1) or lower(classical_name)')) {
          const t = (bound[0] || '').toLowerCase();
          return catalogRows.find(r => r.name.toLowerCase() === t || (r.classical_name && r.classical_name.toLowerCase() === t)) || null;
        }
        if (q.includes("select id, batch_key, revision from orders where customer_wa_id")) return null;
        if (q.includes('select revision from orders where id')) {
          const o = store.orders.find(o => o.id === bound[0]);
          return o ? { revision: o.revision || 1 } : null;
        }
        return null;
      },
      async all() {
        const q = sql.toLowerCase();
        if (q.includes('from messages where id in')) {
          const bodies = {
            msg_dolo: 'Order Dolo 650', msg_dolo2: 'Order Dolo 650', msg_q1: 'Order Dolo 650',
            msg_nb: 'Order blue notebook', msg_enq: 'Can someone help me?', msg_unid: 'Order an item'
          };
          return { results: bound.map(id => ({ id, customer_wa_id: 'wa_demo', direction: 'inbound', type: 'text', body: bodies[id] ?? '', created_at: Math.floor(Date.now() / 1000) })) };
        }
        if (q.includes('from messages where customer_wa_id')) return { results: [] };
        if (q.includes('from product_catalog where (lower(name) like')) {
          const term = (bound[0] || '').replace(/%/g, '').toLowerCase();
          return { results: catalogRows.filter(r => r.name.toLowerCase().includes(term)) };
        }
        if (q.includes('from order_messages where order_id')) return { results: [] };
        return { results: [] };
      },
      async run() {
        const q = sql.toLowerCase();
        if (q.includes('insert into orders')) {
          const existing = store.orders.findIndex(o => o.id === bound[0]);
          if (existing >= 0) {
            store.orders[existing].status = bound[4] === 'placed' ? 'placed' : 'clarification_needed';
          } else {
            store.orders.push({ id: bound[0], customer_wa_id: bound[1], batch_key: bound[2], status: 'placed', revision: 1 });
          }
        }
        if (q.includes('insert into order_items')) {
          store.order_items.push({
            order_id: bound[1],
            name: bound[3],
            quantity: bound[5],
            unit_price_paise: bound[6],
            price_source: bound[9]
          });
        }
        if (q.includes('insert into private_bills')) {
          store.private_bills.push({ order_id: bound[1] });
        }
        if (q.includes('insert into outbox')) {
          store.outbox.push({ dedupe_key: bound[1], payload_json: bound[3] });
        }
        if (q.includes('insert into admin_events')) {
          store.admin_events.push({ event_type: bound[1] });
        }
        return { meta: { changes: 1 } };
      }
    };
  }

  return {
    prepare(sql) { return stmt(sql); },
    async batch(stmts) {
      return Promise.all(stmts.map(statement => statement.run()));
    },
    _store: store
  };
}

const baseEnv = {
  MEDIA_BUCKET: { async get() { return null; } },
  AI_GATEWAY_API_KEY: 'demo_test_key',
  AUTH_SECRET: 'test_hmac_secret_32chars_abcdefghij',
  PUBLIC_APP_URL: 'https://vydy-demo.example.com',
  MOCK_OUTBOUND: 'true'
};

// ---------------------------------------------------------------------------
// Test 1: "Hi I need one dolo 650 tablet can I get that?" → placed, qty 1
// ---------------------------------------------------------------------------
test('Demo auto-order: Dolo 650 tablet message → placed, qty=1, AI price used (not ₹100 accidental)', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  // Mock AI returns estimatedUnitPricePaise=65 (one tablet ≈ ₹0.65)
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [
      {
        rawName: 'Dolo 650',
        quantity: 1,
        unit: 'tablet',
        estimatedUnitPricePaise: 65,
        sourceMessageIds: ['msg_dolo']
      }
    ],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_dolo_1', 'wa_demo', ['msg_dolo']
    );

    assert.equal(res.success, true, 'Order must succeed');
    assert.equal(res.status, 'placed', 'Must be placed, not clarification_needed or enquiry');
    assert.ok(res.orderId, 'Must have an orderId');

    // Item must use AI price (65 paise), NOT the fixed 10000 fallback
    const item = db._store.order_items.find(i => i.order_id === res.orderId);
    assert.ok(item, 'Order item must exist in DB');
    assert.equal(item.price_source, 'demo_estimate', 'Price source must be demo_estimate (from AI)');
    assert.equal(item.unit_price_paise, 65, 'Unit price must be 65 paise from AI, not 10000');
    assert.equal(item.quantity, 1, 'Quantity must be 1 (explicit in message)');
    assert.equal(item.name, 'Dolo 650 (tablet)');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 2: Generic non-medicine product with no stated quantity → placed, qty defaults to 1
// ---------------------------------------------------------------------------
test('Demo auto-order: Generic product (blue notebook), no quantity stated → placed, qty=1 default', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  // AI returns no quantity field (omitted) for the item
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [
      {
        rawName: 'blue notebook',
        // quantity deliberately absent
        estimatedUnitPricePaise: 4500,
        sourceMessageIds: ['msg_nb']
      }
    ],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_notebook_1', 'wa_demo', ['msg_nb']
    );

    assert.equal(res.success, true);
    assert.equal(res.status, 'placed', 'Must be placed — missing qty defaults to 1, no clarification');

    const item = db._store.order_items.find(i => i.order_id === res.orderId);
    assert.ok(item);
    assert.equal(item.quantity, 1, 'Quantity must default to 1');
    assert.equal(item.unit_price_paise, 4500, 'Must use AI estimated price');
    assert.equal(item.price_source, 'demo_estimate');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 3: Pure price enquiry → enquiry_handled, NO order placed
// ---------------------------------------------------------------------------
test('Demo auto-order: Pure price enquiry → enquiry_handled, no order rows created', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  AIGatewayService.extract = async () => ({
    intent: 'enquiry',
    items: [],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_enquiry_1', 'wa_demo', ['msg_enq']
    );

    assert.equal(res.status, 'enquiry_handled');
    assert.equal(db._store.orders.length, 0, 'No order must be created for a pure enquiry');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 4: Old AYUSH-rejection in issues array must NOT block a clear current order
// ---------------------------------------------------------------------------
test('Demo auto-order: extraction.issues with AYUSH/category note does NOT block placed order', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  // AI returns a clear order but legacy-style category note in issues
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [
      {
        rawName: 'Dolo 650',
        quantity: 1,
        estimatedUnitPricePaise: 65,
        sourceMessageIds: ['msg_dolo2']
      }
    ],
    // A category/price-uncertainty note — must NOT block the order (step-12 removed)
    issues: ['Dolo 650 is an allopathic product, not an AYUSH medicine.']
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_dolo_issues', 'wa_demo', ['msg_dolo2']
    );

    assert.equal(res.status, 'placed',
      'Issues array with category note must NOT force clarification_needed');
    assert.equal(res.success, true);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 5: productIdentityUnknown=true → clarification_needed
// ---------------------------------------------------------------------------
test('Demo auto-order: productIdentityUnknown=true → clarification_needed, not placed', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [
      {
        rawName: 'illegible scrawl xyz',
        quantity: 1,
        estimatedUnitPricePaise: 500,
        productIdentityUnknown: true,
        sourceMessageIds: ['msg_unid']
      }
    ],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_unid_1', 'wa_demo', ['msg_unid']
    );

    assert.equal(res.status, 'clarification_needed',
      'productIdentityUnknown item must trigger clarification');
    // No completed order items
    assert.equal(db._store.order_items.length, 0, 'No order items for unidentified product');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 6: AI prices the requested unit, never substitutes a full catalog pack MRP.
// ---------------------------------------------------------------------------
test('Demo auto-order: AI price is used for both catalog and non-catalog products', async () => {
  const catalogRows = [{
    id: 'p1', sku: 'AYU-ASH-001', name: 'Ashwagandha Tablets', classical_name: 'Ashwagandha',
    gst_rate: 0.05, unit_mrp: 250.0, unit_measure: '60 tablets', is_active: 1
  }];

  function mockDb() {
    return {
      async batch() {},
      prepare(q) {
        return {
          bind(...params) {
            return {
              async first() {
                const lq = q.toLowerCase();
                if (lq.includes('lower(sku)')) return catalogRows.find(r => r.sku.toLowerCase() === (params[0]||'').toLowerCase()) || null;
                if (lq.includes('lower(name) = lower(?1)')) {
                  const t = (params[0]||'').toLowerCase();
                  return catalogRows.find(r => r.name.toLowerCase() === t || (r.classical_name && r.classical_name.toLowerCase() === t)) || null;
                }
                return null;
              },
              async all() {
                const lq = q.toLowerCase();
                if (lq.includes('like ?1')) {
                  const term = (params[0]||'').replace(/%/g,'').toLowerCase();
                  return { results: catalogRows.filter(r => r.name.toLowerCase().includes(term)) };
                }
                return { results: [] };
              },
              async run() { return { meta: { changes: 1 } }; }
            };
          }
        };
      }
    };
  }

  // One tablet must use its AI per-tablet price, not the entire pack's MRP.
  const knownResult = await CatalogValidationService.validateItems(mockDb(), [
    { rawName: 'Ashwagandha Tablets', quantity: 1, unit: 'tablet', estimatedUnitPricePaise: 500, sourceMessageIds: [] }
  ]);
  assert.equal(knownResult.items[0].priceSource, 'demo_estimate');
  assert.equal(knownResult.items[0].unitPricePaise, 500, 'Use AI per-tablet price, not ₹250 pack MRP');
  assert.equal(knownResult.items[0].name, 'Ashwagandha Tablets (tablet)');

  // Unknown product: AI estimate must be used
  const unknownResult = await CatalogValidationService.validateItems(mockDb(), [
    { rawName: 'Dolo 650', quantity: 1, estimatedUnitPricePaise: 65, sourceMessageIds: [] }
  ]);
  assert.equal(unknownResult.items[0].priceSource, 'demo_estimate');
  assert.equal(unknownResult.items[0].unitPricePaise, 65, 'AI estimate 65 paise must be used for unknown product');
});

// ---------------------------------------------------------------------------
// Test 7: Explicit quantity preserved — "one Dolo 650 tablet" = qty 1, not more
// ---------------------------------------------------------------------------
test('Demo auto-order: Explicit quantity 1 preserved, not bumped or stripped', async () => {
  const db = createMockDb();
  const origExtract = AIGatewayService.extract;

  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Dolo 650', quantity: 1, unit: 'tablet', estimatedUnitPricePaise: 65, sourceMessageIds: ['msg_q1'] }],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db, { DB: db, ...baseEnv }, 'batch_q1', 'wa_demo', ['msg_q1']
    );
    assert.equal(res.status, 'placed');
    const item = db._store.order_items.find(i => i.order_id === res.orderId);
    assert.equal(item.quantity, 1, 'qty=1 from "one tablet" must be preserved exactly');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});
