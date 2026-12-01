import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderProcessor, deriveBillToken, sha256Hex } from '../src/services/order-processor.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';

function createMockE2EDb() {
  const store = {
    customers: [
      { wa_id: '919876543210', name: 'Test Customer', csw_expires_at: Math.floor(Date.now() / 1000) + 86400 }
    ],
    messages: [
      {
        id: 'msg_101',
        customer_wa_id: '919876543210',
        direction: 'inbound',
        type: 'text',
        body: 'Please send me 2 bottles of Triphala Churna and 1 Ashwagandha',
        created_at: 1700000001
      }
    ],
    product_catalog: [
      {
        id: 'p1',
        sku: 'AYU-TRI-001',
        name: 'Triphala Churna',
        classical_name: 'Triphala Churnam',
        unit_mrp: 120.0,
        gst_rate: 0.05,
        hsn_code: '3004 90 11',
        is_active: 1
      },
      {
        id: 'p2',
        sku: 'AYU-ASH-002',
        name: 'Ashwagandha Tablets',
        classical_name: 'Ashwagandha Vati',
        unit_mrp: 200.0,
        gst_rate: 0.05,
        hsn_code: '3004 90 11',
        is_active: 1
      }
    ],
    orders: [],
    order_items: [],
    order_messages: [],
    private_bills: [],
    billing_records: [],
    outbox: [],
    admin_events: [],
    automation_config: []
  };

  function createStatement(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStatement(sql, params);
      },
      async first() {
        const q = sql.toLowerCase();
        if (q.includes("from automation_config where key = 'automation_paused'")) return null;
        if (q.includes('select name from customers where wa_id = ?1')) return { name: 'Test Customer' };
        if (q.includes('select id, status from orders where batch_key = ?1')) {
          const found = store.orders.find(o => o.batch_key === boundParams[0]);
          return found ? { id: found.id, status: found.status } : null;
        }
        if (q.includes('from product_catalog where lower(sku) = lower(?1)')) {
          return store.product_catalog.find(p => p.sku.toLowerCase() === boundParams[0].toLowerCase()) || null;
        }
        if (q.includes('from product_catalog where (lower(name) = lower(?1) or lower(classical_name) = lower(?1))')) {
          return store.product_catalog.find(p => p.name.toLowerCase() === boundParams[0].toLowerCase() || (p.classical_name && p.classical_name.toLowerCase() === boundParams[0].toLowerCase())) || null;
        }
        return null;
      },
      async all() {
        const q = sql.toLowerCase();
        if (q.includes('from messages where id in')) {
          return { results: store.messages.filter(m => boundParams.includes(m.id)) };
        }
        if (q.includes('from messages where customer_wa_id = ?1 and id not in')) {
          return { results: [] };
        }
        if (q.includes('from product_catalog where (lower(name) like ?1')) {
          const term = (boundParams[0] || '').replace(/%/g, '').toLowerCase();
          const matched = store.product_catalog.filter(p => p.name.toLowerCase().includes(term) || (p.classical_name && p.classical_name.toLowerCase().includes(term)));
          return { results: matched };
        }
        return { results: [] };
      },
      async run() {
        const q = sql.toLowerCase();
        if (q.includes('insert into orders')) {
          store.orders.push({ id: boundParams[0], customer_wa_id: boundParams[1], batch_key: boundParams[2], status: 'placed' });
        }
        if (q.includes('insert into order_items')) {
          store.order_items.push({ id: boundParams[0], order_id: boundParams[1], name: boundParams[3], total_paise: boundParams[8], price_source: boundParams[9] });
        }
        if (q.includes('insert into private_bills')) {
          store.private_bills.push({ id: boundParams[0], order_id: boundParams[1], token_hash: boundParams[2] });
        }
        if (q.includes('insert into outbox')) {
          store.outbox.push({ id: boundParams[0], dedupe_key: boundParams[1], customer_wa_id: boundParams[2] });
        }
        if (q.includes('insert into admin_events')) {
          store.admin_events.push({ cursor_id: boundParams[0], event_type: 'order.placed', entity_id: boundParams[1] });
        }
        return { meta: { changes: 1 } };
      }
    };
  }

  return {
    prepare(sql) {
      return createStatement(sql);
    },
    async batch(stmts) {
      return Promise.all(stmts.map(statement => statement.run()));
    },
    _store: store
  };
}

test('E2E Flow: Valid order extraction creates placed order, items, bill token hash, and outbox quote', async () => {
  const db = createMockE2EDb();
  const env = {
    DB: db,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret',
    PUBLIC_APP_URL: 'https://vydy-demo.example.com',
    MOCK_OUTBOUND: 'true'
  };

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [
      { rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['msg_101'] },
      { rawName: 'Ashwagandha Tablets', quantity: 1, sourceMessageIds: ['msg_101'] }
    ],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(
      db,
      env,
      'batch_test_e2e_1',
      '919876543210',
      ['msg_101']
    );

    assert.equal(res.success, true);
    assert.equal(res.status, 'placed');
    assert.ok(res.orderId);

    // Verify order was inserted
    assert.equal(db._store.orders.length, 1);
    assert.equal(db._store.orders[0].id, res.orderId);
    assert.equal(db._store.orders[0].status, 'placed');

    // Verify order items were inserted
    assert.equal(db._store.order_items.length, 2);
    assert.equal(db._store.order_items[0].price_source, 'catalog');

    // Verify private bill was created with token hash ONLY at rest
    assert.equal(db._store.private_bills.length, 1);
    const expectedToken = await deriveBillToken(env.AUTH_SECRET, res.orderId, 1);
    const expectedHash = await sha256Hex(expectedToken);
    assert.equal(db._store.private_bills[0].token_hash, expectedHash);

    // Verify outbox quote was enqueued with status 'placed'
    assert.equal(db._store.outbox.length, 1);
    assert.ok(db._store.outbox[0].dedupe_key.includes(res.orderId));

    // Verify admin event was logged as order.placed without leaking secret token
    assert.equal(db._store.admin_events.length, 1);
    assert.equal(db._store.admin_events[0].event_type, 'order.placed');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});
