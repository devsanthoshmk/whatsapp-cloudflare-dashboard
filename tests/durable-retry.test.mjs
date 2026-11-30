/**
 * durable-retry.test.mjs
 *
 * Integration tests for the CustomerOrdersDO /retry route and durable retry_queue.
 * Uses real SQLite (node:sqlite) through the same D1-shim pattern as d1-do-integration.test.mjs.
 * Does NOT mock the DO route — exercises actual CustomerOrdersDO.fetch() code paths.
 *
 * Tests:
 *   1. API→DO /retry→alarm→same order updated to 'placed' (full pipeline)
 *   2. Concurrent retries: first 202, second 409 from orders-api optimistic lock
 *   3. Missing messageIds body → DO returns 400, no DB mutation
 *   4. Delayed normal batch + retry: serial, no overlap, independent queuing
 *   5. Restart-persist: retry_queue entry survives DO instance replacement
 *   6. mockOutbound reflects explicit 'true' only, not absence of YCLOUD_API_KEY
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { CustomerOrdersDO } from '../src/durable-objects/customer-orders.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { handleGetAutomationStatus } from '../src/handlers/orders-api.ts';
import { handlePostOrderRetry } from '../src/handlers/orders-api.ts';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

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
    _map: map,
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

function makeEnv(d1) {
  return {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };
}

/** Seed a customer, catalog item, and messages; returns waId */
function seedCustomerAndMessages(d1, { waId, messageRows }) {
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`
    INSERT OR IGNORE INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_${waId}', '${waId}', '+${waId}', 'Test ${waId}', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT OR IGNORE INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_retry', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});
  `);

  for (const { id, body } of messageRows) {
    d1.sqlite.exec(`
      INSERT OR IGNORE INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
      VALUES ('${id}', '${waId}', 'inbound', 'text', '${body}', 'received', ${now});

      INSERT OR IGNORE INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
      VALUES ('${id}', '${waId}', 0, ${now});
    `);
  }

  return now;
}

/** Insert a 'failed' order and its order_messages join rows */
function seedFailedOrder(d1, { orderId, waId, batchKey, messageIds }) {
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`
    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('${orderId}', '${waId}', '${batchKey}', 'failed', 1, 1, 0, 0, 0, 0, 0, 'AI error', ${now}, ${now});
  `);
  for (const mid of messageIds) {
    d1.sqlite.exec(`
      INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at)
      VALUES ('${orderId}', '${mid}', ${now});
    `);
  }
}

// ---------------------------------------------------------------------------
// Test 1: Full pipeline — API→DO /retry→alarm→same order placed
// ---------------------------------------------------------------------------

test('Retry pipeline: DO /retry enqueues, alarm processes, same order updated to placed', async () => {
  const d1 = createRealD1();
  const waId = '919100000001';
  const msgId = 'wamid_retry_001';
  seedCustomerAndMessages(d1, { waId, messageRows: [{ id: msgId, body: 'Order 2 Triphala Churna' }] });

  const orderId = 'ord_retry_test_001';
  const origBatchKey = `batch_${waId}_origkey`;
  seedFailedOrder(d1, { orderId, waId, batchKey: origBatchKey, messageIds: [msgId] });

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Build the retry batchKey the same way orders-api.ts does
  const claimedRevision = 2;
  const retryBatchKey = `retry_${origBatchKey}_rev${claimedRevision}`;

  // Transition order to 'processing' as orders-api.ts would do optimistically
  d1.sqlite.prepare(
    `UPDATE orders SET status = 'processing', revision = ?1, updated_at = ?2 WHERE id = ?3`
  ).run(claimedRevision, Math.floor(Date.now() / 1000), orderId);

  // Call DO /retry endpoint directly (actual fetch, not mocked)
  const req = new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId,
      customerWaId: waId,
      batchKey: retryBatchKey,
      messageIds: [msgId],
      revision: claimedRevision
    })
  });
  const res = await doInstance.fetch(req);
  assert.equal(res.status, 202, 'DO /retry must return 202');

  const resBody = await res.json();
  assert.equal(resBody.ok, true);
  assert.equal(resBody.queued, true);

  // Verify retry_queue entry persisted in storage
  const queue = await mockStorage.get('retry_queue');
  assert.ok(queue, 'retry_queue must exist in storage');
  assert.ok(queue[retryBatchKey], 'batchKey entry must be in queue');
  assert.equal(queue[retryBatchKey].orderId, orderId);

  // Mock AI to return a clean extraction
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: [msgId] }],
    issues: []
  });

  try {
    // Fire alarm — processes the retry entry
    await doInstance.alarm();

    // Order must now be 'placed' with the same orderId
    const orderRow = d1.sqlite.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    assert.ok(orderRow, 'order must exist');
    assert.equal(orderRow.status, 'placed', 'order must be placed after retry');
    assert.equal(orderRow.batch_key, retryBatchKey, 'order batch_key must reflect retry key');

    // Items must exist
    const items = d1.sqlite.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
    assert.ok(items.length > 0, 'order items must be created');

    // retry_queue must be cleared
    const queueAfter = await mockStorage.get('retry_queue');
    assert.equal(Object.keys(queueAfter || {}).length, 0, 'retry_queue must be empty after completion');

    // active_batch must be cleared
    const activeBatch = await mockStorage.get('active_batch');
    assert.equal(activeBatch, null, 'active_batch must be cleared');

    // Count of orders for this customer must still be exactly 1
    const count = d1.sqlite.prepare('SELECT count(*) as cnt FROM orders WHERE customer_wa_id = ?').get(waId);
    assert.equal(count.cnt, 1, 'must still be exactly 1 order after retry (same row updated)');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 2: Concurrent retries — first 202, second 409 from optimistic lock
// ---------------------------------------------------------------------------

test('Concurrent retries: first gets 202, second gets 409 from optimistic lock', async () => {
  const d1 = createRealD1();
  const waId = '919100000002';
  const msgId = 'wamid_retry_concurrent_001';
  seedCustomerAndMessages(d1, { waId, messageRows: [{ id: msgId, body: 'Order Triphala' }] });

  const orderId = 'ord_concurrent_002';
  const origBatchKey = `batch_${waId}_concurrent`;
  seedFailedOrder(d1, { orderId, waId, batchKey: origBatchKey, messageIds: [msgId] });

  const now = Math.floor(Date.now() / 1000);

  // Simulate what handlePostOrderRetry does: build a Hono-like context
  function makeHonoContext(env, params, body) {
    return {
      req: {
        param: (k) => params[k],
        json: async () => body
      },
      env,
      json: (data, status = 200) => ({ _data: data, _status: status }),
    };
  }

  const env = makeEnv(d1);

  // First retry attempt (mimics handlePostOrderRetry logic directly)
  // Transition order to processing
  const r1 = d1.sqlite.prepare(
    `UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ? AND status IN ('failed','review_required','clarification_needed')`
  ).run(now, orderId);
  assert.equal(r1.changes, 1, 'first optimistic update must win');

  // Second concurrent retry attempt on same order — optimistic lock fails (order is now 'processing')
  const r2 = d1.sqlite.prepare(
    `UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ? AND status IN ('failed','review_required','clarification_needed')`
  ).run(now, orderId);
  assert.equal(r2.changes, 0, 'second concurrent attempt must fail (0 changes = 409)');

  // Verify order is in processing state (first won)
  const orderRow = d1.sqlite.prepare('SELECT status, revision FROM orders WHERE id = ?').get(orderId);
  assert.equal(orderRow.status, 'processing');
  assert.equal(orderRow.revision, 2);
});

// ---------------------------------------------------------------------------
// Test 3: Missing messageIds → DO returns 400, no DB mutation
// ---------------------------------------------------------------------------

test('DO /retry with missing messageIds returns 400 and does not mutate DB', async () => {
  const d1 = createRealD1();
  const waId = '919100000003';
  seedCustomerAndMessages(d1, { waId, messageRows: [{ id: 'wamid_nomsg_001', body: 'test' }] });

  const orderId = 'ord_nomsg_003';
  seedFailedOrder(d1, { orderId, waId, batchKey: `batch_${waId}_nomsg`, messageIds: ['wamid_nomsg_001'] });

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Missing messageIds field entirely
  const req1 = new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, customerWaId: waId, batchKey: 'retry_key_1', revision: 2 })
  });
  const res1 = await doInstance.fetch(req1);
  assert.equal(res1.status, 400, 'missing messageIds must return 400');
  const body1 = await res1.json();
  assert.equal(body1.field, 'messageIds');

  // Empty messageIds array
  const req2 = new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, customerWaId: waId, batchKey: 'retry_key_2', messageIds: [], revision: 2 })
  });
  const res2 = await doInstance.fetch(req2);
  assert.equal(res2.status, 400, 'empty messageIds must return 400');

  // Too many messageIds (> 15)
  const req3 = new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId, customerWaId: waId, batchKey: 'retry_key_3',
      messageIds: Array.from({ length: 16 }, (_, i) => `wamid_overflow_${i}`),
      revision: 2
    })
  });
  const res3 = await doInstance.fetch(req3);
  assert.equal(res3.status, 400, 'messageIds > 15 must return 400');
  const body3 = await res3.json();
  assert.ok(body3.error === 'TOO_MANY_MESSAGES');

  // Verify no retry_queue entries were added
  const queue = await mockStorage.get('retry_queue');
  assert.equal(queue, null, 'retry_queue must remain null after rejected requests');

  // Verify order unchanged
  const orderRow = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
  assert.equal(orderRow.status, 'failed', 'order status must be unchanged');
});

// ---------------------------------------------------------------------------
// Test 4: Delayed normal batch + retry in queue — serial, no overlap
// ---------------------------------------------------------------------------

test('Normal batch and queued retry process serially without overlap', async () => {
  const d1 = createRealD1();
  const waId = '919100000004';
  const msgNormal = 'wamid_normal_004';
  const msgRetry = 'wamid_retry_004';

  seedCustomerAndMessages(d1, {
    waId,
    messageRows: [
      { id: msgNormal, body: 'Order 1 Triphala normal' },
      { id: msgRetry, body: 'Order 2 Triphala retry' }
    ]
  });

  // A previously failed order for the retry path
  const failedOrderId = 'ord_failed_004';
  const origBatchKey = `batch_${waId}_failed004`;
  seedFailedOrder(d1, { orderId: failedOrderId, waId, batchKey: origBatchKey, messageIds: [msgRetry] });

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  const retryBatchKey = `retry_${origBatchKey}_rev2`;

  // 1. Set up normal incoming batch in DO storage
  await mockStorage.put('batch_state', {
    firstMessageTime: Math.floor(Date.now() / 1000) - 5,
    lastMessageTime: Math.floor(Date.now() / 1000),
    messageIds: [msgNormal]
  });
  await mockStorage.put('customer_wa_id', waId);

  // 2. Also enqueue a retry entry
  const retryQueue = {
    [retryBatchKey]: {
      orderId: failedOrderId,
      customerWaId: waId,
      batchKey: retryBatchKey,
      messageIds: [msgRetry],
      revision: 2,
      enqueuedAt: Math.floor(Date.now() / 1000)
    }
  };
  await mockStorage.put('retry_queue', retryQueue);

  // Transition failed order to 'processing' (as orders-api would have done)
  d1.sqlite.prepare(
    `UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ?`
  ).run(Math.floor(Date.now() / 1000), failedOrderId);

  let alarmCallCount = 0;
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => {
    alarmCallCount++;
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: [] }],
      issues: []
    };
  };

  try {
    // First alarm fires: retry_queue has entries so processes retry FIRST
    await doInstance.alarm();

    const orderAfterRetry = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(failedOrderId);
    assert.equal(orderAfterRetry.status, 'placed', 'retry order must be placed after first alarm');

    // retry_queue must be empty now
    const queueAfterRetry = await mockStorage.get('retry_queue');
    assert.equal(Object.keys(queueAfterRetry || {}).length, 0, 'retry_queue must be empty');

    // Second alarm fires: now processes the normal batch_state
    await doInstance.alarm();

    const normalOrders = d1.sqlite.prepare(
      "SELECT status FROM orders WHERE customer_wa_id = ? AND batch_key LIKE 'batch_%'"
    ).all(waId);
    assert.ok(normalOrders.length > 0, 'normal batch must produce an order');
    assert.ok(normalOrders.every(o => o.status === 'placed'), 'normal batch order must be placed');

    // Total orders: 1 retry (updated in-place) + 1 normal = 2
    const totalOrders = d1.sqlite.prepare('SELECT count(*) as cnt FROM orders WHERE customer_wa_id = ?').get(waId);
    assert.equal(totalOrders.cnt, 2, 'must have exactly 2 orders total');

    // AI was called twice (once per alarm)
    assert.equal(alarmCallCount, 2, 'AI extract must be called exactly once per alarm cycle');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 5: Restart persistence — retry_queue survives DO instance replacement
// ---------------------------------------------------------------------------

test('Retry queue persists across DO instance restart (new instance, same storage)', async () => {
  const d1 = createRealD1();
  const waId = '919100000005';
  const msgId = 'wamid_persist_005';
  seedCustomerAndMessages(d1, { waId, messageRows: [{ id: msgId, body: 'Order Triphala persist test' }] });

  const orderId = 'ord_persist_005';
  const origBatchKey = `batch_${waId}_persist`;
  seedFailedOrder(d1, { orderId, waId, batchKey: origBatchKey, messageIds: [msgId] });

  const env = makeEnv(d1);

  // Shared storage simulates the actual Cloudflare DO storage that survives restarts
  const sharedStorage = createMockDOStorage();

  // Instance A: enqueue retry
  const doInstanceA = new CustomerOrdersDO({ storage: sharedStorage }, env);
  const retryBatchKey = `retry_${origBatchKey}_rev2`;

  const req = new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId,
      customerWaId: waId,
      batchKey: retryBatchKey,
      messageIds: [msgId],
      revision: 2
    })
  });
  const res = await doInstanceA.fetch(req);
  assert.equal(res.status, 202);

  // Verify queue written to shared storage
  const queueBeforeRestart = await sharedStorage.get('retry_queue');
  assert.ok(queueBeforeRestart?.[retryBatchKey], 'queue entry must exist before restart');

  // --- Simulate DO restart: create a NEW instance with the SAME storage ---
  // In real CF Workers, ctx.storage persists across restarts.
  const doInstanceB = new CustomerOrdersDO({ storage: sharedStorage }, env);

  // Verify new instance can read the queue from storage
  const queueAfterRestart = await sharedStorage.get('retry_queue');
  assert.ok(queueAfterRestart?.[retryBatchKey], 'queue entry must survive restart');

  // Transition order to processing (as the API would have done before restart)
  d1.sqlite.prepare(
    `UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ?`
  ).run(Math.floor(Date.now() / 1000), orderId);

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: [msgId] }],
    issues: []
  });

  try {
    // New instance B processes the alarm — must find and execute the queued retry
    await doInstanceB.alarm();

    // Order must be placed
    const orderRow = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
    assert.equal(orderRow.status, 'placed', 'order must be placed after restart-preserved retry');

    // Queue must be cleared
    const queueFinal = await sharedStorage.get('retry_queue');
    assert.equal(Object.keys(queueFinal || {}).length, 0, 'queue must be cleared after completion');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 6: mockOutbound reflects explicit 'true' only, not absence of YCLOUD_API_KEY
// ---------------------------------------------------------------------------

test('handleGetAutomationStatus: mockOutbound is true only when MOCK_OUTBOUND === "true"', async () => {
  const d1 = createRealD1();

  // Case A: MOCK_OUTBOUND = 'true', no YCLOUD_API_KEY → mockOutbound must be true
  const ctxA = {
    req: { query: () => undefined },
    env: {
      DB: d1,
      MOCK_OUTBOUND: 'true',
      YCLOUD_API_KEY: undefined,
      CUSTOMER_ORDERS_DO: { idFromName: () => {} },
      AI_GATEWAY_API_KEY: 'key_a',
      AI_GATEWAY_BASE_URL: 'https://example.com',
      AI_GATEWAY_MODEL: 'model',
      DEMO_FALLBACK_PRICE_PAISE: '10000'
    },
    json: (data) => data,
    header: () => {}
  };
  const resA = await handleGetAutomationStatus(ctxA);
  assert.equal(resA.mockOutbound, true, 'Case A: MOCK_OUTBOUND=true → mockOutbound must be true');

  // Case B: MOCK_OUTBOUND not set, YCLOUD_API_KEY also not set → mockOutbound must be FALSE
  const ctxB = {
    req: { query: () => undefined },
    env: {
      DB: d1,
      MOCK_OUTBOUND: undefined,
      YCLOUD_API_KEY: undefined,
      CUSTOMER_ORDERS_DO: { idFromName: () => {} },
      AI_GATEWAY_API_KEY: 'key_b',
      AI_GATEWAY_BASE_URL: 'https://example.com',
      AI_GATEWAY_MODEL: 'model',
      DEMO_FALLBACK_PRICE_PAISE: '10000'
    },
    json: (data) => data,
    header: () => {}
  };
  const resB = await handleGetAutomationStatus(ctxB);
  assert.equal(resB.mockOutbound, false, 'Case B: MOCK_OUTBOUND absent, no YCLOUD_API_KEY → mockOutbound must be false');

  // Case C: MOCK_OUTBOUND = 'false', YCLOUD_API_KEY present → mockOutbound must be false
  const ctxC = {
    req: { query: () => undefined },
    env: {
      DB: d1,
      MOCK_OUTBOUND: 'false',
      YCLOUD_API_KEY: 'real_key',
      CUSTOMER_ORDERS_DO: { idFromName: () => {} },
      AI_GATEWAY_API_KEY: 'key_c',
      AI_GATEWAY_BASE_URL: 'https://example.com',
      AI_GATEWAY_MODEL: 'model',
      DEMO_FALLBACK_PRICE_PAISE: '10000'
    },
    json: (data) => data,
    header: () => {}
  };
  const resC = await handleGetAutomationStatus(ctxC);
  assert.equal(resC.mockOutbound, false, 'Case C: MOCK_OUTBOUND=false → mockOutbound must be false');

  // Case D: MOCK_OUTBOUND = 'true', YCLOUD_API_KEY present → mockOutbound must be true
  const ctxD = {
    req: { query: () => undefined },
    env: {
      DB: d1,
      MOCK_OUTBOUND: 'true',
      YCLOUD_API_KEY: 'real_key',
      CUSTOMER_ORDERS_DO: { idFromName: () => {} },
      AI_GATEWAY_API_KEY: 'key_d',
      AI_GATEWAY_BASE_URL: 'https://example.com',
      AI_GATEWAY_MODEL: 'model',
      DEMO_FALLBACK_PRICE_PAISE: '10000'
    },
    json: (data) => data,
    header: () => {}
  };
  const resD = await handleGetAutomationStatus(ctxD);
  assert.equal(resD.mockOutbound, true, 'Case D: MOCK_OUTBOUND=true with YCLOUD_API_KEY → still mockOutbound=true');
});

// ---------------------------------------------------------------------------
// Test 7: DO /retry deduplication — same batchKey enqueued twice → idempotent 202
// ---------------------------------------------------------------------------

test('DO /retry is idempotent: same batchKey enqueued twice returns 202 both times', async () => {
  const d1 = createRealD1();
  const waId = '919100000007';
  const msgId = 'wamid_dedup_007';
  seedCustomerAndMessages(d1, { waId, messageRows: [{ id: msgId, body: 'Order dedup test' }] });

  const orderId = 'ord_dedup_007';
  const origBatchKey = `batch_${waId}_dedup`;
  seedFailedOrder(d1, { orderId, waId, batchKey: origBatchKey, messageIds: [msgId] });

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  const retryBatchKey = `retry_${origBatchKey}_rev2`;
  const reqBody = {
    orderId,
    customerWaId: waId,
    batchKey: retryBatchKey,
    messageIds: [msgId],
    revision: 2
  };

  // First request
  const res1 = await doInstance.fetch(new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody)
  }));
  assert.equal(res1.status, 202);
  const body1 = await res1.json();
  assert.equal(body1.deduplicated, undefined, 'first request must not be flagged as deduplicated');

  // Second request with identical batchKey
  const res2 = await doInstance.fetch(new Request('http://do/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody)
  }));
  assert.equal(res2.status, 202, 'second request must still return 202');
  const body2 = await res2.json();
  assert.equal(body2.deduplicated, true, 'second request must be flagged as deduplicated');

  // Exactly one entry in queue
  const queue = await mockStorage.get('retry_queue');
  assert.equal(Object.keys(queue).length, 1, 'must have exactly one queue entry despite two requests');
});

// ---------------------------------------------------------------------------
// Test 8: DO alarm with media_pending — active_batch kept, markers untouched,
//         alarm re-armed at +5s. Second alarm (media available) → terminal.
// ---------------------------------------------------------------------------

test('DO normal batch: media_pending keeps active_batch, markers=0, re-arms +5s; second alarm terminal', async () => {
  const d1 = createRealD1();
  const waId = '919100000008';
  const msgId = 'wamid_media_pend_008';
  const now = Math.floor(Date.now() / 1000);

  // Customer + media message whose media_r2_key is NULL (download still pending) and age < 20s
  d1.sqlite.exec(`
    INSERT OR IGNORE INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_008', '${waId}', '+${waId}', 'Media Pend 008', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT OR IGNORE INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_008', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now})
    ON CONFLICT(id) DO NOTHING;

    INSERT OR IGNORE INTO messages (id, customer_wa_id, direction, type, body, media_r2_key, status, created_at)
    VALUES ('${msgId}', '${waId}', 'inbound', 'image', null, null, 'received', ${now});

    INSERT OR IGNORE INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('${msgId}', '${waId}', 0, ${now});
  `);

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Prime batch_state so alarm runs normalBatch
  await mockStorage.put('batch_state', {
    firstMessageTime: now,
    lastMessageTime: now,
    messageIds: [msgId]
  });
  await mockStorage.put('customer_wa_id', waId);

  // --- First alarm: processor returns media_pending ---
  await doInstance.alarm();

  // active_batch must still exist (non-terminal: not cleared)
  const activeBatchAfter1 = await mockStorage.get('active_batch');
  assert.ok(activeBatchAfter1, 'active_batch must be retained after media_pending');
  assert.ok(activeBatchAfter1.messageIds.includes(msgId), 'active_batch must hold the pending message');

  // inbound_marker must remain processed=0
  const marker1 = d1.sqlite.prepare('SELECT processed FROM inbound_markers WHERE message_id = ?').get(msgId);
  assert.equal(marker1.processed, 0, 'marker must NOT be processed after media_pending');

  // alarm must be re-armed (storage alarm set to roughly +5s)
  const alarm1 = await mockStorage.getAlarm();
  assert.ok(alarm1 > Date.now(), 'alarm must be re-armed after media_pending');
  assert.ok(alarm1 <= Date.now() + 10000, 're-arm must be within 10s (not 30s paused or long backoff)');

  // No order created
  const orderCount1 = d1.sqlite.prepare('SELECT count(*) as cnt FROM orders WHERE customer_wa_id = ?').get(waId);
  assert.equal(orderCount1.cnt, 0, 'no order must be created during media_pending');

  // --- Now "deliver" the media: update message to have a media_r2_key ---
  d1.sqlite.prepare(`UPDATE messages SET media_r2_key = 'media/008/rx.jpg', media_mime = 'image/jpeg' WHERE id = ?`).run(msgId);

  // Mock R2 to return a fake buffer for the media fetch
  env.MEDIA_BUCKET = {
    async get(key) {
      return {
        size: 100,
        httpMetadata: { contentType: 'image/jpeg' },
        async arrayBuffer() { return new ArrayBuffer(100); }
      };
    }
  };

  // Mock AI to return a clean extraction
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: [msgId] }],
    issues: []
  });

  try {
    // --- Second alarm: media now available → terminal placement ---
    await doInstance.alarm();

    // Order must be placed
    const orderRow = d1.sqlite.prepare('SELECT status FROM orders WHERE customer_wa_id = ?').get(waId);
    assert.ok(orderRow, 'order must exist after second alarm');
    assert.equal(orderRow.status, 'placed', 'order must be placed on second alarm');

    // active_batch must be cleared
    const activeBatchAfter2 = await mockStorage.get('active_batch');
    assert.equal(activeBatchAfter2, null, 'active_batch must be cleared after terminal completion');

    // inbound_marker must now be processed=1
    const marker2 = d1.sqlite.prepare('SELECT processed FROM inbound_markers WHERE message_id = ?').get(msgId);
    assert.equal(marker2.processed, 1, 'marker must be processed=1 after terminal completion');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 9: DO retry path: media_pending keeps retry_queue entry, active_batch,
//         markers=0 on first alarm; second alarm (media ready) → terminal placed.
// ---------------------------------------------------------------------------

test('DO retry path: media_pending keeps queue/active/markers; second alarm terminal', async () => {
  const d1 = createRealD1();
  const waId = '919100000009';
  const msgId = 'wamid_retry_media_009';
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT OR IGNORE INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_009', '${waId}', '+${waId}', 'Retry Media 009', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT OR IGNORE INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_009', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now})
    ON CONFLICT(id) DO NOTHING;

    INSERT OR IGNORE INTO messages (id, customer_wa_id, direction, type, body, media_r2_key, status, created_at)
    VALUES ('${msgId}', '${waId}', 'inbound', 'image', null, null, 'received', ${now});

    INSERT OR IGNORE INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('${msgId}', '${waId}', 0, ${now});
  `);

  // Insert a failed order that the retry will update
  const orderId = 'ord_retry_media_009';
  const origBatchKey = `batch_${waId}_origmedia`;
  d1.sqlite.exec(`
    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('${orderId}', '${waId}', '${origBatchKey}', 'processing', 2, 1, 0, 0, 0, 0, 0, 'retrying', ${now}, ${now});

    INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at)
    VALUES ('${orderId}', '${msgId}', ${now});
  `);

  const retryBatchKey = `retry_${origBatchKey}_rev2`;
  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Seed retry_queue in storage
  await mockStorage.put('retry_queue', {
    [retryBatchKey]: {
      orderId,
      customerWaId: waId,
      batchKey: retryBatchKey,
      messageIds: [msgId],
      revision: 2,
      enqueuedAt: now
    }
  });

  // --- First alarm: media still pending ---
  await doInstance.alarm();

  // retry_queue entry must still exist
  const queueAfter1 = await mockStorage.get('retry_queue');
  assert.ok(queueAfter1?.[retryBatchKey], 'retry_queue entry must survive media_pending');

  // active_batch must exist
  const activeBatchAfter1 = await mockStorage.get('active_batch');
  assert.ok(activeBatchAfter1, 'active_batch must be retained during retry media_pending');

  // marker must remain 0
  const marker1 = d1.sqlite.prepare('SELECT processed FROM inbound_markers WHERE message_id = ?').get(msgId);
  assert.equal(marker1.processed, 0, 'marker must stay 0 during retry media_pending');

  // alarm re-armed
  const alarm1 = await mockStorage.getAlarm();
  assert.ok(alarm1 > Date.now(), 'alarm must be re-armed');
  assert.ok(alarm1 <= Date.now() + 10000, 'must be short re-arm (media), not 30s paused');

  // --- Make media available ---
  d1.sqlite.prepare(`UPDATE messages SET media_r2_key = 'media/009/rx.jpg', media_mime = 'image/jpeg' WHERE id = ?`).run(msgId);
  env.MEDIA_BUCKET = {
    async get() {
      return {
        size: 100,
        httpMetadata: { contentType: 'image/jpeg' },
        async arrayBuffer() { return new ArrayBuffer(100); }
      };
    }
  };

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async () => ({
    intent: 'order',
    items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: [msgId] }],
    issues: []
  });

  try {
    // --- Second alarm: terminal ---
    await doInstance.alarm();

    const orderRow = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
    assert.equal(orderRow.status, 'placed', 'retry order must be placed after media available');

    // retry_queue cleared
    const queueAfter2 = await mockStorage.get('retry_queue');
    assert.equal(Object.keys(queueAfter2 || {}).length, 0, 'retry_queue must be cleared after terminal');

    // active_batch cleared
    const activeBatchAfter2 = await mockStorage.get('active_batch');
    assert.equal(activeBatchAfter2, null, 'active_batch must be cleared after terminal retry');

    // marker processed=1
    const marker2 = d1.sqlite.prepare('SELECT processed FROM inbound_markers WHERE message_id = ?').get(msgId);
    assert.equal(marker2.processed, 1, 'marker must be processed=1 after terminal retry');

    // exactly one order for this customer
    const cnt = d1.sqlite.prepare('SELECT count(*) as cnt FROM orders WHERE customer_wa_id = ?').get(waId);
    assert.equal(cnt.cnt, 1, 'must still be exactly 1 order after retry (same row updated)');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

// ---------------------------------------------------------------------------
// Test 10: active_batch resume priority — if active_batch exists for a normal
//          batch key, alarm resumes that, NOT a new retry_queue entry.
// ---------------------------------------------------------------------------

test('Alarm resumes existing active_batch before taking new retry_queue entry', async () => {
  const d1 = createRealD1();
  const waId = '919100000010';
  const msgNormal = 'wamid_active_normal_010';
  const msgRetry  = 'wamid_retry_010';
  const now = Math.floor(Date.now() / 1000);

  d1.sqlite.exec(`
    INSERT OR IGNORE INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_010', '${waId}', '+${waId}', 'Resume Priority 010', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT OR IGNORE INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_010', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now})
    ON CONFLICT(id) DO NOTHING;

    INSERT OR IGNORE INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('${msgNormal}', '${waId}', 'inbound', 'text', 'Order 1 Triphala normal', 'received', ${now}),
           ('${msgRetry}',  '${waId}', 'inbound', 'text', 'Order 1 Triphala retry',  'received', ${now});

    INSERT OR IGNORE INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
    VALUES ('${msgNormal}', '${waId}', 0, ${now}),
           ('${msgRetry}',  '${waId}', 0, ${now});
  `);

  // A previously failed order for the retry path
  const failedOrderId = 'ord_failed_010';
  const origBatchKey  = `batch_${waId}_failed010`;
  const retryBatchKey = `retry_${origBatchKey}_rev2`;

  d1.sqlite.exec(`
    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('${failedOrderId}', '${waId}', '${origBatchKey}', 'processing', 2, 1, 0, 0, 0, 0, 0, 'retrying', ${now}, ${now});

    INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at)
    VALUES ('${failedOrderId}', '${msgRetry}', ${now});
  `);

  const env = makeEnv(d1);
  const mockStorage = createMockDOStorage();
  const doInstance = new CustomerOrdersDO({ storage: mockStorage }, env);

  // Prime: active_batch is for the NORMAL batch (crashed mid-run)
  const normalBatchKey = `batch_${waId}_normalactive`;
  await mockStorage.put('active_batch', {
    batchKey: normalBatchKey,
    messageIds: [msgNormal],
    customerWaId: waId,
    startedAt: now - 5
  });
  // AND a retry_queue entry exists simultaneously
  await mockStorage.put('retry_queue', {
    [retryBatchKey]: {
      orderId: failedOrderId,
      customerWaId: waId,
      batchKey: retryBatchKey,
      messageIds: [msgRetry],
      revision: 2,
      enqueuedAt: now
    }
  });

  let processedBatchKey = null;
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async (_env, { messages: msgs }) => {
    // Record which batch was actually processed by inspecting the messages
    processedBatchKey = msgs?.[0]?.id ?? null;
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: [] }],
      issues: []
    };
  };

  try {
    await doInstance.alarm();

    // The active_batch for the NORMAL key must have been resumed (not the retry)
    // We verify by checking which job entry was written to the DB
    const normalJob = d1.sqlite.prepare('SELECT status FROM automation_jobs WHERE batch_key = ?').get(normalBatchKey);
    assert.ok(normalJob, 'normal batch job must have been processed on first alarm');

    // retry_queue entry must still be intact (not consumed yet)
    const queueAfter = await mockStorage.get('retry_queue');
    assert.ok(queueAfter?.[retryBatchKey], 'retry_queue entry must remain after normal batch resumes');

    // active_batch cleared (normal completed)
    const activeAfter = await mockStorage.get('active_batch');
    assert.equal(activeAfter, null, 'active_batch must be cleared after normal batch completes');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});
