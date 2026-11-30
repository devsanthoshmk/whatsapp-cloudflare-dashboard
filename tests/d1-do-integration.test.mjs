import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { OrderProcessor, deriveBillToken, sha256Hex } from '../src/services/order-processor.ts';
import { OutboxService } from '../src/services/outbox.ts';
import { CustomerOrdersDO } from '../src/durable-objects/customer-orders.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';

function createRealD1() {
  const sqlite = new DatabaseSync(':memory:');

  const m1 = fs.readFileSync(path.resolve('migrations/0001_initial_schema.sql'), 'utf-8');
  const m2 = fs.readFileSync(path.resolve('migrations/0002_ai_billing_and_vector_rag.sql'), 'utf-8');
  const m3 = fs.readFileSync(path.resolve('migrations/0003_order_automation.sql'), 'utf-8');

  sqlite.exec(m1);
  sqlite.exec(m2);
  sqlite.exec(m3);

  function createPreparedStatement(sql, bound = []) {
    return {
      bind(...params) {
        return createPreparedStatement(sql, params);
      },
      async first() {
        try {
          const stmt = sqlite.prepare(sql);
          const row = stmt.get(...bound);
          return row || null;
        } catch {
          return null;
        }
      },
      async all() {
        try {
          const stmt = sqlite.prepare(sql);
          const results = stmt.all(...bound);
          return { results };
        } catch {
          return { results: [] };
        }
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
      }
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return createPreparedStatement(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN TRANSACTION;');
      try {
        const results = [];
        for (const s of stmts) {
          results.push(await s.run());
        }
        sqlite.exec('COMMIT;');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
    }
  };
}

function createMockDOStorage() {
  const map = new Map();
  let alarmTime = null;
  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : null;
    },
    async put(key, val) {
      map.set(key, structuredClone(val));
    },
    async delete(keys) {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) map.delete(k);
    },
    async setAlarm(timeMs) {
      alarmTime = timeMs;
    },
    async getAlarm() {
      return alarmTime;
    },
    async transaction(callback) {
      return await callback({
        get: async (k) => map.has(k) ? structuredClone(map.get(k)) : null,
        put: async (k, v) => map.set(k, structuredClone(v)),
        delete: async (k) => {
          const arr = Array.isArray(k) ? k : [k];
          for (const item of arr) map.delete(item);
        }
      });
    }
  };
}

test('Real D1 Integration: Full order flow on real SQLite tables with constraints', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);

  // 1. Seed customer and catalog
  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_1', '919876543210', '+919876543210', 'Test Customer', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('p1', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});
  `);

  // 2. Insert inbound message & marker
  d1.sqlite.exec(`
    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('wamid_001', '919876543210', 'inbound', 'text', 'Please send 2 Triphala Churna', 'received', ${now});

    INSERT INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('wamid_001', '919876543210', 0, ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['wamid_001'] }],
    issues: []
  });

  try {
    // 3. Process batch via OrderProcessor
    const batchKey = 'batch_919876543210_test_stable_hash';
    const res = await OrderProcessor.processBatch(d1, env, batchKey, '919876543210', ['wamid_001']);

    assert.equal(res.success, true);
    assert.equal(res.status, 'placed');
    assert.ok(res.orderId);

    // 4. Verify SQLite table rows exist with real constraints
    const orderRow = d1.sqlite.prepare('SELECT * FROM orders WHERE id = ?').get(res.orderId);
    assert.ok(orderRow);
    assert.equal(orderRow.status, 'placed');
    assert.equal(orderRow.batch_key, batchKey);
    // 240.00 MRP inclusive of 5% tax -> subtotal 228.57, tax 11.43, total 240.00
    assert.equal(orderRow.subtotal_paise, 22857);
    assert.equal(orderRow.tax_paise, 1143);
    assert.equal(orderRow.total_paise, 24000);

    // Verify order_items
    const items = d1.sqlite.prepare('SELECT * FROM order_items WHERE order_id = ?').all(res.orderId);
    assert.equal(items.length, 1);
    assert.equal(items[0].sku, 'AYU-TRI-001');
    assert.equal(items[0].quantity, 2);

    // Verify private_bills stores ONLY token_hash
    const bill = d1.sqlite.prepare('SELECT * FROM private_bills WHERE order_id = ?').get(res.orderId);
    assert.ok(bill);
    const expectedToken = await deriveBillToken(env.AUTH_SECRET, res.orderId, 1);
    const expectedHash = await sha256Hex(expectedToken);
    assert.equal(bill.token_hash, expectedHash);

    // Verify outbox confirmation message
    const outbox = d1.sqlite.prepare('SELECT * FROM outbox WHERE customer_wa_id = ?').all('919876543210');
    assert.equal(outbox.length, 1);
    const outboxPayload = JSON.parse(outbox[0].payload_json);
    assert.ok(outboxPayload.text.includes('DEMO ORDER CONFIRMED'));
    assert.ok(outboxPayload.text.includes('https://whatsapp-cloudflare-dashboard.sanpro.workers.dev/bill/'));

    // 5. Test Idempotency: Running again with same batchKey returns existing order without duplicate rows
    const resIdempotent = await OrderProcessor.processBatch(d1, env, batchKey, '919876543210', ['wamid_001']);
    assert.equal(resIdempotent.success, true);
    assert.equal(resIdempotent.orderId, res.orderId);
    const orderCount = d1.sqlite.prepare('SELECT count(*) as count FROM orders').get();
    assert.equal(orderCount.count, 1);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Real DO Lifecycle: Fast completion skips ACK and updates terminal marker', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_2', '919876543211', '+919876543211', 'Customer Two', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('p2', 'AYU-ASH-002', 'Ashwagandha Tablets', 'Ashwagandha Vati', 'classical_medicine', '3004 90 11', 0.05, 200.0, '60 tabs', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('wamid_002', '919876543211', 'inbound', 'text', 'Order 1 Ashwagandha', 'received', ${now});

    INSERT INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('wamid_002', '919876543211', 0, ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const mockStorage = createMockDOStorage();
  const mockState = {
    storage: mockStorage
  };

  const doInstance = new CustomerOrdersDO(mockState, env);

  // Notify incoming message
  await doInstance.handleIncomingMessage('wamid_002', now, '919876543211');

  const alarmTime = await mockStorage.getAlarm();
  assert.ok(alarmTime > Date.now());

  const origExtract = AIGatewayService.extract;
  let ackDispatchedBeforeModel = false;

  AIGatewayService.extract = async () => {
    // Check if neutral ACK was already enqueued in Outbox before model execution
    const outboxRows = d1.sqlite.prepare("SELECT * FROM outbox WHERE payload_json LIKE '%Your messages are being processed.%'").all();
    if (outboxRows.length === 1) {
      ackDispatchedBeforeModel = true;
    }
    return {
      intent: 'order',
      items: [{ rawName: 'Ashwagandha Tablets', quantity: 1, sourceMessageIds: ['wamid_002'] }],
      issues: []
    };
  };

  try {
    await doInstance.alarm();

    assert.equal(ackDispatchedBeforeModel, false);
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE payload_json LIKE '%Your messages are being processed.%'").get().n, 0);

    const marker = d1.sqlite.prepare("SELECT processed FROM inbound_markers WHERE message_id = 'wamid_002'").get();
    assert.equal(marker.processed, 1);

    const order = d1.sqlite.prepare("SELECT status FROM orders WHERE customer_wa_id = '919876543211'").get();
    assert.equal(order.status, 'placed');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Real DO Concurrency: Incoming message arriving DURING active AI extraction re-arms alarm', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_3', '919876543212', '+919876543212', 'Customer Three', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('p3', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('wamid_003_first', '919876543212', 'inbound', 'text', 'Send 1 Triphala', 'received', ${now}),
           ('wamid_003_second', '919876543212', 'inbound', 'text', 'Also send another bottle', 'received', ${now + 1});

    INSERT INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('wamid_003_first', '919876543212', 0, ${now}),
           ('wamid_003_second', '919876543212', 0, ${now + 1});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Notify first message
  await doInstance.handleIncomingMessage('wamid_003_first', now, '919876543212');

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => {
    // SIMULATE: Customer sends another message while AI extraction is executing!
    await doInstance.handleIncomingMessage('wamid_003_second', now + 1, '919876543212');
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: ['wamid_003_first'] }],
      issues: []
    };
  };

  try {
    await doInstance.alarm();

    // Verify first batch placed
    const order1 = d1.sqlite.prepare("SELECT id FROM orders WHERE customer_wa_id = '919876543212'").get();
    assert.ok(order1);

    // Verify alarm was RE-ARMED for the second message!
    const rearmedAlarm = await mockStorage.getAlarm();
    assert.ok(rearmedAlarm > Date.now());

    // Verify second message state remains stored in batch_state
    const pendingState = await mockStorage.get('batch_state');
    assert.ok(pendingState);
    assert.deepEqual(pendingState.messageIds, ['wamid_003_second']);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Real D1 Integration: Two-batch clarification followup resolves existing order to placed with same ID', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_4', '919876543213', '+919876543213', 'Customer Four', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('p4', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('wamid_clar_1', '919876543213', 'inbound', 'text', 'Order Triphala', 'received', ${now}),
           ('wamid_clar_2', '919876543213', 'inbound', 'text', '2 packs please', 'received', ${now + 5});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const origExtract = AIGatewayService.extract;

  try {
    // 1. Batch A: Missing quantity -> triggers clarification_needed
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, productIdentityUnknown: true, sourceMessageIds: ['wamid_clar_1'] }],
      issues: []
    });

    const resA = await OrderProcessor.processBatch(d1, env, 'batch_clar_A', '919876543213', ['wamid_clar_1']);
    assert.equal(resA.status, 'clarification_needed');
    const clarOrderId = resA.orderId;
    assert.ok(clarOrderId);

    // Verify order was inserted with clarification_needed
    const orderA = d1.sqlite.prepare('SELECT status, revision FROM orders WHERE id = ?').get(clarOrderId);
    assert.equal(orderA.status, 'clarification_needed');
    assert.equal(orderA.revision, 1);

    // 2. Batch B: Customer answers "2 packs please" -> resolves the SAME order to placed
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['wamid_clar_2'] }],
      issues: []
    });

    const resB = await OrderProcessor.processBatch(d1, env, 'batch_clar_B', '919876543213', ['wamid_clar_2']);
    assert.equal(resB.status, 'placed');
    assert.equal(resB.orderId, clarOrderId); // Reused the SAME order ID!

    // Verify order updated in-place to placed, revision incremented, no abandoned clarification orders
    const orderB = d1.sqlite.prepare('SELECT status, revision, total_paise FROM orders WHERE id = ?').get(clarOrderId);
    assert.equal(orderB.status, 'placed');
    assert.equal(orderB.revision, 2);
    assert.equal(orderB.total_paise, 24000); // 2 * 120.00 = 240.00 MRP

    // Verify total count of orders for this customer is exactly 1 (no duplicate/abandoned order rows)
    const countRow = d1.sqlite.prepare("SELECT count(*) as cnt FROM orders WHERE customer_wa_id = '919876543213'").get();
    assert.equal(countRow.cnt, 1);

    // Verify order_messages contains both messages
    const joinedMsgs = d1.sqlite.prepare('SELECT message_id FROM order_messages WHERE order_id = ?').all(clarOrderId);
    assert.equal(joinedMsgs.length, 2);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Real D1 Integration: Missing media returns media_pending, never creating partial order', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_5', '919876543214', '+919876543214', 'Customer Five', ${now}, ${now + 86400}, 1, ${now}, ${now});

    -- Image message arriving with no media_r2_key yet (download in progress) and age < 20s
    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('wamid_pending_media', '919876543214', 'inbound', 'image', 'Prescription for medicine', 'received', ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const res = await OrderProcessor.processBatch(d1, env, 'batch_pending_media', '919876543214', ['wamid_pending_media']);

  // Must return non-terminal media_pending
  assert.equal(res.success, false);
  assert.equal(res.status, 'media_pending');

  // Verify NO order was created
  const orderCount = d1.sqlite.prepare("SELECT count(*) as cnt FROM orders WHERE customer_wa_id = '919876543214'").get();
  assert.equal(orderCount.cnt, 0);
});
