import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { OrderProcessor, deriveBillToken, sha256Hex } from '../src/services/order-processor.ts';
import { OutboxService } from '../src/services/outbox.ts';
import { handleWebhookPost } from '../src/handlers/webhook.ts';

test('draft cancellation counts unresolved item slots and persists the cancellation prompt', async t => {
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543231';
  const unreadable = 'Could not identify one of the requested items ("unreadable"). Please clarify the product name.';
  for (const [text, mixed, expected, itemCount] of [
    ['Cancel it', false, 'cancelled', 0],
    ["Don't send it", false, 'cancelled', 0],
    ['Cancel it', true, 'clarification_needed', 1],
    ['Cancel Triphala', true, 'clarification_needed', 0],
    ['Cancel both', true, 'cancelled', 0],
    ['Could you cancel everything?', true, 'cancelled', 0]
  ]) {
    const d1 = createRealD1();
    t.after(() => d1.sqlite.close());
    d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
      VALUES ('customer', ?, ?, ?, ?, ?, ?)`).run(waId, waId, now, now + 3600, now, now);
    d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, notes, created_at, updated_at)
      VALUES ('draft', ?, 'original', 'clarification_needed', ?, ?, ?)`).run(waId, unreadable, now, now);
    if (mixed) {
      d1.sqlite.prepare(`INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise,
        tax_paise, total_paise, price_source, gst_rate, created_at)
        VALUES ('named', 'draft', 'Triphala', 'Triphala', 1, 10000, 0, 10000, 'demo_estimate', 0, ?)`).run(now);
    }
    d1.sqlite.prepare(`INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
      VALUES ('in', ?, 'inbound', 'text', ?, 'received', ?)`).run(waId, text, now);
    const result = await OrderProcessor.processBatch(d1, { AUTH_SECRET: 'test' }, 'reply', waId, ['in']);
    assert.equal(result.status, expected, text);
    assert.equal(result.orderId, 'draft');
    const order = d1.sqlite.prepare("SELECT status, notes FROM orders WHERE id = 'draft'").get();
    assert.equal(order.status, expected);
    assert.equal(d1.sqlite.prepare('SELECT count(*) AS n FROM order_items').get().n, itemCount);
    const payload = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox').get().payload_json);
    if (expected === 'cancelled') {
      assert.match(payload.interactive.body.text, /No order was placed/);
    } else if (text === 'Cancel it') {
      assert.match(payload.text, /Which item would you like to cancel.*cancel all/);
      assert.ok(order.notes.startsWith(payload.text));
      assert.ok(order.notes.includes(unreadable));
    } else {
      assert.equal(order.notes, unreadable);
      assert.match(payload.text, /Removed Triphala/);
      assert.ok(payload.text.includes(unreadable));
    }
  }
});

test('cited images ground short quantity replies and media-only cancellation preserves explicit text orders', async t => {
  const waId = '919876543232';
  const now = Math.floor(Date.now() / 1000);
  const model = t.mock.method(AIGatewayService, 'extract', async () => ({ intent: 'order', items: [], issues: [] }));
  for (const [text, names, expected, options = {}] of [
    ['send 2 Dolo', ['Dolo'], [], { question: /quantity/, quantity: 9, noImage: true }],
    ['I will take 2 Dolo 500 mg', ['Dolo 500 mg'], [], { question: /quantity/, quantity: 9, noImage: true }],
    ['send 2 Dolo and 3 Aloe', ['Dolo'], ['Dolo'], { question: /requested item "3 Aloe"/, noImage: true }],
    ['send 2 Dolo and 3 Aloe', ['Dolo'], ['Dolo'], { question: /requested item "3 Aloe"/, noImage: true, unreadableDraft: true }],
    ['', ['Dolo'], ['Dolo'], { question: /requested item "3 Aloe"/, imageOnly: true, caption: 'Send 2 Dolo and 3 Aloe' }],
    ['Send 2 Dolo. Send 3 Dolo instead', ['Dolo'], ['Dolo'], { noImage: true, quantity: 3 }],
    ['Send 2 Dolo. Also send 3 Dolo', ['Dolo'], ['Dolo'], { noImage: true, quantity: 5 }],
    ['Send 2 Dolo. Send another 3 Dolo', ['Dolo'], ['Dolo'], { noImage: true, quantity: 5 }],
    ['Send 2 Dolo. Also send 3 Dolo', ['Dolo'], [], { noImage: true, quantity: 3, question: /quantity/ }],
    ['Send 2 Dolo. Do not send Dolo. Also send 3 Dolo', ['Dolo'], ['Dolo'], { noImage: true, quantity: 3 }],
    ['Send 2 Dolo. Do not send Dolo. Also send 3 Dolo', ['Dolo'], [], { noImage: true, quantity: 5, question: /quantity/ }],
    ["Send 2 Dolo. Don't send it. Also send 3 Dolo", ['Dolo'], ['Dolo'], { noImage: true, quantity: 3 }],
    ["Send 2 Dolo. Don't send it. Also send 3 Dolo", ['Dolo'], [], { noImage: true, quantity: 5, question: /quantity/ }],
    ['Send 2 tablets of Dolo. Also send 3 packs of Dolo', ['Dolo'], [], { noImage: true, quantity: 5, question: /quantity/ }],
    ['Send 2 tablets of Dolo. Also send 3 packs of Dolo', ['Dolo'], [], { noImage: true, quantity: 3, question: /quantity/ }],
    ['Send 2 tabs of Dolo. Also send 3 tablets of Dolo', ['Dolo'], ['Dolo'], { noImage: true, quantity: 5 }],
    ['', ['Dolo'], [], { question: /quantity/, quantity: 9, imageOnly: true, caption: 'Please send 2 packs' }],
    ['send 2 Dolo 500 mg', ['Dolo 500 mg'], [], { question: /quantity/, quantity: 500, noImage: true }],
    ['send 2 bottles of Aloe 500 ml', ['Aloe'], [], { question: /quantity/, quantity: 9, noImage: true }],
    ['send 2 Dolo', ['Dolo'], [], { question: /quantity/, quantity: 9, noImage: true, unreadableDraft: true }],
    ['please send 2 packs', ['Triphala Churna'], ['Triphala Churna']],
    ['Dolo 500 mg', ['Dolo 500 mcg'], [], { question: /strength/ }],
    ['Dolo 500 mg', ['Dolo 500 mcg'], [], { question: /strength/, imageOnly: true }],
    ['', ['Dolo 500 mcg'], [], { question: /strength/, imageOnly: true, caption: 'Dolo 500 mg' }],
    ['please send 2 packs', ['Triphala Churna'], [], { question: /quantity/, quantity: 9, imageOnly: true }],
    ['please send 2 packs', ['Triphala Churna', 'Dolo'], [], { question: /quantity/, quantity: 9, imageOnly: true }],
    ["Do not send what's in the image, send 2 Dolo", ['Dolo'], [], { question: /quantity/, quantity: 9 }],
    ['Cancel the image', ['Triphala Churna'], [], { openDraft: true }],
    ['Do not cancel everything', [], [], { openDraft: true, noImage: true }],
    ['Do not ever cancel everything', [], [], { openDraft: true, noImage: true }],
    ['How do I cancel everything?', [], [], { openDraft: true, noImage: true }],
    ['I would rather not cancel everything', [], [], { openDraft: true, noImage: true }],
    ['I might cancel everything later', [], [], { openDraft: true, noImage: true }],
    ['Cancel everything if Aloe is out of stock', [], [], { openDraft: true, noImage: true }],
    ['Could you cancel everything if the price changes?', [], [], { openDraft: true, noImage: true }],
    ['Could you cancel everything or just Aloe?', [], [], { openDraft: true, noImage: true }],
    ['If Aloe is out of stock, cancel everything', [], [], { openDraft: true, noImage: true }],
    ['If Aloe is out of stock then cancel everything', [], [], { openDraft: true, noImage: true }],
    ['If Aloe is out of stock. Cancel everything', [], [], { openDraft: true, noImage: true }],
    ['If Aloe is out of stock\nCancel everything', [], [], { openDraft: true, noImage: true }],
    ['Unless the price stays the same, could you cancel everything?', [], [], { openDraft: true, noImage: true }],
    ["Don't send Triphala", ['Triphala Churna'], []],
    ["Do not send what's in the image, send 2 Dolo", ['Triphala Churna', 'Dolo'], ['Dolo']],
    ["Don't send anything in the photo, send 2 Dolo", ['Triphala Churna', 'Dolo'], ['Dolo']],
    ["don't send the attachment", ['Triphala Churna'], []],
    ['Cancel everything, send 2 Dolo', ['Dolo'], []]
  ]) {
    const d1 = createRealD1();
    t.after(() => d1.sqlite.close());
    d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
      VALUES ('customer', ?, ?, ?, ?, ?, ?)`).run(waId, waId, now, now + 3600, now, now);
    d1.sqlite.prepare(`INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at, media_r2_key, media_mime)
      VALUES ('img', ?, 'inbound', 'image', '', 'received', ?, 'rx', 'image/jpeg'),
             ('txt', ?, 'inbound', 'text', ?, 'received', ?, NULL, NULL)`).run(waId, now, waId, text, now);
    if (options.caption) d1.sqlite.prepare("UPDATE messages SET body = ? WHERE id = 'img'").run(options.caption);
    if (options.unreadableDraft) {
      d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, notes, created_at, updated_at)
        VALUES ('original', ?, 'original-batch', 'clarification_needed',
          'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ?, ?)`).run(waId, now, now);
    }
    if (options.openDraft) {
      d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, notes, created_at, updated_at)
        VALUES ('original', ?, 'original-batch', 'clarification_needed', 'Clarify "unreadable".', ?, ?)`).run(waId, now, now);
      d1.sqlite.prepare(`INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise,
        tax_paise, total_paise, price_source, gst_rate, created_at)
        VALUES ('named', 'original', 'Triphala', 'Triphala', 1, 10000, 0, 10000, 'demo_estimate', 0, ?)`).run(now);
    }
    model.mock.mockImplementation(async () => ({
      intent: 'order', issues: [],
      items: names.map(rawName => ({ rawName, quantity: options.quantity ?? 2, estimatedUnitPricePaise: 10000,
        sourceMessageIds: options.noImage ? ['txt'] : options.imageOnly ? ['img'] : ['img', 'txt'] }))
    }));
    const env = { AUTH_SECRET: 'test', MEDIA_BUCKET: { get: async () => ({ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }) } };
    const result = await OrderProcessor.processBatch(d1, env, 'reply', waId, options.noImage ? ['txt'] : ['img', 'txt']);
    const placed = expected.length > 0 && !options.question;
    assert.equal(result.status === 'placed', placed, text);
    const items = d1.sqlite.prepare("SELECT raw_input_name, quantity FROM order_items WHERE id <> 'named'").all();
    assert.deepEqual(items.map(item => item.raw_input_name), expected, text);
    assert.ok(items.every(item => item.quantity === (options.quantity ?? 2)));
    assert.equal(d1.sqlite.prepare("SELECT count(*) AS n FROM orders WHERE status = 'placed'").get().n, placed ? 1 : 0);
    const payload = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox').get().payload_json);
    if (placed) {
      assert.ok(payload.text.includes(expected[0]));
      if (expected[0] === 'Dolo') assert.doesNotMatch(payload.text, /Triphala/);
    } else if (options.question) {
      assert.equal(result.status, 'clarification_needed');
      assert.match(payload.text, options.question);
    } else {
      assert.equal(result.status, 'other_handled');
      if (!options.noImage) assert.match(payload.interactive.body.text, /No order was placed/);
    }
    if (options.openDraft) {
      const original = d1.sqlite.prepare("SELECT status, notes, updated_at FROM orders WHERE id = 'original'").get();
      assert.deepEqual({ ...original }, { status: 'clarification_needed', notes: 'Clarify "unreadable".', updated_at: now });
      assert.equal(d1.sqlite.prepare("SELECT quantity FROM order_items WHERE id = 'named'").get().quantity, 1);
    }
  }
});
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
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        return row || null;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...bound);
        return { results };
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
  d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('other', '919876543200', '919876543200', ?, ?, ?, ?)`).run(now, now + 3600, now, now);
  for (let i = 0; i < 12; i++) {
    await OutboxService.enqueue(d1, { dedupeKey: `backlog_${i}`, customerWaId: '919876543200',
      payload: { to: '919876543200', type: 'text', text: 'older reply' } });
  }
  d1.sqlite.prepare("UPDATE outbox SET created_at = ? WHERE customer_wa_id = '919876543200'").run(now - 100);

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
    await mockStorage.put('batch_state', { ...await mockStorage.get('batch_state'), readyAt: now * 1000 });
    await mockStorage.setAlarm(null);
    await doInstance.alarm();

    assert.equal(ackDispatchedBeforeModel, false);
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE payload_json LIKE '%Your messages are being processed.%'").get().n, 0);

    const marker = d1.sqlite.prepare("SELECT processed FROM inbound_markers WHERE message_id = 'wamid_002'").get();
    assert.equal(marker.processed, 1);

    const order = d1.sqlite.prepare("SELECT status FROM orders WHERE customer_wa_id = '919876543211'").get();
    assert.equal(order.status, 'placed');
    assert.equal(d1.sqlite.prepare("SELECT status FROM outbox WHERE customer_wa_id = '919876543211'").get().status, 'sent');
    assert.equal(d1.sqlite.prepare("SELECT count(*) AS n FROM outbox WHERE status = 'pending'").get().n, 12);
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
    await mockStorage.put('batch_state', { ...await mockStorage.get('batch_state'), readyAt: now * 1000 });
    await mockStorage.setAlarm(null);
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

test('DO schedules text at 1.5 seconds with a 4.5-second cap and accelerates for interactive replies', async t => {
  const start = 1_800_000_000_000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const storage = createMockDOStorage();
  const instance = new CustomerOrdersDO({ storage }, {});
  const notify = (messageId, interactiveReply = false) => instance.fetch(new Request('http://do/notify', {
    method: 'POST', body: JSON.stringify({ messageId, timestamp: 1, customerWaId: 'customer', interactiveReply })
  }));
  await notify('first');
  assert.equal(await storage.getAlarm(), start + 1500);
  now = start + 1200;
  await notify('second');
  assert.equal(await storage.getAlarm(), start + 2700);
  now = start + 4000;
  await notify('third');
  assert.equal(await storage.getAlarm(), start + 4500);
  await notify('tap', true);
  assert.equal(await storage.getAlarm(), now + 10);
  now += 5;
  await notify('text-after-tap');
  assert.equal(await storage.getAlarm(), start + 4010);
});

test('media completion wakes only an active batch waiting for that attachment', async t => {
  const d1 = createRealD1();
  t.after(() => d1.sqlite.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const telemetry = t.mock.method(console, 'info', () => {});
  const seconds = Math.floor(now / 1000);
  const waId = '919876543253';
  const storage = createMockDOStorage();
  const env = { DB: d1, MOCK_OUTBOUND: 'true', AUTH_SECRET: 'test-only', ALLOW_UNSIGNED_WEBHOOKS: 'true' };
  const instance = new CustomerOrdersDO({ storage }, env);
  env.CUSTOMER_ORDERS_DO = {
    idFromName: name => name,
    get: name => {
      assert.equal(name, waId);
      return { fetch: (url, init) => instance.fetch(new Request(url, init)) };
    }
  };
  let releaseDownload;
  const response = new Promise(resolve => { releaseDownload = resolve; });
  t.mock.method(globalThis, 'fetch', async () => response);
  let finished;
  await handleWebhookPost({
    env,
    req: { raw: { headers: new Headers() }, text: async () => JSON.stringify({
      type: 'whatsapp.inbound_message.received', whatsappInboundMessage: {
        wamid: 'attachment', from: waId, type: 'image', sendTime: new Date(seconds * 1000).toISOString(),
        image: { link: 'https://api.ycloud.com/v2/media/test/download', mime_type: 'image/png' }
      }
    }) },
    executionCtx: { waitUntil: promise => { finished = promise; } },
    json: value => value,
  });
  now += 1500;
  await storage.setAlarm(null);
  await instance.alarm();
  assert.equal(await storage.getAlarm(), now + 5000);
  assert.equal(telemetry.mock.callCount(), 0);
  const notify = messageId => instance.fetch(new Request('http://do/media-ready', {
    method: 'POST', body: JSON.stringify({ messageId })
  }));
  await notify('unrelated');
  assert.equal(await storage.getAlarm(), now + 5000);
  releaseDownload(new Response(null, { status: 404 }));
  await finished;
  assert.match(d1.sqlite.prepare("SELECT body FROM messages WHERE id = 'attachment'").get().body, /MEDIA_FAILURE/);
  assert.equal(await storage.getAlarm(), now + 10);
  now += 10;
  await storage.setAlarm(null);
  await instance.alarm();
  assert.equal(d1.sqlite.prepare('SELECT status FROM orders').get().status, 'review_required');
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox').get().status, 'sent');
  assert.equal(telemetry.mock.callCount(), 1);
  const [entry] = telemetry.mock.calls[0].arguments;
  const log = JSON.parse(entry);
  assert.equal(log.event, 'order_stage_latency');
  assert.equal(log.status, 'review_required');
  assert.equal(log.doWaitMs, 1500);
  assert.equal(log.mediaWaitMs, 10);
  assert.equal(log.totalMs, 1510);
  assert.equal(log.aiMs, 0);
  for (const stage of ['d1ReadMs', 'outboxDispatchMs']) assert.ok(Number.isFinite(log[stage]) && log[stage] >= 0);
  assert.ok(!entry.includes(waId));
});

test('outbox rate limits back off exponentially and permanent 4xx never send again', async t => {
  const d1 = createRealD1();
  t.after(() => d1.sqlite.close());
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const now = Math.floor(clock / 1000);
  const waId = '919876543254';
  d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('outbox-customer', ?, ?, ?, ?, ?, ?)`).run(waId, waId, now, now + 3600, now, now);
  const env = { YCLOUD_WHATSAPP_FROM: '+919100000000' };
  const first = await OutboxService.enqueue(d1, { dedupeKey: 'first', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'first' } });
  const second = await OutboxService.enqueue(d1, { dedupeKey: 'second', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'second' } });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 429 }));
  const read = id => d1.sqlite.prepare('SELECT status, attempts, next_attempt_at FROM outbox WHERE id = ?').get(id);
  await OutboxService.processCustomerIds(d1, env, waId, [first.id, second.id]);
  assert.deepEqual({ ...read(first.id) }, { status: 'failed', attempts: 1, next_attempt_at: now + 30 });
  assert.equal(read(second.id).status, 'pending');
  assert.equal((await OutboxService.processById(d1, env, first.id)).reason, 'not_due');
  await OutboxService.processPending(d1, env);
  assert.equal(fetch.mock.callCount(), 1, 'later customer replies must not overtake a backing-off row');
  clock += 30_000;
  await OutboxService.processPending(d1, env);
  assert.deepEqual({ ...read(first.id) }, { status: 'failed', attempts: 2, next_attempt_at: now + 90 });
  clock += 60_000;
  fetch.mock.mockImplementation(async (_url, init) => {
    const { externalId } = JSON.parse(init.body);
    return externalId === first.id ? Response.json({}, { status: 400 }) : Response.json({ id: 'yes' });
  });
  await OutboxService.processPending(d1, env);
  assert.equal(read(first.id).status, 'failed');
  assert.equal(read(first.id).attempts, 3);
  assert.equal(read(second.id).status, 'sent');
  const terminal = await OutboxService.enqueue(d1, { dedupeKey: 'terminal', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'terminal' } });
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 400 }));
  await OutboxService.processById(d1, env, terminal.id);
  assert.equal(read(terminal.id).attempts, 3, 'first 4xx is immediately terminal');
  const calls = fetch.mock.callCount();
  await OutboxService.processPending(d1, env);
  await OutboxService.processById(d1, env, terminal.id);
  assert.equal(fetch.mock.callCount(), calls);

  d1.sqlite.prepare(`INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, error_message, next_attempt_at, created_at, updated_at)
    VALUES ('legacy-400', 'legacy-400', ?, 'text', ?, 'failed', 1, 'HTTP 400: bad payload', 0, ?, ?)`).run(
    waId, JSON.stringify({ to: waId, type: 'text', text: 'legacy' }), now - 200, now - 200
  );
  const afterLegacy = await OutboxService.enqueue(d1, { dedupeKey: 'after-legacy', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'after legacy' } });
  d1.sqlite.prepare("UPDATE outbox SET created_at = ? WHERE id = ?").run(now - 100, afterLegacy.id);
  fetch.mock.mockImplementation(async (_url, init) => {
    assert.equal(JSON.parse(init.body).externalId, afterLegacy.id);
    return Response.json({ id: 'ok-after-legacy' });
  });
  assert.equal((await OutboxService.processPending(d1, env)).sent, 1);
  assert.equal((await OutboxService.processById(d1, env, 'legacy-400')).reason, 'terminal');
  assert.equal(read(afterLegacy.id).status, 'sent');

  d1.sqlite.prepare("UPDATE outbox SET attempts = 1 WHERE id = 'legacy-400'").run();
  d1.sqlite.exec(fs.readFileSync(path.resolve('migrations/0007_outbox_terminal_failed.sql'), 'utf8'));
  assert.equal(read('legacy-400').attempts, 3);
});

test('outbox 429 Retry-After schedules a DO alarm flush without waiting for cron', async t => {
  const d1 = createRealD1();
  t.after(() => d1.sqlite.close());
  let clock = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  const now = Math.floor(clock / 1000);
  const waId = '919876543256';
  d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('retry-after-customer', ?, ?, ?, ?, ?, ?)`).run(waId, waId, now, now + 3600, now, now);
  d1.sqlite.prepare(`INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('retry-after-msg', ?, 'inbound', 'text', 'Hello!', 'received', ?)`).run(waId, now);
  const env = {
    DB: d1, AUTH_SECRET: 'test-only', YCLOUD_WHATSAPP_FROM: '+919100000000',
    AI: { run: async () => ({ response: JSON.stringify({ intent: 'other', items: [], replyText: 'Good to hear from you!' }) }) }
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response('{}', { status: 429, headers: { 'Retry-After': '12' } }));
  const storage = createMockDOStorage();
  const instance = new CustomerOrdersDO({ storage }, env);
  await instance.handleIncomingMessage('retry-after-msg', now, waId);
  clock += 1500;
  await storage.setAlarm(null);
  await instance.alarm();
  assert.equal(fetch.mock.callCount(), 1);
  const retryAt = (Math.floor(clock / 1000) + 12) * 1000;
  assert.equal(await storage.getAlarm(), retryAt);
  assert.equal(d1.sqlite.prepare('SELECT status, next_attempt_at FROM outbox').get().next_attempt_at, Math.floor(clock / 1000) + 12);
  clock = retryAt;
  await storage.setAlarm(null);
  fetch.mock.mockImplementation(async () => Response.json({ id: 'flushed-by-do' }));
  await instance.alarm();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox').get().status, 'sent');
  assert.equal(await storage.getAlarm(), null);

  const retryAfterRow = await OutboxService.enqueue(d1, { dedupeKey: 'header-date', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'date header' } });
  const httpDate = new Date(clock + 45_000).toUTCString();
  fetch.mock.mockImplementation(async () => new Response('{}', { status: 429, headers: { 'Retry-After': httpDate } }));
  await OutboxService.processById(d1, env, retryAfterRow.id);
  assert.equal(d1.sqlite.prepare('SELECT next_attempt_at FROM outbox WHERE id = ?').get(retryAfterRow.id).next_attempt_at,
    Math.floor(clock / 1000) + 45);
  const waId2 = '919876543257';
  d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('retry-after-customer-2', ?, ?, ?, ?, ?, ?)`).run(waId2, waId2, now, now + 3600, now, now);
  const clampedRow = await OutboxService.enqueue(d1, { dedupeKey: 'header-clamp', customerWaId: waId2,
    payload: { to: waId2, type: 'text', text: 'clamp header' } });
  fetch.mock.mockImplementation(async () => new Response('{}', { status: 503, headers: { 'Retry-After': '9999' } }));
  await OutboxService.processById(d1, env, clampedRow.id);
  assert.equal(d1.sqlite.prepare('SELECT next_attempt_at FROM outbox WHERE id = ?').get(clampedRow.id).next_attempt_at,
    Math.floor(clock / 1000) + 300);
});

test('DO stage telemetry measures AI and immediate dispatch without writing an event row', async t => {
  const d1 = createRealD1();
  t.after(() => d1.sqlite.close());
  for (const migration of ['0004_ai_providers.sql', '0005_ai_provider_health.sql']) {
    d1.sqlite.exec(fs.readFileSync(path.resolve('migrations', migration), 'utf8'));
  }
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const telemetry = t.mock.method(console, 'info', () => {});
  const waId = '919876543255';
  const seconds = Math.floor(now / 1000);
  d1.sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('timing-customer', ?, ?, ?, ?, ?, ?)`).run(waId, waId, seconds, seconds + 3600, seconds, seconds);
  d1.sqlite.prepare(`INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('timing-message', ?, 'inbound', 'text', 'Send 2 Triphala Churna', 'received', ?)`).run(waId, seconds);
  const outbound = t.mock.method(globalThis, 'fetch', async () => {
    now += 23;
    return Response.json({ id: 'timing-outbound' });
  });
  const storage = createMockDOStorage();
  const instance = new CustomerOrdersDO({ storage }, {
    DB: d1, AUTH_SECRET: 'test-only', YCLOUD_WHATSAPP_FROM: '+919100000000',
    AI: { run: async () => {
      now += 37;
      return { response: JSON.stringify({
        intent: 'order', items: [{ rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000,
          sourceMessageIds: ['timing-message'] }], replyText: 'Thanks for reaching out.'
      }) };
    } }
  });
  await instance.handleIncomingMessage('timing-message', seconds, waId);
  now += 1500;
  await storage.setAlarm(null);
  await instance.alarm();
  assert.equal(outbound.mock.callCount(), 1);
  assert.equal(telemetry.mock.callCount(), 1);
  const log = JSON.parse(telemetry.mock.calls[0].arguments[0]);
  assert.equal(log.status, 'placed');
  assert.equal(log.doWaitMs, 1500);
  assert.equal(log.mediaWaitMs, 0);
  assert.equal(log.d1ReadMs, 0);
  assert.equal(log.aiMs, 37);
  assert.equal(log.outboxDispatchMs, 23);
  assert.equal(log.totalMs, 1560);
  assert.deepEqual(d1.sqlite.prepare('SELECT event_type FROM admin_events').all().map(row => row.event_type), ['order.placed']);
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

    d1.sqlite.prepare(`INSERT INTO order_items
      (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('old-item', ?, 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ?)`).run(clarOrderId, now);
    const insert = d1.sqlite.prepare(`INSERT INTO messages
      (id, customer_wa_id, direction, type, body, status, created_at, raw_payload)
      VALUES (?, '919876543213', 'inbound', ?, ?, 'received', ?, ?)`);
    insert.run('ack', 'text', 'ok', now + 1, null);
    insert.run('greeting', 'text', 'Hey', now + 1, null);
    insert.run('symptom', 'text', 'Fever', now + 2, null);
    insert.run('tap', 'interactive', 'Browse Products', now + 2, JSON.stringify({
      whatsappInboundMessage: { id: 'tap', interactive: { type: 'button_reply', button_reply: { id: 'vydy:menu:full' } } }
    }));
    AIGatewayService.extract = async () => assert.fail('short conversations must not invoke AI');
    for (const [id, status] of [
      ['ack', 'clarification_needed'], ['greeting', 'clarification_needed'], ['symptom', 'menu_handled'], ['tap', 'menu_handled']
    ]) {
      const result = await OrderProcessor.processBatch(d1, env, `draft_${id}`, '919876543213', [id]);
      assert.equal(result.status, status);
      assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(clarOrderId).status, 'clarification_needed');
    }
    assert.match(JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_draft_ack'").get().payload_json).text,
      /Please clarify the product name/);
    assert.match(JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'draft_symptom_menu_0'").get().payload_json).interactive.body.text,
      /qualified clinician/);

    insert.run('unrelated', 'text', 'Please send 2 bottles of Narai', now + 3, null);
    AIGatewayService.extract = async (_env, input) => {
      assert.equal(input.menuPolicy, 'disabled');
      assert.equal(input.draftContext, undefined);
      assert.ok(!input.recentContext.some(message => message.id === 'wamid_clar_1'));
      return { intent: 'order', items: [{ rawName: 'Narai', quantity: 2, sourceMessageIds: ['unrelated'] }], issues: [] };
    };
    const separate = await OrderProcessor.processBatch(d1, env, 'draft_unrelated', '919876543213', ['unrelated']);
    assert.equal(separate.status, 'placed');
    assert.notEqual(separate.orderId, clarOrderId);
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(clarOrderId).status, 'clarification_needed');

    insert.run('ambiguous', 'text', 'same item', now + 4, null);
    AIGatewayService.extract = async () => ({
      intent: 'order', items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: ['wamid_clar_1'] }], issues: []
    });
    const ambiguous = await OrderProcessor.processBatch(d1, env, 'draft_ambiguous', '919876543213', ['ambiguous']);
    assert.equal(ambiguous.status, 'clarification_needed');
    assert.equal(ambiguous.orderId, clarOrderId);

    d1.sqlite.prepare('UPDATE orders SET notes = ? WHERE id = ?').run('Please clarify the quantity/unit for "Triphala Churna".', clarOrderId);
    AIGatewayService.extract = async () => ({
      intent: 'order', items: [{ rawName: 'Triphala Churna', quantity: 1, sourceMessageIds: ['wamid_clar_2'] }], issues: []
    });
    const defaulted = await OrderProcessor.processBatch(d1, env, 'draft_wrong_qty', '919876543213', ['wamid_clar_2']);
    assert.equal(defaulted.status, 'clarification_needed', 'citing the reply is insufficient if the model defaulted the quantity');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(clarOrderId).status, 'clarification_needed');

    // 2. A current reply with the missing detail resolves the SAME order.
    AIGatewayService.extract = async (_env, input) => {
      assert.equal(input.menuPolicy, 'disabled');
      assert.deepEqual(input.draftContext.sources.map(message => message.id), ['wamid_clar_1']);
      assert.deepEqual(input.draftContext.verifiedItems, [{ name: 'Triphala Churna', quantity: 1 }]);
      return {
        intent: 'order',
        items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['wamid_clar_2'] }],
        issues: []
      };
    };

    const resB = await OrderProcessor.processBatch(d1, env, 'batch_clar_B', '919876543213', ['wamid_clar_2']);
    assert.equal(resB.status, 'placed');
    assert.equal(resB.orderId, clarOrderId); // Reused the SAME order ID!

    // Verify order updated in-place to placed, revision incremented, no abandoned clarification orders
    const orderB = d1.sqlite.prepare('SELECT status, revision, total_paise FROM orders WHERE id = ?').get(clarOrderId);
    assert.equal(orderB.status, 'placed');
    assert.equal(orderB.revision, 2);
    assert.equal(orderB.total_paise, 24000); // 2 * 120.00 = 240.00 MRP

    // Only the unrelated purchase created another order, and the draft's stale item was replaced.
    const countRow = d1.sqlite.prepare("SELECT count(*) as cnt FROM orders WHERE customer_wa_id = '919876543213'").get();
    assert.equal(countRow.cnt, 2);
    const items = d1.sqlite.prepare('SELECT id, quantity FROM order_items WHERE order_id = ?').all(clarOrderId);
    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, 2);
    assert.notEqual(items[0].id, 'old-item');

    // Verify order_messages contains both messages
    const joinedMsgs = d1.sqlite.prepare('SELECT message_id FROM order_messages WHERE order_id = ?').all(clarOrderId);
    assert.equal(joinedMsgs.length, 2);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Concurrent different terminal results return the winning atomic commit', async t => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES ('race-customer', '919876543200', '+919876543200', ${now}, ${now + 3600}, ${now}, ${now});
    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('race-message', '919876543200', 'inbound', 'text', 'Can someone help?', 'received', ${now});
  `);
  const pending = [];
  let bothStarted;
  const started = new Promise(resolve => { bothStarted = resolve; });
  t.mock.method(AIGatewayService, 'extract', async () => new Promise(resolve => {
    pending.push(resolve);
    if (pending.length === 2) bothStarted();
  }));
  const env = { DB: d1, AUTH_SECRET: 'test-only' };
  const run = () => OrderProcessor.processBatch(d1, env, 'terminal-race', '919876543200', ['race-message']);
  const first = run();
  const second = run();
  await started;
  pending[0]({ intent: 'enquiry', items: [], issues: [] });
  const winner = await first;
  pending[1]({ intent: 'other', items: [], issues: [], requiresManualReview: true });
  assert.deepEqual(await second, winner);
  assert.equal(winner.status, 'enquiry_handled');
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  assert.deepEqual(d1.sqlite.prepare('SELECT dedupe_key FROM outbox').all().map(row => row.dedupe_key),
    ['out_enquiry_terminal-race']);
  const event = d1.sqlite.prepare('SELECT cursor_id, event_type, details_json FROM admin_events').get();
  assert.equal(event.cursor_id, 'evt_batch_terminal_terminal-race');
  assert.equal(event.event_type, 'customer.enquiry_received');
  assert.equal(JSON.parse(event.details_json).terminalStatus, 'enquiry_handled');
  assert.deepEqual(await run(), winner);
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

test('Herbal Pain Syrup with active Herbal Sleep Balm draft creates separate new order', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543215';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_conflict', '${waId}', '+${waId}', 'Conflict Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_conflict', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('draft_original', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm', 'received', ${now});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_draft_conflict', '${waId}', 'batch_original', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Herbal Sleep Balm".', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_balm', 'ord_draft_conflict', 'Herbal Sleep Balm', 'Herbal Sleep Balm', 1, 10000, 0, 10000, 'demo_estimate', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_draft_conflict', 'draft_original', ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('new_syrup_msg', '${waId}', 'inbound', 'text', 'Please send 2 bottles of Herbal Pain Syrup', 'received', ${now + 5});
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
  AIGatewayService.extract = async (_env, input) => {
    assert.equal(input.draftContext, undefined, 'draft context must NOT be sent for a conflicting product');
    return {
      intent: 'order',
      items: [{ rawName: 'Herbal Pain Syrup', quantity: 2, sourceMessageIds: ['new_syrup_msg'] }],
      issues: []
    };
  };

  try {
    const result = await OrderProcessor.processBatch(d1, env, 'batch_new_syrup', waId, ['new_syrup_msg']);
    assert.equal(result.status, 'placed');
    assert.notEqual(result.orderId, 'ord_draft_conflict', 'must NOT hijack the existing draft');

    // Original draft must remain untouched
    const draft = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_draft_conflict');
    assert.equal(draft.status, 'clarification_needed', 'draft must stay clarification_needed');

    const totalOrders = d1.sqlite.prepare(`SELECT count(*) AS cnt FROM orders WHERE customer_wa_id = ?`).get(waId);
    assert.equal(totalOrders.cnt, 2, 'must have 2 separate orders');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Quantity-only reply on unreadable-product draft keeps draft open', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543216';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_unreadable', '${waId}', '+${waId}', 'Unreadable Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_unreadable', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('unreadable_orig', '${waId}', 'inbound', 'text', 'some blurry text', 'received', ${now});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_unreadable', '${waId}', 'batch_unreadable', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the product name — we could not identify what was ordered.', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_unknown', 'ord_unreadable', 'Unknown Product', 'Unknown Product', 1, 10000, 0, 10000, 'demo_fallback', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_unreadable', 'unreadable_orig', ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('qty_reply', '${waId}', 'inbound', 'text', '2 packs please', 'received', ${now + 5});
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
  AIGatewayService.extract = async () => assert.fail('AI must NOT be invoked for a pure quantity reply on identity-unknown draft');

  try {
    const result = await OrderProcessor.processBatch(d1, env, 'batch_qty_reply', waId, ['qty_reply']);
    assert.equal(result.status, 'clarification_needed', 'draft must stay open');
    assert.equal(result.orderId, 'ord_unreadable');

    const draft = d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_unreadable');
    assert.equal(draft.status, 'clarification_needed');

    // Must have repeated the product-name question
    const outbox = d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = ?").get('out_clarification_batch_qty_reply');
    assert.ok(outbox, 'must send clarification reply');
    assert.match(JSON.parse(outbox.payload_json).text, /could not identify/, 'must repeat the product-name question');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Two concurrent batch keys racing on the same draft: only one places, second does not double-place', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543217';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_race', '${waId}', '+${waId}', 'Race Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO product_catalog (id, sku, name, classical_name, category, hsn_code, gst_rate, unit_mrp, unit_measure, stock_quantity, is_active, created_at, updated_at)
    VALUES ('prod_race', 'AYU-TRI-001', 'Triphala Churna', 'Triphala Churnam', 'churna', '3004 90 11', 0.05, 120.0, '100g', 50, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('race_orig', '${waId}', 'inbound', 'text', 'Order Triphala', 'received', ${now}),
           ('race_reply_a', '${waId}', 'inbound', 'text', '2 packs Triphala', 'received', ${now + 5}),
           ('race_reply_b', '${waId}', 'inbound', 'text', '2 packs Triphala Churna', 'received', ${now + 6});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_race_draft', '${waId}', 'batch_race_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Triphala Churna".', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_race', 'ord_race_draft', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_race_draft', 'race_orig', ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  // Use a deferred promise barrier to hold both batches inside extract simultaneously:
  // hold both in extract, let batch 1 commit, then release batch 2.
  const pending = [];
  let bothEntered;
  const started = new Promise(resolve => { bothEntered = resolve; });

  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async (_env, input) => new Promise(resolve => {
    pending.push({ resolve, input });
    if (pending.length === 2) bothEntered();
  });

  try {
    // Launch both concurrently
    const promiseA = OrderProcessor.processBatch(d1, env, 'batch_race_a', waId, ['race_reply_a']);
    const promiseB = OrderProcessor.processBatch(d1, env, 'batch_race_b', waId, ['race_reply_b']);

    await started;

    // Release batch 1 and let it commit completely before releasing batch 2
    pending[0].resolve({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: pending[0].input.messages.map(m => m.id) }],
      issues: []
    });
    const resultA = await promiseA;

    // Release batch 2 now that batch 1 has committed
    pending[1].resolve({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: pending[1].input.messages.map(m => m.id) }],
      issues: []
    });
    const resultB = await promiseB;

    assert.equal(resultA.status, 'placed');
    assert.equal(resultA.orderId, 'ord_race_draft');
    assert.equal(resultB.status, 'placed');
    assert.equal(resultB.orderId, 'ord_race_draft');

    // Only one confirmation outbox entry for the draft
    const confirmations = d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key LIKE 'out_placed_ord_race_draft%'").get();
    assert.equal(confirmations.n, 1, 'must have exactly 1 confirmation outbox row');

    const draftResolves = d1.sqlite.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE event_type = 'order.draft_resolved'").get();
    assert.equal(draftResolves.n, 1, 'must have exactly 1 order.draft_resolved event');

    const orderRow = d1.sqlite.prepare('SELECT status, revision FROM orders WHERE id = ?').get('ord_race_draft');
    assert.equal(orderRow.status, 'placed');
    assert.equal(orderRow.revision, 2);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Form and strength mismatches conflict with active draft; extra ungrounded items are dropped', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543218';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_form', '${waId}', '+${waId}', 'Form Strength Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('dolo_orig', '${waId}', 'inbound', 'text', 'Dolo 650', 'received', ${now}),
           ('dolo_500_reply', '${waId}', 'inbound', 'text', 'Dolo 500', 'received', ${now + 2}),
           ('balm_orig', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm', 'received', ${now + 3}),
           ('syrup_reply', '${waId}', 'inbound', 'text', '2 packs of Herbal Sleep Syrup', 'received', ${now + 4}),
           ('triphala_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now + 5}),
           ('triphala_word_qty', '${waId}', 'inbound', 'text', 'two packs please', 'received', ${now + 6}),
           ('triphala_unitless_qty', '${waId}', 'inbound', 'text', '2 Triphala', 'received', ${now + 7});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_dolo_650', '${waId}', 'batch_dolo_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Dolo 650".', ${now}, ${now});
    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_dolo_650', 'ord_dolo_650', 'Dolo 650', 'Dolo 650', 1, 3000, 0, 3000, 'demo_estimate', 0, ${now});
    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_dolo_650', 'dolo_orig', ${now});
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
    // 1. Dolo 500 vs Dolo 650 must conflict (no draftContext, separate order)
    AIGatewayService.extract = async (_env, input) => {
      assert.equal(input.draftContext, undefined, 'Dolo 500 must NOT resume Dolo 650 draft');
      return {
        intent: 'order',
        items: [{ rawName: 'Dolo 500', quantity: 1, estimatedUnitPricePaise: 2500, sourceMessageIds: ['dolo_500_reply'] }],
        issues: []
      };
    };
    const resDolo500 = await OrderProcessor.processBatch(d1, env, 'batch_dolo_500', waId, ['dolo_500_reply']);
    assert.equal(resDolo500.status, 'placed');
    assert.notEqual(resDolo500.orderId, 'ord_dolo_650');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_dolo_650').status, 'clarification_needed');

    // Close Dolo draft, open Herbal Sleep Balm draft
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_dolo_650'").run();
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_sleep_balm', '${waId}', 'batch_balm_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Herbal Sleep Balm".', ${now + 3}, ${now + 3});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_sleep_balm', 'ord_sleep_balm', 'Herbal Sleep Balm', 'Herbal Sleep Balm', 1, 10000, 0, 10000, 'demo_estimate', 0, ${now + 3});
      INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_sleep_balm', 'balm_orig', ${now + 3});
    `);

    // 2. "2 packs of Herbal Sleep Syrup" vs "Herbal Sleep Balm" must conflict
    AIGatewayService.extract = async (_env, input) => {
      assert.equal(input.draftContext, undefined, 'Herbal Sleep Syrup must NOT resume Herbal Sleep Balm draft');
      return {
        intent: 'order',
        items: [{ rawName: 'Herbal Sleep Syrup', quantity: 2, estimatedUnitPricePaise: 15000, sourceMessageIds: ['syrup_reply'] }],
        issues: []
      };
    };
    const resSyrup = await OrderProcessor.processBatch(d1, env, 'batch_syrup', waId, ['syrup_reply']);
    assert.equal(resSyrup.status, 'placed');
    assert.notEqual(resSyrup.orderId, 'ord_sleep_balm');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_sleep_balm').status, 'clarification_needed');

    // Close balm draft, open Triphala draft for word-quantity + ungrounded extra item test
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_sleep_balm'").run();
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_triphala_word', '${waId}', 'batch_tri_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Triphala Churna".', ${now + 5}, ${now + 5});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_tri_word', 'ord_triphala_word', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 5});
      INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_triphala_word', 'triphala_orig', ${now + 5});
    `);

    // 3. Word number ("two packs please") resolves draft, and extra ungrounded item is dropped
    AIGatewayService.extract = async (_env, input) => {
      assert.ok(input.draftContext, 'word-number reply must pass draftContext');
      return {
        intent: 'order',
        items: [
          { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['triphala_word_qty'] },
          { rawName: 'Hallucinated Extra Tonic', quantity: 3, estimatedUnitPricePaise: 50000, sourceMessageIds: ['nonexistent_id'] }
        ],
        issues: []
      };
    };
    const resWord = await OrderProcessor.processBatch(d1, env, 'batch_word_qty', waId, ['triphala_word_qty']);
    assert.equal(resWord.status, 'placed');
    assert.equal(resWord.orderId, 'ord_triphala_word');
    const wordItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all('ord_triphala_word');
    assert.equal(wordItems.length, 1, 'extra ungrounded item must NOT be billed');
    assert.equal(wordItems[0].raw_input_name, 'Triphala Churna');
    assert.equal(wordItems[0].quantity, 2);

    // 4. Unitless answer ("2 Triphala") resolves draft
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_triphala_unitless', '${waId}', 'batch_tri_orig2', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Triphala Churna".', ${now + 6}, ${now + 6});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_tri_unitless', 'ord_triphala_unitless', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 6});
      INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_triphala_unitless', 'triphala_orig', ${now + 6});
    `);
    AIGatewayService.extract = async (_env, input) => {
      assert.ok(input.draftContext, 'unitless reply "2 Triphala" must pass draftContext');
      return {
        intent: 'order',
        items: [{ rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['triphala_unitless_qty'] }],
        issues: []
      };
    };
    const resUnitless = await OrderProcessor.processBatch(d1, env, 'batch_unitless_qty', waId, ['triphala_unitless_qty']);
    assert.equal(resUnitless.status, 'placed');
    assert.equal(resUnitless.orderId, 'ord_triphala_unitless');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Active unreadable-product draft + "Cold and Cough Syrup" routes to draft resolution, not symptom card', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543219';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_ident_form', '${waId}', '+${waId}', 'Identity Form Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('ident_orig', '${waId}', 'inbound', 'text', 'blurry photo', 'received', ${now}),
           ('ident_reply', '${waId}', 'inbound', 'text', 'Cold and Cough Syrup', 'received', ${now + 5});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_ident_form', '${waId}', 'batch_ident_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Could not identify one of the requested items ("blurry photo"). Please clarify the product name.', ${now}, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_ident_form', 'ident_orig', ${now});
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
  AIGatewayService.extract = async (_env, input) => {
    assert.ok(input.draftContext, 'must pass draftContext when resolving unreadable product with form keyword');
    return {
      intent: 'order',
      items: [{ rawName: 'Cold and Cough Syrup', quantity: 1, estimatedUnitPricePaise: 14000, sourceMessageIds: ['ident_reply'] }],
      issues: []
    };
  };

  try {
    const res = await OrderProcessor.processBatch(d1, env, 'batch_ident_form', waId, ['ident_reply']);
    assert.equal(res.status, 'placed');
    assert.equal(res.orderId, 'ord_ident_form', 'must resolve the unreadable draft in-place');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Admin-claim ("processing") race during draft extraction aborts db.batch cleanly', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543220';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_adm_race', '${waId}', '+${waId}', 'Admin Claim Race', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('adm_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now}),
           ('adm_reply', '${waId}', 'inbound', 'text', '2 packs please', 'received', ${now + 5});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_adm_race', '${waId}', 'batch_adm_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Triphala Churna".', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_adm_orig', 'ord_adm_race', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_adm_race', 'adm_orig', ${now});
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
  AIGatewayService.extract = async () => {
    // Simulate admin claiming the draft while extraction is in flight
    d1.sqlite.prepare("UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ?")
      .run(now + 10, 'ord_adm_race');
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['adm_reply'] }],
      issues: []
    };
  };

  try {
    const res = await OrderProcessor.processBatch(d1, env, 'batch_adm_reply', waId, ['adm_reply']);
    assert.equal(res.success, true);
    assert.equal(res.orderId, 'ord_adm_race');
    assert.equal(res.status, 'processing', 'must return processing without claiming placed');

    const orderRow = d1.sqlite.prepare('SELECT status, revision FROM orders WHERE id = ?').get('ord_adm_race');
    assert.equal(orderRow.status, 'processing');
    assert.equal(orderRow.revision, 2);

    // Original order_items must NOT have been deleted/replaced
    const items = d1.sqlite.prepare('SELECT id, quantity FROM order_items WHERE order_id = ?').all('ord_adm_race');
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'item_adm_orig');
    assert.equal(items[0].quantity, 1);

    // No confirmation outbox row queued
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE customer_wa_id = ?").get(waId).n, 0);

    // Replay of the exact same losing batchKey while still 'processing' must return 'processing'
    // without invoking AI or placing a second separate order!
    AIGatewayService.extract = async () => assert.fail('AI must NOT be invoked on replay of admin-claimed batch');
    const replay = await OrderProcessor.processBatch(d1, env, 'batch_adm_reply', waId, ['adm_reply']);
    assert.deepEqual(replay, { success: true, orderId: 'ord_adm_race', status: 'processing' });
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM orders WHERE customer_wa_id = ?").get(waId).n, 1);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Concurrent still-open clarification_needed draft race: only one updates draft and queues clarification', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543221';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_clar_race', '${waId}', '+${waId}', 'Clar Race', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('cr_orig', '${waId}', 'inbound', 'text', 'unreadable script', 'received', ${now}),
           ('cr_reply_1', '${waId}', 'inbound', 'text', 'Herbal Tailam 500ml', 'received', ${now + 2}),
           ('cr_reply_2', '${waId}', 'inbound', 'text', 'Herbal Tailam 250ml', 'received', ${now + 3});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_clar_race', '${waId}', 'batch_cr_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now}, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_clar_race', 'cr_orig', ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const pending = [];
  let bothStarted;
  const started = new Promise(resolve => { bothStarted = resolve; });
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async (_env, input) => new Promise(resolve => {
    pending.push({ resolve, input });
    if (pending.length === 2) bothStarted();
  });

  try {
    const p1 = OrderProcessor.processBatch(d1, env, 'batch_cr_1', waId, ['cr_reply_1']);
    const p2 = OrderProcessor.processBatch(d1, env, 'batch_cr_2', waId, ['cr_reply_2']);
    await started;

    pending[0].resolve({
      intent: 'order',
      items: [{ rawName: 'Herbal Tailam', quantity: 1, unit: 'portion', packSize: { value: 500, unit: 'ml' }, priceBasis: 'ml', sourceMessageIds: ['cr_reply_1'] }],
      issues: []
    });
    const r1 = await p1;

    pending[1].resolve({
      intent: 'order',
      items: [{ rawName: 'Herbal Tailam', quantity: 1, unit: 'portion', packSize: { value: 250, unit: 'ml' }, priceBasis: 'ml', sourceMessageIds: ['cr_reply_2'] }],
      issues: []
    });
    const r2 = await p2;

    assert.equal(r1.status, 'clarification_needed');
    assert.equal(r2.status, 'clarification_needed');
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE customer_wa_id = ?").get(waId).n, 1,
      'must queue only 1 clarification outbox row');
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE event_type = 'order.draft_resolved'").get().n, 1);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Draft resolution drops fabricated items citing current reply and unrequested old-message items', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543222';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_strict', '${waId}', '+${waId}', 'Strict Draft', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('old_dolo_msg', '${waId}', 'inbound', 'text', 'Dolo', 'received', ${now - 100}),
           ('strict_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now}),
           ('strict_reply', '${waId}', 'inbound', 'text', 'two packs please', 'received', ${now + 5});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_strict', '${waId}', 'batch_strict_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Triphala Churna".', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_strict_tri', 'ord_strict', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_strict', 'strict_orig', ${now});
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
    items: [
      { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['strict_reply'] },
      { rawName: 'Magic Tonic', quantity: 1, estimatedUnitPricePaise: 50000, sourceMessageIds: ['strict_reply'] },
      { rawName: 'Dolo', quantity: 1, estimatedUnitPricePaise: 3000, sourceMessageIds: ['old_dolo_msg'] }
    ],
    issues: []
  });

  try {
    const res = await OrderProcessor.processBatch(d1, env, 'batch_strict_reply', waId, ['strict_reply']);
    assert.equal(res.status, 'placed');
    assert.equal(res.orderId, 'ord_strict');

    const items = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all('ord_strict');
    assert.equal(items.length, 1, 'fabricated and old-message items must not be billed');
    assert.equal(items[0].raw_input_name, 'Triphala Churna');
    assert.equal(items[0].quantity, 2);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Mixed Triphala + Unknown Product draft resolved by "Herbal Syrup" with no Unknown Product in final bill', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543223';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_mixed_draft', '${waId}', '+${waId}', 'Mixed Draft', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('mixed_orig', '${waId}', 'inbound', 'text', '1 Triphala Churna and blurry line', 'received', ${now}),
           ('mixed_reply', '${waId}', 'inbound', 'text', 'Herbal Syrup', 'received', ${now + 5});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_mixed_draft', '${waId}', 'batch_mixed_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_mixed_tri', 'ord_mixed_draft', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now}),
           ('item_mixed_unk', 'ord_mixed_draft', 'Unknown Product', 'Unknown Product', 1, 10000, 0, 10000, 'demo_fallback', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_mixed_draft', 'mixed_orig', ${now});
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
  AIGatewayService.extract = async (_env, input) => {
    assert.ok(input.draftContext, 'mixed draft reply "Herbal Syrup" must pass draftContext');
    assert.deepEqual(input.draftContext.verifiedItems, [{ name: 'Triphala Churna', quantity: 1 }]);
    return {
      intent: 'order',
      items: [
        { rawName: 'Herbal Syrup', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['mixed_reply'] },
        // Model also attempts to mutate verified Triphala to qty=99 from historical source — must stay qty=1
        { rawName: 'Triphala Churna', quantity: 99, estimatedUnitPricePaise: 12000, sourceMessageIds: ['mixed_orig'] }
      ],
      issues: []
    };
  };

  try {
    const res = await OrderProcessor.processBatch(d1, env, 'batch_mixed_reply', waId, ['mixed_reply']);
    assert.equal(res.status, 'placed');
    assert.equal(res.orderId, 'ord_mixed_draft', 'must resolve mixed draft in-place');

    const items = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid')
      .all('ord_mixed_draft').map(i => ({ ...i }));
    assert.deepEqual(items, [
      { raw_input_name: 'Herbal Syrup', quantity: 1 },
      { raw_input_name: 'Triphala Churna', quantity: 1 }
    ]);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Stale repeatDraft() aborts when draft placed concurrently; admin-claim aborts clarification_needed update', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543224';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_repeat_race', '${waId}', '+${waId}', 'Repeat Race', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('rr_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now}),
           ('rr_reply_place', '${waId}', 'inbound', 'text', '2 packs please', 'received', ${now + 2}),
           ('rr_reply_non_order', '${waId}', 'inbound', 'text', 'make it two', 'received', ${now + 3});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_rr', '${waId}', 'batch_rr_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Triphala Churna".', ${now}, ${now});

    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_rr', 'ord_rr', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now});

    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_rr', 'rr_orig', ${now});
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: { async get() { return null; } },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const pending = [];
  let bothStarted;
  const started = new Promise(resolve => { bothStarted = resolve; });
  const origExtract = AIGatewayService.extract;
  AIGatewayService.extract = async (_env, input) => new Promise(resolve => {
    pending.push({ resolve, input });
    if (pending.length === 2) bothStarted();
  });

  try {
    // Batch 1 places the draft; Batch 2 returns non-order and hits repeatDraft() after Batch 1 commits
    const pPlace = OrderProcessor.processBatch(d1, env, 'batch_rr_place', waId, ['rr_reply_place']);
    const pRepeat = OrderProcessor.processBatch(d1, env, 'batch_rr_repeat', waId, ['rr_reply_non_order']);
    await started;

    pending[0].resolve({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['rr_reply_place'] }],
      issues: []
    });
    const rPlace = await pPlace;
    assert.equal(rPlace.status, 'placed');

    pending[1].resolve({ intent: 'other', items: [], issues: [] });
    const rRepeat = await pRepeat;
    assert.equal(rRepeat.status, 'placed', 'stale repeatDraft() must return winning placed state');
    assert.equal(rRepeat.orderId, 'ord_rr');
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = 'out_clarification_batch_rr_repeat'").get().n, 0,
      'stale repeatDraft() must NOT queue a stale clarification reply');

    // Admin-claim race on still-open clarification_needed draft branch
    d1.sqlite.exec(`
      INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
      VALUES ('adm_clar_orig', '${waId}', 'inbound', 'text', 'blurry', 'received', ${now + 10}),
             ('adm_clar_reply', '${waId}', 'inbound', 'text', 'Herbal Tailam 500ml', 'received', ${now + 11});
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_adm_clar', '${waId}', 'batch_adm_clar_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 10}, ${now + 10});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_adm_clar', 'ord_adm_clar', 'Unknown Product', 'Unknown Product', 1, 10000, 0, 10000, 'demo_fallback', 0, ${now + 10});
      INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_adm_clar', 'adm_clar_orig', ${now + 10});
    `);

    AIGatewayService.extract = async () => {
      d1.sqlite.prepare("UPDATE orders SET status = 'processing', revision = 2, updated_at = ? WHERE id = ?")
        .run(now + 20, 'ord_adm_clar');
      return {
        intent: 'order',
        items: [{ rawName: 'Herbal Tailam', quantity: 1, unit: 'portion', packSize: { value: 500, unit: 'ml' }, priceBasis: 'ml', sourceMessageIds: ['adm_clar_reply'] }],
        issues: []
      };
    };
    const rAdmClar = await OrderProcessor.processBatch(d1, env, 'batch_adm_clar_reply', waId, ['adm_clar_reply']);
    assert.deepEqual(rAdmClar, { success: true, orderId: 'ord_adm_clar', status: 'processing' });
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = 'out_clarification_batch_adm_clar_reply'").get().n, 0);
    assert.equal(d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').get('ord_adm_clar').raw_input_name, 'Unknown Product');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Grounding counterexamples: token-complete matching, dedup, multi-slot placeholders, price check, and symptom guard', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543225';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_counter', '${waId}', '+${waId}', 'Counterexamples', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('ce_orig', '${waId}', 'inbound', 'text', 'Triphala', 'received', ${now}),
           ('ce_two_packs', '${waId}', 'inbound', 'text', 'two packs please', 'received', ${now + 1}),
           ('ce_balm', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm', 'received', ${now + 2}),
           ('ce_slot1', '${waId}', 'inbound', 'text', 'Herbal Syrup', 'received', ${now + 3}),
           ('ce_slot2', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now + 4}),
           ('ce_price_reply', '${waId}', 'inbound', 'text', 'Rs 150', 'received', ${now + 5}),
           ('ce_symp_adv', '${waId}', 'inbound', 'text', 'I have fever and need advice about tablets', 'received', ${now + 6});

    INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
      subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
    VALUES ('ord_ce_dedup', '${waId}', 'batch_ce_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
      'Please clarify the quantity/unit for "Triphala Churna".', ${now}, ${now});
    INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES ('item_ce_tri', 'ord_ce_dedup', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now});
    INSERT INTO order_messages (order_id, message_id, created_at) VALUES ('ord_ce_dedup', 'ce_orig', ${now});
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
    // 1. "two packs please" drops "Triphala Deluxe Churna" (old-msg citation) & duplicate "Triphala" (qty 9)
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['ce_two_packs'] },
        { rawName: 'Triphala Deluxe Churna', quantity: 1, estimatedUnitPricePaise: 25000, sourceMessageIds: ['ce_orig'] },
        { rawName: 'Triphala', quantity: 9, estimatedUnitPricePaise: 12000, sourceMessageIds: ['ce_orig'] }
      ],
      issues: []
    });
    const rDedup = await OrderProcessor.processBatch(d1, env, 'batch_ce_dedup', waId, ['ce_two_packs']);
    assert.equal(rDedup.status, 'placed');
    const dedupItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?')
      .all('ord_ce_dedup').map(i => ({ ...i }));
    assert.deepEqual(dedupItems, [{ raw_input_name: 'Triphala Churna', quantity: 2 }]);

    // 2. "Herbal Sleep Balm" drops "Herbal Sleep Premium Balm" ("Premium" missing from customer text)
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_ce_prem', '${waId}', 'batch_ce_prem_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 2}, ${now + 2});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Premium Balm', quantity: 1, estimatedUnitPricePaise: 40000, sourceMessageIds: ['ce_balm'] },
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['ce_balm'] }
      ],
      issues: []
    });
    const rPrem = await OrderProcessor.processBatch(d1, env, 'batch_ce_prem', waId, ['ce_balm']);
    assert.equal(rPrem.status, 'placed');
    const premItems = d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?')
      .all('ord_ce_prem').map(i => ({ ...i }));
    assert.deepEqual(premItems, [{ raw_input_name: 'Herbal Sleep Balm' }]);

    // 3. 2-unreadable-slot draft stays clarification_needed after naming 1 item, then places on 2nd
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_ce_2slots', '${waId}', 'batch_ce_2s_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("blur 1"). Please clarify the product name.; Could not identify one of the requested items ("blur 2"). Please clarify the product name.', ${now + 3}, ${now + 3});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_2s_1', 'ord_ce_2slots', 'Unknown Product', 'Unknown Product', 1, 10000, 0, 10000, 'demo_fallback', 0, ${now + 3}),
             ('item_2s_2', 'ord_ce_2slots', 'Unknown Product', 'Unknown Product', 1, 10000, 0, 10000, 'demo_fallback', 0, ${now + 3});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Herbal Syrup', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['ce_slot1'] }],
      issues: []
    });
    const rSlot1 = await OrderProcessor.processBatch(d1, env, 'batch_ce_slot1', waId, ['ce_slot1']);
    assert.equal(rSlot1.status, 'clarification_needed', '1 supplied name must not place a 2-unreadable-slot draft');
    assert.equal(rSlot1.orderId, 'ord_ce_2slots');

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 12000, sourceMessageIds: ['ce_slot2'] }],
      issues: []
    });
    const rSlot2 = await OrderProcessor.processBatch(d1, env, 'batch_ce_slot2', waId, ['ce_slot2']);
    assert.equal(rSlot2.status, 'placed');
    assert.equal(rSlot2.orderId, 'ord_ce_2slots');
    const twoSlotItems = d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ? ORDER BY rowid').all('ord_ce_2slots');
    assert.deepEqual(twoSlotItems.map(i => i.raw_input_name), ['Triphala Churna', 'Herbal Syrup']);

    // 4. Price clarification: "Rs 150" rejects fabricated ₹990 (99000 paise), accepts 15000 paise
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_ce_price', '${waId}', 'batch_ce_pr_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the price for "Triphala Churna".', ${now + 5}, ${now + 5});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_ce_pr', 'ord_ce_price', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 5});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['ce_price_reply'] }],
      issues: []
    });
    const rBadPrice = await OrderProcessor.processBatch(d1, env, 'batch_ce_bad_price', waId, ['ce_price_reply']);
    assert.equal(rBadPrice.status, 'clarification_needed', 'fabricated ₹990 must not be billed on Rs 150 reply');

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['ce_price_reply'] }],
      issues: []
    });
    const rGoodPrice = await OrderProcessor.processBatch(d1, env, 'batch_ce_good_price', waId, ['ce_price_reply']);
    assert.equal(rGoodPrice.status, 'placed');
    assert.equal(d1.sqlite.prepare('SELECT unit_price_paise FROM order_items WHERE order_id = ?').get('ord_ce_price').unit_price_paise, 15000);

    // 5. Unreadable draft open + "I have fever and need advice about tablets" -> clinician symptom card
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_ce_symp', '${waId}', 'batch_ce_symp_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 6}, ${now + 6});
    `);
    AIGatewayService.extract = async () => assert.fail('symptom + advice reply must route to clinician card without invoking AI');
    const rSymp = await OrderProcessor.processBatch(d1, env, 'batch_ce_symp', waId, ['ce_symp_adv']);
    assert.equal(rSymp.status, 'menu_handled');
    const sympCard = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'batch_ce_symp_menu_0'").get().payload_json).interactive;
    assert.match(sympCard.body.text, /qualified clinician/);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Field-level immutability, clause-contiguous splicing, per-item price pairing, negated orders, and ACK cancellation', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543226';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_imm', '${waId}', '+${waId}', 'Immutability Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('imm_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now}),
           ('imm_price_only', '${waId}', 'inbound', 'text', '₹150', 'received', ${now + 1}),
           ('imm_two_packs', '${waId}', 'inbound', 'text', 'two packs please', 'received', ${now + 2}),
           ('imm_splice', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm and Triphala Churna', 'received', ${now + 3}),
           ('imm_swap_prices', '${waId}', 'inbound', 'text', 'Triphala Churna ₹150 and Herbal Syrup ₹990', 'received', ${now + 4}),
           ('imm_neg', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala', 'received', ${now + 5}),
           ('imm_intake_symp', '${waId}', 'inbound', 'text', 'She has fever and is on tablets', 'received', ${now + 6}),
           ('imm_ack_orig', '${waId}', 'inbound', 'text', 'Triphala Churna', 'received', ${now + 7}),
           ('imm_ack_r1', '${waId}', 'inbound', 'text', '2 packs please', 'received', ${now + 8}),
           ('imm_ack_r2', '${waId}', 'inbound', 'text', '2 packs Triphala Churna', 'received', ${now + 9});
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
    // 1. Price-only "₹150" leaves Triphala Churna qty=2 untouched (rejects model qty=99)
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_qty', '${waId}', 'batch_imm_qty_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the price for "Triphala Churna".', ${now}, ${now});
      INSERT INTO order_items (id, order_id, sku, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, hsn_code, gst_rate, created_at)
      VALUES ('item_imm_qty', 'ord_imm_qty', 'AYU-CLA-001', 'Triphala Churna', 'Triphala Churna', 2, 12000, 0, 24000, 'catalog', '3004 90 11', 0, ${now});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 99, estimatedUnitPricePaise: 15000, sourceMessageIds: ['imm_price_only'] }],
      issues: []
    });
    const rPriceOnly = await OrderProcessor.processBatch(d1, env, 'batch_imm_price_only', waId, ['imm_price_only']);
    assert.equal(rPriceOnly.status, 'placed');
    const rowPriceOnly = d1.sqlite.prepare('SELECT sku, name, raw_input_name, quantity, unit_price_paise FROM order_items WHERE order_id = ?').get('ord_imm_qty');
    assert.deepEqual({ ...rowPriceOnly }, {
      sku: 'AYU-CLA-001',
      name: 'Triphala Churna',
      raw_input_name: 'Triphala Churna',
      quantity: 2,
      unit_price_paise: 15000
    });

    // 2. "two packs please" leaves name="Triphala Churna", sku, and price=₹120 untouched (rejects model "Triphala" + ₹990)
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_name_price', '${waId}', 'batch_imm_np_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Triphala Churna".', ${now + 2}, ${now + 2});
      INSERT INTO order_items (id, order_id, sku, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, hsn_code, gst_rate, created_at)
      VALUES ('item_imm_np', 'ord_imm_name_price', 'AYU-CLA-001', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', '3004 90 11', 0, ${now + 2});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala', quantity: 2, estimatedUnitPricePaise: 99000, sourceMessageIds: ['imm_two_packs'] }],
      issues: []
    });
    const rTwoPacks = await OrderProcessor.processBatch(d1, env, 'batch_imm_two_packs', waId, ['imm_two_packs']);
    assert.equal(rTwoPacks.status, 'placed');
    const rowTwoPacks = d1.sqlite.prepare('SELECT sku, name, raw_input_name, quantity, unit_price_paise FROM order_items WHERE order_id = ?').get('ord_imm_name_price');
    assert.deepEqual({ ...rowTwoPacks }, {
      sku: 'AYU-CLA-001',
      name: 'Triphala Churna',
      raw_input_name: 'Triphala Churna',
      quantity: 2,
      unit_price_paise: 12000
    });

    // 3. Cross-item splicing: "Herbal Sleep Balm and Triphala Churna" drops "Herbal Churna" and "Triphala Sleep Balm"
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_splice', '${waId}', 'batch_imm_sp_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 3}, ${now + 3});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Churna', quantity: 1, estimatedUnitPricePaise: 30000, sourceMessageIds: ['imm_splice'] },
        { rawName: 'Triphala Sleep Balm', quantity: 1, estimatedUnitPricePaise: 30000, sourceMessageIds: ['imm_splice'] },
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['imm_splice'] },
        { rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 12000, sourceMessageIds: ['imm_splice'] }
      ],
      issues: []
    });
    const rSplice = await OrderProcessor.processBatch(d1, env, 'batch_imm_splice', waId, ['imm_splice']);
    assert.equal(rSplice.status, 'placed');
    const spliceNames = d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ? ORDER BY rowid').all('ord_imm_splice').map(r => r.raw_input_name);
    assert.deepEqual(spliceNames, ['Herbal Sleep Balm', 'Triphala Churna']);

    // 4. Per-item price pairing: "Triphala Churna ₹150 and Herbal Syrup ₹990" rejects swapped prices
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_swap', '${waId}', 'batch_imm_sw_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the price for "Triphala Churna".', ${now + 4}, ${now + 4});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_imm_sw', 'ord_imm_swap', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 4});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['imm_swap_prices'] },
        { rawName: 'Herbal Syrup', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['imm_swap_prices'] }
      ],
      issues: []
    });
    const rSwapped = await OrderProcessor.processBatch(d1, env, 'batch_imm_swapped', waId, ['imm_swap_prices']);
    assert.equal(rSwapped.status, 'clarification_needed', 'swapped per-item prices must be rejected');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id IN ('ord_imm_swap', ?)").run(rSwapped.orderId);

    // 5. Negated order ("Don't send 2 Triphala") on fresh & unreadable-draft inputs never places an order
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['imm_neg'] }],
      issues: []
    });
    const rNegFresh = await OrderProcessor.processBatch(d1, env, 'batch_imm_neg_fresh', waId, ['imm_neg']);
    assert.equal(rNegFresh.status, 'other_handled');
    assert.equal(rNegFresh.orderId, undefined);

    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_unr', '${waId}', 'batch_imm_unr_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 5}, ${now + 5});
    `);
    const rNegDraft = await OrderProcessor.processBatch(d1, env, 'batch_imm_neg_draft', waId, ['imm_neg']);
    assert.equal(rNegDraft.status, 'other_handled');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_imm_unr').status, 'clarification_needed');

    // 6. "She has fever and is on tablets" on unreadable draft routes to clinician symptom card
    const rIntakeSymp = await OrderProcessor.processBatch(d1, env, 'batch_imm_intake_symp', waId, ['imm_intake_symp']);
    assert.equal(rIntakeSymp.status, 'menu_handled');
    const intakeSympCard = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'batch_imm_intake_symp_menu_0'").get().payload_json).interactive;
    assert.match(intakeSympCard.body.text, /qualified clinician/);
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_imm_unr'").run();

    // 7. Draft-conflict terminal marker cancels any pending out_ack_<batchKey> atomically
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_imm_ack', '${waId}', 'batch_imm_ack_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Triphala Churna".', ${now + 7}, ${now + 7});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_imm_ack', 'ord_imm_ack', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 7});
      INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES ('out_pending_ack', 'out_ack_batch_imm_ack_loser', '${waId}', 'text', '{"text":"Your messages are being processed."}', 'pending', 0, ${now + 7}, ${now + 7}, ${now + 7});
    `);
    const ackPending = [];
    let ackBothStarted;
    const ackStarted = new Promise(resolve => { ackBothStarted = resolve; });
    AIGatewayService.extract = async (_env, input) => new Promise(resolve => {
      ackPending.push({ resolve, input });
      if (ackPending.length === 2) ackBothStarted();
    });
    const pWin = OrderProcessor.processBatch(d1, env, 'batch_imm_ack_winner', waId, ['imm_ack_r1']);
    const pLose = OrderProcessor.processBatch(d1, env, 'batch_imm_ack_loser', waId, ['imm_ack_r2']);
    await ackStarted;
    ackPending[0].resolve({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['imm_ack_r1'] }],
      issues: []
    });
    await pWin;
    ackPending[1].resolve({
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['imm_ack_r2'] }],
      issues: []
    });
    await pLose;
    assert.equal(d1.sqlite.prepare("SELECT status FROM outbox WHERE dedupe_key = 'out_ack_batch_imm_ack_loser'").get().status, 'cancelled');
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Negated-conjunction veto, mcg vs mg conflict, superset verified preservation, grouped commas, and 1-to-1 price pairing', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543227';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_v4', '${waId}', '+${waId}', 'V4 Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('v4_neg_conj', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala and 3 Dolo', 'received', ${now}),
           ('v4_neg_split', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala, send 3 Dolo', 'received', ${now + 1}),
           ('v4_balm_reply', '${waId}', 'inbound', 'text', 'Please send two packs of Herbal Sleep Balm', 'received', ${now + 2}),
           ('v4_dolo_mcg', '${waId}', 'inbound', 'text', 'Dolo 500 mcg', 'received', ${now + 3}),
           ('v4_balm_swap', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm ₹150 and Herbal Sleep Night Balm ₹990', 'received', ${now + 4}),
           ('v4_fresh_swap', '${waId}', 'inbound', 'text', 'Triphala Churna ₹150 and Herbal Syrup ₹990', 'received', ${now + 5}),
           ('v4_comma_price', '${waId}', 'inbound', 'text', 'Herbal Elixir ₹1,500', 'received', ${now + 6}),
           ('v4_neg_symp', '${waId}', 'inbound', 'text', 'No fever, cough or vomiting today', 'received', ${now + 7}),
           ('v4_intake_symp', '${waId}', 'inbound', 'text', 'She has fever and is on 2 tablets', 'received', ${now + 8});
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
    // 1. "Don't send 2 Triphala and 3 Dolo" -> negated_order, never places an order
    AIGatewayService.extract = async () => assert.fail('negated conjunction must not invoke AI');
    const rNegConj = await OrderProcessor.processBatch(d1, env, 'batch_v4_neg_conj', waId, ['v4_neg_conj']);
    assert.equal(rNegConj.status, 'other_handled');
    assert.equal(rNegConj.orderId, undefined);

    // 2. "Don't send 2 Triphala, send 3 Dolo" with errant AI returning BOTH -> vetoes Triphala, places ONLY 3 Dolo
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['v4_neg_split'] },
        { rawName: 'Dolo', quantity: 3, estimatedUnitPricePaise: 3000, sourceMessageIds: ['v4_neg_split'] }
      ],
      issues: []
    });
    const rNegSplit = await OrderProcessor.processBatch(d1, env, 'batch_v4_neg_split', waId, ['v4_neg_split']);
    assert.equal(rNegSplit.status, 'placed');
    const splitItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rNegSplit.orderId).map(r => ({ ...r }));
    assert.deepEqual(splitItems, [{ raw_input_name: 'Dolo', quantity: 3 }]);

    // 3. Verified Herbal Sleep Balm (qty 3) + Herbal Sleep Balm Advanced (qty 3) -> updates ONLY Herbal Sleep Balm to 2
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_v4_superset', '${waId}', 'batch_v4_sup_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Herbal Sleep Balm".', ${now + 2}, ${now + 2});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_v4_balm', 'ord_v4_superset', 'Herbal Sleep Balm', 'Herbal Sleep Balm', 3, 15000, 0, 45000, 'demo_estimate', 0, ${now + 2}),
             ('item_v4_adv', 'ord_v4_superset', 'Herbal Sleep Balm Advanced', 'Herbal Sleep Balm Advanced', 3, 25000, 0, 75000, 'demo_estimate', 0, ${now + 2});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 2, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v4_balm_reply'] },
        { rawName: 'Herbal Sleep Balm Advanced', quantity: 2, estimatedUnitPricePaise: 25000, sourceMessageIds: ['v4_balm_reply'] }
      ],
      issues: []
    });
    const rSuperset = await OrderProcessor.processBatch(d1, env, 'batch_v4_superset', waId, ['v4_balm_reply']);
    assert.equal(rSuperset.status, 'placed');
    assert.equal(rSuperset.orderId, 'ord_v4_superset');
    const supersetItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid').all('ord_v4_superset').map(r => ({ ...r }));
    assert.deepEqual(supersetItems, [
      { raw_input_name: 'Herbal Sleep Balm', quantity: 2 },
      { raw_input_name: 'Herbal Sleep Balm Advanced', quantity: 3 }
    ]);

    // 4. Dolo 500 mcg vs Dolo 500 mg draft must conflict (separate order)
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_v4_mg', '${waId}', 'batch_v4_mg_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Dolo 500 mg".', ${now + 3}, ${now + 3});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_v4_mg', 'ord_v4_mg', 'Dolo 500 mg', 'Dolo 500 mg', 1, 3000, 0, 3000, 'demo_estimate', 0, ${now + 3});
    `);
    AIGatewayService.extract = async (_env, input) => {
      assert.equal(input.draftContext, undefined, 'Dolo 500 mcg must conflict with Dolo 500 mg');
      return {
        intent: 'order',
        items: [{ rawName: 'Dolo 500 mcg', quantity: 1, estimatedUnitPricePaise: 3500, sourceMessageIds: ['v4_dolo_mcg'] }],
        issues: []
      };
    };
    const rMcg = await OrderProcessor.processBatch(d1, env, 'batch_v4_mcg', waId, ['v4_dolo_mcg']);
    assert.equal(rMcg.status, 'placed');
    assert.notEqual(rMcg.orderId, 'ord_v4_mg');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_v4_mg'").run();

    // 5. 1-to-1 best-clause price pairing: "Herbal Sleep Balm ₹150 and Herbal Sleep Night Balm ₹990" rejects swapped prices
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_v4_night', '${waId}', 'batch_v4_night_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Could not identify one of the requested items ("unreadable"). Please clarify the product name.', ${now + 4}, ${now + 4});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['v4_balm_swap'] },
        { rawName: 'Herbal Sleep Night Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v4_balm_swap'] }
      ],
      issues: []
    });
    const rNightSwap = await OrderProcessor.processBatch(d1, env, 'batch_v4_night_swap', waId, ['v4_balm_swap']);
    assert.equal(rNightSwap.status, 'clarification_needed', '1-to-1 clause pairing must reject swapped prices');

    // 6. Unreadable draft + "Triphala Churna ₹150 and Herbal Syrup ₹990" accepts draft resolution and rejects swapped prices;
    //    Fresh order with swapped prices also stays clarification_needed;
    //    "Herbal Elixir ₹1,500" parses grouped comma as 150000 paise (not ₹1).
    AIGatewayService.extract = async (_env, input) => {
      assert.ok(input.draftContext, 'currency-bearing reply on unreadable draft must pass draftContext');
      return {
        intent: 'order',
        items: [
          { rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['v4_fresh_swap'] },
          { rawName: 'Herbal Syrup', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v4_fresh_swap'] }
        ],
        issues: []
      };
    };
    const rDraftSwap = await OrderProcessor.processBatch(d1, env, 'batch_v4_draft_swap', waId, ['v4_fresh_swap']);
    assert.equal(rDraftSwap.status, 'clarification_needed');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_v4_night'").run();

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['v4_fresh_swap'] },
        { rawName: 'Herbal Syrup', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v4_fresh_swap'] }
      ],
      issues: []
    });
    const rFreshSwap = await OrderProcessor.processBatch(d1, env, 'batch_v4_fresh_swap', waId, ['v4_fresh_swap']);
    assert.equal(rFreshSwap.status, 'clarification_needed', 'fresh order with swapped prices must not place');

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Herbal Elixir', quantity: 1, estimatedUnitPricePaise: 150000, sourceMessageIds: ['v4_comma_price'] }],
      issues: []
    });
    const rCommaPrice = await OrderProcessor.processBatch(d1, env, 'batch_v4_comma_price', waId, ['v4_comma_price']);
    assert.equal(rCommaPrice.status, 'placed', '₹1,500 must parse as 150000 paise');
    assert.equal(d1.sqlite.prepare('SELECT unit_price_paise FROM order_items WHERE order_id = ?').get(rCommaPrice.orderId).unit_price_paise, 150000);

    // 7. "No fever, cough or vomiting today" with errant AI returning "Fever" -> vetoed, never placed
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Fever', quantity: 1, estimatedUnitPricePaise: 10000, sourceMessageIds: ['v4_neg_symp'] }],
      issues: []
    });
    const rNegSymp = await OrderProcessor.processBatch(d1, env, 'batch_v4_neg_symp', waId, ['v4_neg_symp']);
    assert.equal(rNegSymp.status, 'other_handled');
    assert.equal(rNegSymp.orderId, undefined);

    // 8. "She has fever and is on 2 tablets" -> clinician symptom card (not purchase)
    AIGatewayService.extract = async () => assert.fail('symptom + "is on 2 tablets" must route to clinician card without invoking AI');
    const rIntakeSymp = await OrderProcessor.processBatch(d1, env, 'batch_v4_intake_symp', waId, ['v4_intake_symp']);
    assert.equal(rIntakeSymp.status, 'menu_handled');
    const card = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'batch_v4_intake_symp_menu_0'").get().payload_json).interactive;
    assert.match(card.body.text, /qualified clinician/);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Structural hardening: stock-question non-affirmation, polite reset, draft+media veto, period/cross-msg price, omitted estimate, fresh strength check', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543228';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_v5', '${waId}', '+${waId}', 'V5 Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('v5_stock_neg', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala. Do you stock Triphala Churna? Send 1 Ashwagandha.', 'received', ${now}),
           ('v5_stock_neg_only', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala. Do you stock Triphala Churna?', 'received', ${now}),
           ('v5_polite_reset', '${waId}', 'inbound', 'text', 'Don''t send 2 Triphala, could you send 3 Dolo?', 'received', ${now + 1}),
           ('v5_draft_neg', '${waId}', 'inbound', 'text', 'Don''t send Triphala, send 2 Ashwagandha', 'received', ${now + 2}),
           ('v5_adv_reply', '${waId}', 'inbound', 'text', 'Please send two packs of Herbal Sleep Balm Advanced', 'received', ${now + 3}),
           ('v5_fresh_mcg', '${waId}', 'inbound', 'text', 'Send 2 tablets of Dolo 500 mcg', 'received', ${now + 4}),
           ('v5_period_prices', '${waId}', 'inbound', 'text', 'Send Herbal Sleep Balm ₹150. Send Herbal Sleep Night Balm ₹990.', 'received', ${now + 5}),
           ('v5_price_msg', '${waId}', 'inbound', 'text', 'Send Herbal Elixir ₹1,500', 'received', ${now + 6}),
           ('v5_thanks_msg', '${waId}', 'inbound', 'text', 'Thanks', 'received', ${now + 7}),
           ('v5_omitted_est', '${waId}', 'inbound', 'text', 'Herbal Elixir ₹1,500', 'received', ${now + 8}),
           ('v5_she_contraction', '${waId}', 'inbound', 'text', 'She''s on 2 tablets for fever', 'received', ${now + 9}),
           ('v5_dose_phrasing', '${waId}', 'inbound', 'text', 'Her dose is 2 tablets for fever', 'received', ${now + 10}),
           ('v5_media_neg', '${waId}', 'inbound', 'image', 'Don''t send 2 Triphala', 'received', ${now + 11});
    UPDATE messages SET media_r2_key = 'rx_v5.jpg', media_mime = 'image/jpeg' WHERE id = 'v5_media_neg';
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: {
      async get(key) {
        return key === 'rx_v5.jpg'
          ? { size: 4, httpMetadata: { contentType: 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
          : null;
      }
    },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const origExtract = AIGatewayService.extract;
  try {
    // 1. Stock question does not rescue negated item:
    //    (a) standalone "Don't send 2 Triphala. Do you stock Triphala Churna?" -> menu_handled, 0 orders
    //    (b) with an affirmative second item, errant AI returning Triphala + Ashwagandha vetoes Triphala and places ONLY Ashwagandha
    const rStockNegOnly = await OrderProcessor.processBatch(d1, env, 'batch_v5_stock_neg_only', waId, ['v5_stock_neg_only']);
    assert.equal(rStockNegOnly.status, 'menu_handled');
    assert.equal(rStockNegOnly.orderId, undefined);

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['v5_stock_neg'] },
        { rawName: 'Ashwagandha', quantity: 1, estimatedUnitPricePaise: 20000, sourceMessageIds: ['v5_stock_neg'] }
      ],
      issues: []
    });
    const rStockNeg = await OrderProcessor.processBatch(d1, env, 'batch_v5_stock_neg', waId, ['v5_stock_neg']);
    assert.equal(rStockNeg.status, 'placed');
    const stockNegItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rStockNeg.orderId).map(r => ({ ...r }));
    assert.deepEqual(stockNegItems, [{ raw_input_name: 'Ashwagandha', quantity: 1 }]);

    // 2. Polite imperative resets negation: "Don't send 2 Triphala, could you send 3 Dolo?" -> places ONLY 3 Dolo
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['v5_polite_reset'] },
        { rawName: 'Dolo', quantity: 3, estimatedUnitPricePaise: 3000, sourceMessageIds: ['v5_polite_reset'] }
      ],
      issues: []
    });
    const rPolite = await OrderProcessor.processBatch(d1, env, 'batch_v5_polite', waId, ['v5_polite_reset']);
    assert.equal(rPolite.status, 'placed');
    const politeItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rPolite.orderId).map(r => ({ ...r }));
    assert.deepEqual(politeItems, [{ raw_input_name: 'Dolo', quantity: 3 }]);

    // 3. Draft carry-forward veto: draft has Triphala Churna + Ashwagandha -> "Don't send Triphala, send 2 Ashwagandha" removes Triphala from final bill
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_v5_draft_veto', '${waId}', 'batch_v5_dv_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Ashwagandha".', ${now + 2}, ${now + 2});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_v5_dv_tri', 'ord_v5_draft_veto', 'Triphala Churna', 'Triphala Churna', 1, 12000, 0, 12000, 'catalog', 0, ${now + 2}),
             ('item_v5_dv_ash', 'ord_v5_draft_veto', 'Ashwagandha', 'Ashwagandha', 1, 20000, 0, 20000, 'catalog', 0, ${now + 2});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 1, estimatedUnitPricePaise: 12000, sourceMessageIds: ['v5_draft_neg'] },
        { rawName: 'Ashwagandha', quantity: 2, estimatedUnitPricePaise: 20000, sourceMessageIds: ['v5_draft_neg'] }
      ],
      issues: []
    });
    const rDraftVeto = await OrderProcessor.processBatch(d1, env, 'batch_v5_draft_veto', waId, ['v5_draft_neg']);
    assert.equal(rDraftVeto.status, 'placed');
    const draftVetoItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all('ord_v5_draft_veto').map(r => ({ ...r }));
    assert.deepEqual(draftVetoItems, [{ raw_input_name: 'Ashwagandha', quantity: 2 }]);

    // 4. Symmetric verified-item matching: "Herbal Sleep Balm Advanced" does NOT mutate "Herbal Sleep Balm" (stays qty 3)
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_v5_sym', '${waId}', 'batch_v5_sym_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity/unit for "Herbal Sleep Balm Advanced".', ${now + 3}, ${now + 3});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_v5_sym_b', 'ord_v5_sym', 'Herbal Sleep Balm', 'Herbal Sleep Balm', 3, 15000, 0, 45000, 'demo_estimate', 0, ${now + 3}),
             ('item_v5_sym_a', 'ord_v5_sym', 'Herbal Sleep Balm Advanced', 'Herbal Sleep Balm Advanced', 3, 25000, 0, 75000, 'demo_estimate', 0, ${now + 3});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 2, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v5_adv_reply'] },
        { rawName: 'Herbal Sleep Balm Advanced', quantity: 2, estimatedUnitPricePaise: 25000, sourceMessageIds: ['v5_adv_reply'] }
      ],
      issues: []
    });
    const rSym = await OrderProcessor.processBatch(d1, env, 'batch_v5_sym', waId, ['v5_adv_reply']);
    assert.equal(rSym.status, 'placed');
    const symItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid').all('ord_v5_sym').map(r => ({ ...r }));
    assert.deepEqual(symItems, [
      { raw_input_name: 'Herbal Sleep Balm', quantity: 3 },
      { raw_input_name: 'Herbal Sleep Balm Advanced', quantity: 2 }
    ]);

    // 5. Fresh-order strength grounding: "Send 2 tablets of Dolo 500 mcg" rejects errant "Dolo 500 mg"
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Dolo 500 mg', quantity: 2, estimatedUnitPricePaise: 3000, sourceMessageIds: ['v5_fresh_mcg'] }],
      issues: []
    });
    const rFreshMcg = await OrderProcessor.processBatch(d1, env, 'batch_v5_fresh_mcg', waId, ['v5_fresh_mcg']);
    assert.equal(rFreshMcg.status, 'clarification_needed', 'fresh order must reject mismatched 500 mg on 500 mcg input');
    assert.match(d1.sqlite.prepare('SELECT notes FROM orders WHERE id = ?').get(rFreshMcg.orderId).notes, /strength/i);
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rFreshMcg.orderId);

    // 6. Period splitting + 1-to-1 price pairing: "Send Herbal Sleep Balm ₹150. Send Herbal Sleep Night Balm ₹990." rejects swapped prices
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['v5_period_prices'] },
        { rawName: 'Herbal Sleep Night Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['v5_period_prices'] }
      ],
      issues: []
    });
    const rPeriodSwap = await OrderProcessor.processBatch(d1, env, 'batch_v5_period_swap', waId, ['v5_period_prices']);
    assert.equal(rPeriodSwap.status, 'clarification_needed', 'period-split clauses must reject swapped prices');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rPeriodSwap.orderId);

    // 7. Cross-message price bypass prevention: citing "Thanks" cannot bypass price check on "Send Herbal Elixir ₹1,500"
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Herbal Elixir', quantity: 1, estimatedUnitPricePaise: 5000, sourceMessageIds: ['v5_thanks_msg'] }],
      issues: []
    });
    const rCrossMsg = await OrderProcessor.processBatch(d1, env, 'batch_v5_cross_msg', waId, ['v5_price_msg', 'v5_thanks_msg']);
    assert.equal(rCrossMsg.status, 'clarification_needed', 'citing separate "Thanks" message must not bypass stated price check');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rCrossMsg.orderId);

    // 8. Omitted estimatedUnitPricePaise on "Herbal Elixir ₹1,500" must NOT silently place at ₹100 demo fallback
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Herbal Elixir', quantity: 1, sourceMessageIds: ['v5_omitted_est'] }],
      issues: []
    });
    const rOmittedEst = await OrderProcessor.processBatch(d1, env, 'batch_v5_omitted_est', waId, ['v5_omitted_est']);
    assert.equal(rOmittedEst.status, 'clarification_needed', 'omitted estimate on price-stated item must not silently fall back to ₹100');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rOmittedEst.orderId);

    // 9. Media + negated caption veto: image + "Don't send 2 Triphala" vetoes Triphala even with mediaBuffers.length > 0
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['v5_media_neg'] },
        { rawName: 'Ashwagandha Tablets', quantity: 1, estimatedUnitPricePaise: 20000, sourceMessageIds: ['v5_media_neg'] }
      ],
      issues: []
    });
    const rMediaNeg = await OrderProcessor.processBatch(d1, env, 'batch_v5_media_neg', waId, ['v5_media_neg']);
    assert.equal(rMediaNeg.status, 'placed');
    const mediaNegItems = d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all(rMediaNeg.orderId).map(r => r.raw_input_name);
    assert.deepEqual(mediaNegItems, ['Ashwagandha Tablets']);

    // 10. Contraction & dose phrasing route to clinician symptom card
    AIGatewayService.extract = async () => assert.fail('contraction/dose intake must route to clinician card without AI');
    for (const [key, msgId] of [['batch_v5_she', 'v5_she_contraction'], ['batch_v5_dose', 'v5_dose_phrasing']]) {
      const rCard = await OrderProcessor.processBatch(d1, env, key, waId, [msgId]);
      assert.equal(rCard.status, 'menu_handled');
      const card = JSON.parse(d1.sqlite.prepare(`SELECT payload_json FROM outbox WHERE dedupe_key = '${key}_menu_0'`).get().payload_json).interactive;
      assert.match(card.body.text, /qualified clinician/);
    }
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Regression suite: coordinated items, bare-qty multi-msg guard, partial draft outbox, pronoun/cancel negation, lakh commas, intake phrasing', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543229';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_reg', '${waId}', '+${waId}', 'Regression Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('reg_coord_and', '${waId}', 'inbound', 'text', 'Send Blue Notebook and Red Pen', 'received', ${now}),
           ('reg_coord_comma', '${waId}', 'inbound', 'text', 'Send 2 Blue Notebook, Red Pen', 'received', ${now + 1}),
           ('reg_coord_cold', '${waId}', 'inbound', 'text', 'Send Cold and Cough Syrup', 'received', ${now + 2}),
           ('reg_coord_splice', '${waId}', 'inbound', 'text', 'Send 2 Blue Notebook. Send 2 Red Pen', 'received', ${now + 3}),
           ('reg_bare_2', '${waId}', 'inbound', 'text', '2', 'received', ${now + 4}),
           ('reg_bare_please', '${waId}', 'inbound', 'text', 'please', 'received', ${now + 5}),
           ('reg_bare_thanks', '${waId}', 'inbound', 'text', 'thanks', 'received', ${now + 6}),
           ('reg_rm_dont', '${waId}', 'inbound', 'text', 'Don''t send Triphala', 'received', ${now + 7}),
           ('reg_rm_cancel', '${waId}', 'inbound', 'text', 'Cancel Triphala', 'received', ${now + 8}),
           ('reg_rm_remove', '${waId}', 'inbound', 'text', 'Remove Ashwagandha', 'received', ${now + 9}),
           ('reg_pron_it', '${waId}', 'inbound', 'text', 'Please send 2 Triphala. Actually, don''t send it', 'received', ${now + 10}),
           ('reg_pron_that', '${waId}', 'inbound', 'text', 'Please send 2 Triphala. Actually, don''t send that', 'received', ${now + 11}),
           ('reg_pron_cancel', '${waId}', 'inbound', 'text', 'Please send 2 Triphala. Cancel it', 'received', ${now + 12}),
           ('reg_pron_two', '${waId}', 'inbound', 'text', 'Please send 2 Blue Notebook. Please send 2 Red Pen. Actually, don''t send it', 'received', ${now + 13}),
           ('reg_lakh_rs', '${waId}', 'inbound', 'text', 'Send Herbal Elixir Rs. 1,50,000', 'received', ${now + 14}),
           ('reg_lakh_inr', '${waId}', 'inbound', 'text', 'Herbal Elixir ₹1,50,000', 'received', ${now + 15}),
           ('reg_doc_told', '${waId}', 'inbound', 'text', 'Doctor told me to take 2 tablets', 'received', ${now + 16}),
           ('reg_prescribed', '${waId}', 'inbound', 'text', 'prescribed me to take 2 tablets', 'received', ${now + 17}),
           ('reg_media_1', '${waId}', 'inbound', 'image', 'Do not send what''s in the image', 'received', ${now + 18}),
           ('reg_media_2', '${waId}', 'inbound', 'image', 'don''t send the attachment', 'received', ${now + 19}),
           ('reg_media_3', '${waId}', 'inbound', 'image', 'don''t send what''s in the photo', 'received', ${now + 20}),
           ('reg_media_4', '${waId}', 'inbound', 'image', 'don''t send what''s in the picture', 'received', ${now + 21});
    UPDATE messages SET media_r2_key = 'rx_reg.jpg', media_mime = 'image/jpeg'
      WHERE id IN ('reg_media_1', 'reg_media_2', 'reg_media_3', 'reg_media_4');
  `);

  const env = {
    DB: d1,
    MEDIA_BUCKET: {
      async get(key) {
        return key === 'rx_reg.jpg'
          ? { size: 4, httpMetadata: { contentType: 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
          : null;
      }
    },
    AI_GATEWAY_API_KEY: 'test_key',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev',
    MOCK_OUTBOUND: 'true'
  };

  const origExtract = AIGatewayService.extract;
  try {
    // 1a. "Send Blue Notebook and Red Pen" grounds & places both items cleanly
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Notebook', quantity: 1, estimatedUnitPricePaise: 5000, sourceMessageIds: ['reg_coord_and'] },
        { rawName: 'Red Pen', quantity: 1, estimatedUnitPricePaise: 2000, sourceMessageIds: ['reg_coord_and'] }
      ],
      issues: []
    });
    const rCoordAnd = await OrderProcessor.processBatch(d1, env, 'batch_reg_coord_and', waId, ['reg_coord_and']);
    assert.equal(rCoordAnd.status, 'placed');
    const coordAndOrder = d1.sqlite.prepare('SELECT status, total_paise FROM orders WHERE id = ?').get(rCoordAnd.orderId);
    assert.equal(coordAndOrder.status, 'placed');
    assert.equal(coordAndOrder.total_paise, 7000);
    const coordAndItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid')
      .all(rCoordAnd.orderId).map(r => ({ ...r }));
    assert.deepEqual(coordAndItems, [
      { raw_input_name: 'Blue Notebook', quantity: 1 },
      { raw_input_name: 'Red Pen', quantity: 1 }
    ]);
    const coordAndOutbox = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key LIKE ?").get(`out_placed_${rCoordAnd.orderId}%`).payload_json);
    assert.match(coordAndOutbox.text, /Blue Notebook/);
    assert.match(coordAndOutbox.text, /Red Pen/);

    // 1b. "Send 2 Blue Notebook, Red Pen" grounds & places both items cleanly
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Notebook', quantity: 2, estimatedUnitPricePaise: 5000, sourceMessageIds: ['reg_coord_comma'] },
        { rawName: 'Red Pen', quantity: 1, estimatedUnitPricePaise: 2000, sourceMessageIds: ['reg_coord_comma'] }
      ],
      issues: []
    });
    const rCoordComma = await OrderProcessor.processBatch(d1, env, 'batch_reg_coord_comma', waId, ['reg_coord_comma']);
    assert.equal(rCoordComma.status, 'placed');
    const coordCommaItems = d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid')
      .all(rCoordComma.orderId).map(r => ({ ...r }));
    assert.deepEqual(coordCommaItems, [
      { raw_input_name: 'Blue Notebook', quantity: 2 },
      { raw_input_name: 'Red Pen', quantity: 1 }
    ]);

    // 1c. "Send Cold and Cough Syrup" preserves compound "and" product name
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Cold and Cough Syrup', quantity: 1, estimatedUnitPricePaise: 14000, sourceMessageIds: ['reg_coord_cold'] }],
      issues: []
    });
    const rCold = await OrderProcessor.processBatch(d1, env, 'batch_reg_cold', waId, ['reg_coord_cold']);
    assert.equal(rCold.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all(rCold.orderId).map(r => r.raw_input_name),
      ['Cold and Cough Syrup']
    );

    // 1d. "Send 2 Blue Notebook. Send 2 Red Pen" still rejects fabricated "Blue Pen"
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Pen', quantity: 2, estimatedUnitPricePaise: 5000, sourceMessageIds: ['reg_coord_splice'] },
        { rawName: 'Red Pen', quantity: 2, estimatedUnitPricePaise: 2000, sourceMessageIds: ['reg_coord_splice'] }
      ],
      issues: []
    });
    const rSplice = await OrderProcessor.processBatch(d1, env, 'batch_reg_splice', waId, ['reg_coord_splice']);
    assert.equal(rSplice.status, 'clarification_needed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all(rSplice.orderId).map(r => r.raw_input_name),
      ['Red Pen']
    );
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rSplice.orderId);

    // 2. Multi-message bare-quantity bypass: ["2", "please"] and ["2", "thanks"] on 2-item draft MUST stay clarification_needed
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_reg_2item', '${waId}', 'batch_reg_2item_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity for "Triphala"; Please clarify the quantity for "Ashwagandha"', ${now + 4}, ${now + 4});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_reg_tri', 'ord_reg_2item', 'Triphala', 'Triphala', 1, 12000, 0, 12000, 'demo_estimate', 0, ${now + 4}),
             ('item_reg_ash', 'ord_reg_2item', 'Ashwagandha', 'Ashwagandha', 1, 20000, 0, 20000, 'demo_estimate', 0, ${now + 4});
    `);
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['reg_bare_2'] },
        { rawName: 'Ashwagandha', quantity: 2, estimatedUnitPricePaise: 20000, sourceMessageIds: ['reg_bare_please'] }
      ],
      issues: []
    });
    for (const [bKey, fillerId] of [['batch_reg_bare_please', 'reg_bare_please'], ['batch_reg_bare_thanks', 'reg_bare_thanks']]) {
      const rBare = await OrderProcessor.processBatch(d1, env, bKey, waId, ['reg_bare_2', fillerId]);
      assert.equal(rBare.status, 'clarification_needed');
      assert.equal(rBare.orderId, 'ord_reg_2item');
      assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_reg_2item').status, 'clarification_needed');
      assert.deepEqual(
        d1.sqlite.prepare('SELECT quantity FROM order_items WHERE order_id = ? ORDER BY rowid').all('ord_reg_2item').map(r => r.quantity),
        [1, 1]
      );
      const clarOutbox = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox WHERE dedupe_key = ?').get(`out_clarification_${bKey}`).payload_json);
      assert.match(clarOutbox.text, /Triphala/);
      assert.match(clarOutbox.text, /Ashwagandha/);
    }

    // 3. Partial draft removal outbox reply: "Don't send Triphala" removes Triphala and sends removal + remaining question (NOT "No order was placed")
    AIGatewayService.extract = async () => assert.fail('standalone draft negation must not invoke AI');
    const rPartialRm = await OrderProcessor.processBatch(d1, env, 'batch_reg_partial_rm', waId, ['reg_rm_dont']);
    assert.equal(rPartialRm.status, 'clarification_needed');
    assert.equal(rPartialRm.orderId, 'ord_reg_2item');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all('ord_reg_2item').map(r => r.raw_input_name),
      ['Ashwagandha']
    );
    const partialOutbox = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_batch_reg_partial_rm'").get().payload_json);
    assert.match(partialOutbox.text, /Removed Triphala/);
    assert.match(partialOutbox.text, /Please clarify the quantity for "Ashwagandha"/);
    assert.doesNotMatch(partialOutbox.text, /No order was placed/);
    assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = 'out_other_batch_reg_partial_rm'").get().n, 0);

    // 3b & 4b. Product-scoped "Remove Ashwagandha" removes the last item -> status=cancelled + out_other "No order was placed"
    const rCancelLast = await OrderProcessor.processBatch(d1, env, 'batch_reg_cancel_last', waId, ['reg_rm_remove']);
    assert.equal(rCancelLast.status, 'cancelled');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_reg_2item').status, 'cancelled');
    assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?').get('ord_reg_2item').n, 0);
    const cancelLastOutbox = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_other_batch_reg_cancel_last'").get().payload_json);
    assert.match(cancelLastOutbox.interactive.body.text, /^No order was placed/);

    // 3c. Product-scoped "Cancel Triphala" on a fresh 2-item draft removes Triphala cleanly with clarification outbox
    d1.sqlite.exec(`
      INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
      VALUES ('ord_reg_cancel_tri', '${waId}', 'batch_reg_ct_orig', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
        'Please clarify the quantity for "Triphala"; Please clarify the quantity for "Ashwagandha"', ${now + 8}, ${now + 8});
      INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
      VALUES ('item_reg_ct1', 'ord_reg_cancel_tri', 'Triphala', 'Triphala', 1, 12000, 0, 12000, 'demo_estimate', 0, ${now + 8}),
             ('item_reg_ct2', 'ord_reg_cancel_tri', 'Ashwagandha', 'Ashwagandha', 1, 20000, 0, 20000, 'demo_estimate', 0, ${now + 8});
    `);
    const rCancelTri = await OrderProcessor.processBatch(d1, env, 'batch_reg_cancel_tri', waId, ['reg_rm_cancel']);
    assert.equal(rCancelTri.status, 'clarification_needed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all('ord_reg_cancel_tri').map(r => r.raw_input_name),
      ['Ashwagandha']
    );
    const cancelTriOutbox = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_batch_reg_cancel_tri'").get().payload_json);
    assert.match(cancelTriOutbox.text, /Removed Triphala/);
    assert.match(cancelTriOutbox.text, /Ashwagandha/);
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_reg_cancel_tri'").run();

    // 4a. Pronoun negation ("don't send it", "don't send that", "cancel it") negates preceding product
    for (const [bKey, msgId] of [
      ['batch_reg_pron_it', 'reg_pron_it'],
      ['batch_reg_pron_that', 'reg_pron_that'],
      ['batch_reg_pron_cancel', 'reg_pron_cancel']
    ]) {
      AIGatewayService.extract = async () => ({
        intent: 'order',
        items: [{ rawName: 'Triphala', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: [msgId] }],
        issues: []
      });
      const rPron = await OrderProcessor.processBatch(d1, env, bKey, waId, [msgId]);
      assert.equal(rPron.status, 'other_handled', `${msgId} must be negated`);
      assert.equal(rPron.orderId, undefined);
      const pronOutbox = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox WHERE dedupe_key = ?').get(`out_other_${bKey}`).payload_json);
      assert.match(pronOutbox.interactive.body.text, /^No order was placed/);
    }

    // 4a-2. Pronoun negation only negates the immediately preceding product clause
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Notebook', quantity: 2, estimatedUnitPricePaise: 5000, sourceMessageIds: ['reg_pron_two'] },
        { rawName: 'Red Pen', quantity: 2, estimatedUnitPricePaise: 2000, sourceMessageIds: ['reg_pron_two'] }
      ],
      issues: []
    });
    const rPronTwo = await OrderProcessor.processBatch(d1, env, 'batch_reg_pron_two', waId, ['reg_pron_two']);
    assert.equal(rPronTwo.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rPronTwo.orderId).map(r => ({ ...r })),
      [{ raw_input_name: 'Blue Notebook', quantity: 2 }]
    );

    // 4c. Blanket media negation variants with attached image -> other_handled, 0 orders
    for (const [idx, msgId] of ['reg_media_1', 'reg_media_2', 'reg_media_3', 'reg_media_4'].entries()) {
      const bKey = `batch_reg_media_${idx}`;
      AIGatewayService.extract = async () => ({
        intent: 'order',
        items: [{ rawName: 'Triphala', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: [msgId] }],
        issues: []
      });
      const rMedia = await OrderProcessor.processBatch(d1, env, bKey, waId, [msgId]);
      assert.equal(rMedia.status, 'other_handled', `${msgId} must trigger blanket negation`);
      assert.equal(rMedia.orderId, undefined);
    }

    // 5a. Indian lakh/crore comma normalization: "Rs. 1,50,000" / "₹1,50,000" -> 15000000 paise (rejects 100 paise)
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Herbal Elixir', quantity: 1, estimatedUnitPricePaise: 100, sourceMessageIds: ['reg_lakh_rs'] }],
      issues: []
    });
    const rLakhWrong = await OrderProcessor.processBatch(d1, env, 'batch_reg_lakh_wrong', waId, ['reg_lakh_rs']);
    assert.equal(rLakhWrong.status, 'clarification_needed', '100 paise must be rejected for Rs. 1,50,000');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rLakhWrong.orderId);

    for (const [bKey, msgId] of [['batch_reg_lakh_rs', 'reg_lakh_rs'], ['batch_reg_lakh_inr', 'reg_lakh_inr']]) {
      AIGatewayService.extract = async () => ({
        intent: 'order',
        items: [{ rawName: 'Herbal Elixir', quantity: 1, estimatedUnitPricePaise: 15000000, sourceMessageIds: [msgId] }],
        issues: []
      });
      const rLakhOk = await OrderProcessor.processBatch(d1, env, bKey, waId, [msgId]);
      assert.equal(rLakhOk.status, 'placed');
      const lakhItem = d1.sqlite.prepare('SELECT unit_price_paise, total_paise FROM order_items WHERE order_id = ?').get(rLakhOk.orderId);
      assert.equal(lakhItem.unit_price_paise, 15000000);
      assert.equal(lakhItem.total_paise, 15000000);
      const lakhOutbox = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox WHERE dedupe_key LIKE ?').get(`out_placed_${rLakhOk.orderId}%`).payload_json);
      assert.match(lakhOutbox.text, /150,?000/);
    }

    // 5b. Doctor/prescription intake phrasing routes to clinician symptom notice without invoking AI
    AIGatewayService.extract = async () => assert.fail('doctor/prescription intake phrasing must route to clinician card without AI');
    for (const [bKey, msgId] of [['batch_reg_doc', 'reg_doc_told'], ['batch_reg_rx', 'reg_prescribed']]) {
      const rDoc = await OrderProcessor.processBatch(d1, env, bKey, waId, [msgId]);
      assert.equal(rDoc.status, 'menu_handled');
      const card = JSON.parse(d1.sqlite.prepare(`SELECT payload_json FROM outbox WHERE dedupe_key = '${bKey}_menu_0'`).get().payload_json).interactive;
      assert.match(card.body.text, /qualified clinician/);
    }
  } finally {
    AIGatewayService.extract = origExtract;
  }
});

test('Regression suite 2: relative multi-clause fresh orders, comma without space, plural/singular pronoun draft cancel, self-negated intent:other, Wait lead-in', async () => {
  const d1 = createRealD1();
  const now = Math.floor(Date.now() / 1000);
  const waId = '919876543230';

  d1.sqlite.exec(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_reg2', '${waId}', '+${waId}', 'Regression2 Test', ${now}, ${now + 86400}, 1, ${now}, ${now});

    INSERT INTO messages (id, customer_wa_id, direction, type, body, status, created_at)
    VALUES ('r2_balm_noverb', '${waId}', 'inbound', 'text', 'Herbal Sleep Balm ₹150 and Herbal Sleep Night Balm ₹990', 'received', ${now}),
           ('r2_blue_red_noverb', '${waId}', 'inbound', 'text', 'Blue Notebook and Red Pen', 'received', ${now + 1}),
           ('r2_cold_1bot', '${waId}', 'inbound', 'text', 'Cold and Cough Syrup 1 bottle', 'received', ${now + 2}),
           ('r2_newline', '${waId}', 'inbound', 'text', 'Send 2 Blue Notebook
Red Pen', 'received', ${now + 3}),
           ('r2_msg_a', '${waId}', 'inbound', 'text', 'Send 2 Blue Notebook', 'received', ${now + 4}),
           ('r2_msg_b', '${waId}', 'inbound', 'text', 'Red Pen', 'received', ${now + 5}),
           ('r2_nospace_comma', '${waId}', 'inbound', 'text', 'Send Blue Notebook,Red Pen', 'received', ${now + 6}),
           ('r2_question_mix', '${waId}', 'inbound', 'text', 'What is Triphala? Send 2 Dolo', 'received', ${now + 7}),
           ('r2_cancel_both', '${waId}', 'inbound', 'text', 'Cancel both', 'received', ${now + 8}),
           ('r2_dont_them', '${waId}', 'inbound', 'text', 'Don''t send them', 'received', ${now + 9}),
           ('r2_cancel_it', '${waId}', 'inbound', 'text', 'Cancel it', 'received', ${now + 10}),
           ('r2_self_neg_other', '${waId}', 'inbound', 'text', 'Please send 2 Triphala. Actually, don''t send it', 'received', ${now + 11}),
           ('r2_wait_dont', '${waId}', 'inbound', 'text', 'Wait don''t send Triphala', 'received', ${now + 12});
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
    // 1a. "Herbal Sleep Balm ₹150 and Herbal Sleep Night Balm ₹990" (no "Send") places with matching prices & rejects swapped
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['r2_balm_noverb'] },
        { rawName: 'Herbal Sleep Night Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['r2_balm_noverb'] }
      ],
      issues: []
    });
    const rBalmSwapped = await OrderProcessor.processBatch(d1, env, 'b_r2_balm_swap', waId, ['r2_balm_noverb']);
    assert.equal(rBalmSwapped.status, 'clarification_needed');
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(rBalmSwapped.orderId);

    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Herbal Sleep Balm', quantity: 1, estimatedUnitPricePaise: 15000, sourceMessageIds: ['r2_balm_noverb'] },
        { rawName: 'Herbal Sleep Night Balm', quantity: 1, estimatedUnitPricePaise: 99000, sourceMessageIds: ['r2_balm_noverb'] }
      ],
      issues: []
    });
    const rBalmOk = await OrderProcessor.processBatch(d1, env, 'b_r2_balm_ok', waId, ['r2_balm_noverb']);
    assert.equal(rBalmOk.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name, unit_price_paise FROM order_items WHERE order_id = ? ORDER BY rowid')
        .all(rBalmOk.orderId).map(r => ({ ...r })),
      [
        { raw_input_name: 'Herbal Sleep Balm', unit_price_paise: 15000 },
        { raw_input_name: 'Herbal Sleep Night Balm', unit_price_paise: 99000 }
      ]
    );

    // 1b. "Blue Notebook and Red Pen" (no verb, no digit) places both items
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Notebook', quantity: 1, estimatedUnitPricePaise: 5000, sourceMessageIds: ['r2_blue_red_noverb'] },
        { rawName: 'Red Pen', quantity: 1, estimatedUnitPricePaise: 2000, sourceMessageIds: ['r2_blue_red_noverb'] }
      ],
      issues: []
    });
    const rNoVerb = await OrderProcessor.processBatch(d1, env, 'b_r2_noverb', waId, ['r2_blue_red_noverb']);
    assert.equal(rNoVerb.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ? ORDER BY rowid').all(rNoVerb.orderId).map(r => r.raw_input_name),
      ['Blue Notebook', 'Red Pen']
    );

    // 1c. "Cold and Cough Syrup 1 bottle" grounds and places cleanly
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [{ rawName: 'Cold and Cough Syrup', quantity: 1, unit: 'bottle', estimatedUnitPricePaise: 14000, sourceMessageIds: ['r2_cold_1bot'] }],
      issues: []
    });
    const rColdBot = await OrderProcessor.processBatch(d1, env, 'b_r2_cold_bot', waId, ['r2_cold_1bot']);
    assert.equal(rColdBot.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rColdBot.orderId).map(r => ({ ...r })),
      [{ raw_input_name: 'Cold and Cough Syrup', quantity: 1 }]
    );

    // 1d. "Send 2 Blue Notebook\nRed Pen" and ["Send 2 Blue Notebook", "Red Pen"] place BOTH items
    for (const [bKey, ids] of [['b_r2_nl', ['r2_newline']], ['b_r2_2msg', ['r2_msg_a', 'r2_msg_b']]]) {
      AIGatewayService.extract = async () => ({
        intent: 'order',
        items: [
          { rawName: 'Blue Notebook', quantity: 2, estimatedUnitPricePaise: 5000, sourceMessageIds: [ids[0]] },
          { rawName: 'Red Pen', quantity: 1, estimatedUnitPricePaise: 2000, sourceMessageIds: [ids.at(-1)] }
        ],
        issues: []
      });
      const rMulti = await OrderProcessor.processBatch(d1, env, bKey, waId, ids);
      assert.equal(rMulti.status, 'placed');
      assert.deepEqual(
        d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid').all(rMulti.orderId).map(r => ({ ...r })),
        [
          { raw_input_name: 'Blue Notebook', quantity: 2 },
          { raw_input_name: 'Red Pen', quantity: 1 }
        ]
      );
    }

    // 2. Comma without trailing space: "Send Blue Notebook,Red Pen" places both items
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Blue Notebook', quantity: 1, estimatedUnitPricePaise: 5000, sourceMessageIds: ['r2_nospace_comma'] },
        { rawName: 'Red Pen', quantity: 1, estimatedUnitPricePaise: 2000, sourceMessageIds: ['r2_nospace_comma'] }
      ],
      issues: []
    });
    const rNoSpace = await OrderProcessor.processBatch(d1, env, 'b_r2_nospace', waId, ['r2_nospace_comma']);
    assert.equal(rNoSpace.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ? ORDER BY rowid').all(rNoSpace.orderId).map(r => r.raw_input_name),
      ['Blue Notebook', 'Red Pen']
    );

    // 1e. Question clause isolation: "What is Triphala? Send 2 Dolo" rejects Triphala, places only Dolo
    AIGatewayService.extract = async () => ({
      intent: 'order',
      items: [
        { rawName: 'Triphala', quantity: 1, estimatedUnitPricePaise: 12000, sourceMessageIds: ['r2_question_mix'] },
        { rawName: 'Dolo', quantity: 2, estimatedUnitPricePaise: 3000, sourceMessageIds: ['r2_question_mix'] }
      ],
      issues: []
    });
    const rQuestionMix = await OrderProcessor.processBatch(d1, env, 'b_r2_qmix', waId, ['r2_question_mix']);
    assert.equal(rQuestionMix.status, 'placed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name, quantity FROM order_items WHERE order_id = ?').all(rQuestionMix.orderId).map(r => ({ ...r })),
      [{ raw_input_name: 'Dolo', quantity: 2 }]
    );

    // 3a. "Cancel both" and "Don't send them" cancel a 2-item active draft
    const seedTwoItemDraft = (id, tag) => {
      d1.sqlite.exec(`
        INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, demo_flag,
          subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise, notes, created_at, updated_at)
        VALUES ('${id}', '${waId}', 'b_${tag}', 'clarification_needed', 1, 1, 0, 0, 0, 0, 0,
          'Please clarify the quantity for "Triphala"; Please clarify the quantity for "Ashwagandha"', ${now + 8}, ${now + 8});
        INSERT INTO order_items (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
        VALUES ('item_${tag}_1', '${id}', 'Triphala', 'Triphala', 1, 12000, 0, 12000, 'demo_estimate', 0, ${now + 8}),
               ('item_${tag}_2', '${id}', 'Ashwagandha', 'Ashwagandha', 1, 20000, 0, 20000, 'demo_estimate', 0, ${now + 8});
      `);
    };
    AIGatewayService.extract = async () => assert.fail('plural cancel must not invoke AI');
    for (const [draftId, bKey, msgId] of [
      ['ord_r2_both', 'b_r2_cancel_both', 'r2_cancel_both'],
      ['ord_r2_them', 'b_r2_dont_them', 'r2_dont_them']
    ]) {
      seedTwoItemDraft(draftId, draftId);
      const rCancel = await OrderProcessor.processBatch(d1, env, bKey, waId, [msgId]);
      assert.equal(rCancel.status, 'cancelled');
      assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(draftId).status, 'cancelled');
      assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?').get(draftId).n, 0);
      const cancelOut = JSON.parse(d1.sqlite.prepare('SELECT payload_json FROM outbox WHERE dedupe_key = ?').get(`out_other_${bKey}`).payload_json);
      assert.match(cancelOut.interactive.body.text, /^No order was placed/);
    }

    // 3b. "Cancel it" on a 2-item draft keeps draft open and asks which item to cancel
    seedTwoItemDraft('ord_r2_sing', 'ord_r2_sing');
    const rCancelIt = await OrderProcessor.processBatch(d1, env, 'b_r2_cancel_it', waId, ['r2_cancel_it']);
    assert.equal(rCancelIt.status, 'clarification_needed');
    assert.equal(rCancelIt.orderId, 'ord_r2_sing');
    assert.equal(d1.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord_r2_sing').status, 'clarification_needed');
    assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?').get('ord_r2_sing').n, 2);
    const clarItOut = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_b_r2_cancel_it'").get().payload_json);
    assert.match(clarItOut.text, /Which item would you like to cancel/i);
    assert.match(clarItOut.text, /Triphala/);
    assert.match(clarItOut.text, /Ashwagandha/);
    assert.doesNotMatch(clarItOut.text, /No order was placed/);

    // 4. Self-negated message on active draft when AI returns { intent: 'other', items: [] } removes Triphala cleanly
    AIGatewayService.extract = async () => ({ intent: 'other', items: [], issues: [] });
    const rSelfNeg = await OrderProcessor.processBatch(d1, env, 'b_r2_self_neg', waId, ['r2_self_neg_other']);
    assert.equal(rSelfNeg.status, 'clarification_needed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all('ord_r2_sing').map(r => r.raw_input_name),
      ['Ashwagandha']
    );
    const selfNegOut = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_b_r2_self_neg'").get().payload_json);
    assert.match(selfNegOut.text, /Removed Triphala/);
    assert.match(selfNegOut.text, /Ashwagandha/);
    d1.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'ord_r2_sing'").run();

    // 5. "Wait don't send Triphala" works standalone and on a 2-item draft
    AIGatewayService.extract = async () => assert.fail('Wait dont send must not invoke AI');
    const rWaitFresh = await OrderProcessor.processBatch(d1, env, 'b_r2_wait_fresh', waId, ['r2_wait_dont']);
    assert.equal(rWaitFresh.status, 'other_handled');

    seedTwoItemDraft('ord_r2_wait', 'ord_r2_wait');
    const rWaitDraft = await OrderProcessor.processBatch(d1, env, 'b_r2_wait_draft', waId, ['r2_wait_dont']);
    assert.equal(rWaitDraft.status, 'clarification_needed');
    assert.deepEqual(
      d1.sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ?').all('ord_r2_wait').map(r => r.raw_input_name),
      ['Ashwagandha']
    );
    const waitDraftOut = JSON.parse(d1.sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_b_r2_wait_draft'").get().payload_json);
    assert.match(waitDraftOut.text, /Removed Triphala/);
    assert.match(waitDraftOut.text, /Ashwagandha/);
  } finally {
    AIGatewayService.extract = origExtract;
  }
});
