/**
 * delayed-ack.test.mjs
 *
 * Tests for the delayed-ACK mechanism: runWithDelayedAck helper.
 * Uses injected clock/delay so tests complete instantly (no real-second waits).
 *
 * Tests:
 *   1. Quick processing → 0 ACK, 1 final
 *   2. Slow processing → ACK fires BEFORE processor resolves, then final
 *   3. Exactly-at-threshold race → suppress ACK if terminal result ready
 *   4. Resume after crash → 1 ACK (not duplicate) via outbox dedupe
 *   5. Repeated media_pending → 0 then 1 ACK retaining markers
 *   6. Manual retry → delayed ACK using enqueuedAt
 *   7. Cancellation / errors → no hang, no leaked timer
 *   8. Paused → ACK suppressed
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

// Import the helper under test
import { runWithDelayedAck, DEFAULT_ACK_THRESHOLD_MS } from '../src/services/delayed-ack.ts';
import { OutboxService } from '../src/services/outbox.ts';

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
    }
  };
}

function makeEnv(d1) {
  return {
    DB: d1,
    MOCK_OUTBOUND: 'true',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://example.workers.dev'
  };
}

/** Seed a customer with valid CSW so outbox dispatch doesn't fail. */
function seedCustomer(d1, waId) {
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`
    INSERT OR IGNORE INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, total_messages_count, created_at, updated_at)
    VALUES ('cust_${waId}', '${waId}', '+${waId}', 'Test Customer', ${now}, ${now + 86400}, 1, ${now}, ${now});
  `);
}

/** Seed automation_jobs row so the final-state check in delayed-ack can find it. */
function seedJob(d1, batchKey, waId, status = 'running') {
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`
    INSERT OR REPLACE INTO automation_jobs (id, batch_key, customer_wa_id, phase, status, attempts, lease_expires_at, created_at, updated_at)
    VALUES ('job_test', '${batchKey}', '${waId}', 'running', '${status}', 1, ${now + 120}, ${now}, ${now});
  `);
}

/**
 * Controllable delay factory for tests.
 * Returns a delay function and a controller to trigger/query pending timers.
 */
function createTestDelay() {
  let pendingResolve = null;
  let pendingReject = null;
  let wasCreated = false;
  let wasCancelled = false;
  let requestedMs = null;

  const delayFn = (ms) => {
    wasCreated = true;
    requestedMs = ms;

    // If ms is 0 or negative, resolve immediately
    if (ms <= 0) {
      return {
        promise: Promise.resolve(),
        cancel: () => { wasCancelled = true; }
      };
    }

    const promise = new Promise((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;
    });

    return {
      promise,
      cancel: () => {
        wasCancelled = true;
        pendingReject?.(new Error('cancelled'));
        pendingResolve = null;
        pendingReject = null;
      }
    };
  };

  const controller = {
    get wasCreated() { return wasCreated; },
    get wasCancelled() { return wasCancelled; },
    get requestedMs() { return requestedMs; },
    /** Simulate the timer firing (resolve the pending delay). */
    fire() {
      if (pendingResolve) {
        pendingResolve();
        pendingResolve = null;
        pendingReject = null;
      }
    }
  };

  return { delayFn, controller };
}

/** Count outbox rows with a given dedupe_key prefix. */
function countOutboxByDedupe(d1, dedupePrefix) {
  const stmt = d1.sqlite.prepare(`SELECT COUNT(*) as cnt FROM outbox WHERE dedupe_key LIKE ?`);
  const row = stmt.get(dedupePrefix + '%');
  return row?.cnt ?? 0;
}

/** Get all outbox rows. */
function getAllOutbox(d1) {
  const stmt = d1.sqlite.prepare('SELECT * FROM outbox ORDER BY created_at ASC');
  return stmt.all();
}

test('a slow in-flight ACK can delay the final reply by at most 250 ms', async t => {
  const d1 = createRealD1();
  t.after(() => d1.sqlite.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const customerWaId = '919876543299';
  seedCustomer(d1, customerWaId);
  const { delayFn, controller } = createTestDelay();
  const now = Date.now();
  const storage = createMockDOStorage();
  let finishProcessor;
  let processorStarted;
  const started = new Promise(resolve => { processorStarted = resolve; });
  let sendStarted;
  const sending = new Promise(resolve => { sendStarted = resolve; });
  let finishSend;
  t.mock.method(OutboxService, 'processById', () => {
    sendStarted();
    return new Promise(resolve => { finishSend = resolve; });
  });
  const work = runWithDelayedAck({ db: d1, env: makeEnv(d1), storage, now: () => now, delay: delayFn },
    () => new Promise(resolve => { finishProcessor = resolve; processorStarted(); }),
    'bounded_ack', customerWaId, false, now);
  await started;
  controller.fire();
  await sending;
  finishProcessor({ success: true, status: 'placed' });
  await Promise.resolve();
  t.mock.timers.tick(249);
  assert.ok(await storage.get('ack_deadline'));
  t.mock.timers.tick(1);
  assert.equal((await work).processorResult.status, 'placed');
  assert.equal(await storage.get('ack_deadline'), null);
  finishSend({ outcome: 'sent' });
});

// ---------------------------------------------------------------------------
// Test 1: Quick processing → 0 ACK, 1 final
// ---------------------------------------------------------------------------

test('Quick processing: processor finishes before deadline → no ACK sent', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000010';
  const batchKey = 'batch_test_quick';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const { delayFn, controller } = createTestDelay();

  // Processor resolves immediately (fast)
  const processor = async () => {
    await OutboxService.enqueue(d1, {
      dedupeKey: `out_enquiry_${batchKey}`, customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Final response' }
    });
    return { success: true, orderId: 'ord_quick_001', status: 'placed' };
  };

  const firstReceiptMs = Date.now() - 2000; // only 2s ago — well within threshold

  const result = await runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  assert.equal(result.processorResult.status, 'placed');
  assert.equal(result.ackSent, false);
  assert.equal(controller.wasCancelled, true, 'Timer should have been cancelled');

  // No ACK in outbox
  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 0, 'No ACK should be in outbox');
  await OutboxService.processPending(d1, env, 10);
  assert.equal(getAllOutbox(d1).length, 1, 'Only the final reply exists');
  assert.equal(getAllOutbox(d1)[0].status, 'sent');

  // ack_deadline should be cleaned up
  const deadline = await storage.get('ack_deadline');
  assert.equal(deadline, null, 'ack_deadline should be cleaned up');
});

// ---------------------------------------------------------------------------
// Test 2: Slow processing → ACK fires BEFORE processor resolves
// ---------------------------------------------------------------------------

test('Slow processing: deadline fires before processor → ACK sent', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000020';
  const batchKey = 'batch_test_slow';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const { delayFn, controller } = createTestDelay();

  // Processor that waits for external signal
  let resolveProcessor;
  const processor = () => new Promise((resolve) => {
    resolveProcessor = resolve;
  });

  const firstReceiptMs = Date.now() - 2000;

  // Start the race — don't await yet
  const racePromise = runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // Let the event loop settle so the timer setup is done
  await new Promise(r => setTimeout(r, 10));

  // ack_deadline should be persisted
  const deadline = await storage.get('ack_deadline');
  assert.ok(deadline, 'ack_deadline should be persisted in DO storage');
  assert.equal(deadline.batchKey, batchKey);

  // Fire the deadline timer (simulating threshold elapsed)
  controller.fire();

  // Let the ACK enqueue + dispatch complete
  await new Promise(r => setTimeout(r, 50));

  // ACK should be in outbox now
  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 1, 'Exactly 1 ACK should be in outbox');

  // Now resolve the processor
  resolveProcessor({ success: true, orderId: 'ord_slow_001', status: 'placed' });

  const result = await racePromise;
  assert.equal(result.processorResult.status, 'placed');
  assert.equal(result.ackSent, true);

  // ack_deadline cleaned up
  const deadlineAfter = await storage.get('ack_deadline');
  assert.equal(deadlineAfter, null);
});

// ---------------------------------------------------------------------------
// Test 3: Exactly-at-threshold race → suppress if terminal ready
// ---------------------------------------------------------------------------

test('Threshold race: processor completes just before deadline → no ACK', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000030';
  const batchKey = 'batch_test_race';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const { delayFn, controller } = createTestDelay();

  // Processor resolves quickly but we delay firing the timer
  const processor = async () => ({
    success: true,
    orderId: 'ord_race_001',
    status: 'placed'
  });

  const firstReceiptMs = Date.now() - 14000; // 14s ago, 1s until threshold

  const result = await runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // Processor finished first, timer was cancelled
  assert.equal(result.processorResult.status, 'placed');
  assert.equal(result.ackSent, false);
  assert.equal(controller.wasCancelled, true);

  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 0, 'No ACK when processor wins race');
});

// ---------------------------------------------------------------------------
// Test 4: Resume after crash → 1 ACK (not duplicate) via outbox dedupe
// ---------------------------------------------------------------------------

test('Resume: second run with same dedupe key → 1 ACK total (deduplicated)', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000040';
  const batchKey = 'batch_test_resume';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  // Pre-enqueue an ACK as if first run crashed after sending ACK
  await OutboxService.enqueue(d1, {
    dedupeKey: `out_ack_${batchKey}`,
    customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Your messages are being processed.' }
  });

  const preCount = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(preCount, 1, 'Pre-existing ACK in outbox');

  // Now "resume" — threshold already elapsed (firstReceiptMs well in the past)
  // The delay function resolves immediately (ms <= 0)
  const { delayFn } = createTestDelay();

  let resolveProcessor;
  const processor = () => new Promise((resolve) => {
    resolveProcessor = resolve;
  });

  const firstReceiptMs = Date.now() - 20000; // well past threshold

  const racePromise = runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // The delay fires immediately (remaining <= 0), let it settle
  await new Promise(r => setTimeout(r, 50));

  // Should still be 1 (deduplicated)
  const afterCount = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(afterCount, 1, 'Still exactly 1 ACK (deduplicated by outbox)');

  resolveProcessor({ success: true, orderId: 'ord_resume_001', status: 'placed' });

  const result = await racePromise;
  assert.equal(result.processorResult.status, 'placed');
  assert.equal(result.ackSent, true, 'ackSent true because outbox entry exists');
});

// ---------------------------------------------------------------------------
// Test 5: Repeated media_pending → 0 then 1 ACK, retaining markers
// ---------------------------------------------------------------------------

test('media_pending: first call below threshold → no ACK; second call above → 1 ACK', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000050';
  const batchKey = 'batch_test_media';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  // --- First call: 5s elapsed, processor returns media_pending quickly ---
  const { delayFn: delay1, controller: ctrl1 } = createTestDelay();
  const firstReceiptMs = Date.now() - 5000; // 5s ago

  const result1 = await runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delay1 },
    async () => ({ success: false, status: 'media_pending', error: 'Media download in progress' }),
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  assert.equal(result1.processorResult.status, 'media_pending');
  assert.equal(result1.ackSent, false, 'No ACK yet — below threshold');
  assert.equal(ctrl1.wasCancelled, true);

  const ackCount1 = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(ackCount1, 0);

  // --- Second call: 16s elapsed (above threshold), media_pending again ---
  // Now the delay resolves immediately because remaining <= 0
  const { delayFn: delay2 } = createTestDelay();

  let resolveProcessor2;
  const processor2 = () => new Promise((resolve) => {
    resolveProcessor2 = resolve;
  });

  // Same firstReceiptMs but nowFn returns 16s later
  const result2Promise = runWithDelayedAck(
    { db: d1, env, storage, now: () => firstReceiptMs + 16000, delay: delay2 },
    processor2,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // Let the immediate deadline fire
  await new Promise(r => setTimeout(r, 50));

  // ACK should be in outbox now
  const ackCount2 = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(ackCount2, 1, 'Exactly 1 ACK after threshold exceeded');

  resolveProcessor2({ success: false, status: 'media_pending', error: 'Still waiting' });

  const result2 = await result2Promise;
  assert.equal(result2.processorResult.status, 'media_pending');
  assert.equal(result2.ackSent, true);

  // --- Third call: still media_pending, but ACK already sent → still 1 total ---
  const { delayFn: delay3 } = createTestDelay();

  const result3 = await runWithDelayedAck(
    { db: d1, env, storage, now: () => firstReceiptMs + 25000, delay: delay3 },
    async () => ({ success: false, status: 'media_pending', error: 'Still waiting' }),
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // Should still be exactly 1 ACK (dedupe prevents more)
  const ackCount3 = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(ackCount3, 1, 'Still exactly 1 ACK after repeated media_pending');
  assert.equal(result3.ackSent, false, 'ackSent false when processById skips already-sent ACK');
});

// ---------------------------------------------------------------------------
// Test 6: Manual retry → delayed ACK using enqueuedAt-based timing
// ---------------------------------------------------------------------------

test('Manual retry: uses isRetry=true for different dedupe key', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000060';
  const batchKey = 'batch_test_retry';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  let resolveProcessor;
  const processor = () => new Promise((resolve) => {
    resolveProcessor = resolve;
  });

  // enqueuedAt-based: retry just enqueued, so threshold starts from now
  const { delayFn, controller } = createTestDelay();
  const enqueuedAtMs = Date.now() - 1000; // 1s ago

  const racePromise = runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    true, // isRetry
    enqueuedAtMs
  );

  await new Promise(r => setTimeout(r, 10));

  // Deadline persisted with retry dedupe key
  const deadline = await storage.get('ack_deadline');
  assert.ok(deadline);
  assert.equal(deadline.isRetry, true);
  assert.equal(deadline.ackDedupeKey, `out_ack_retry_${batchKey}`);

  // Fire timer to send ACK
  controller.fire();
  await new Promise(r => setTimeout(r, 50));

  // ACK should use retry dedupe key
  const retryAckCount = countOutboxByDedupe(d1, `out_ack_retry_${batchKey}`);
  assert.equal(retryAckCount, 1, 'Retry ACK in outbox');

  // Normal ACK key should not exist
  const normalAckCount = countOutboxByDedupe(d1, `out_ack_${batchKey}`);
  assert.equal(normalAckCount, 0, 'No normal ACK key');

  resolveProcessor({ success: true, orderId: 'ord_retry_001', status: 'placed' });

  const result = await racePromise;
  assert.equal(result.ackSent, true);
  assert.equal(result.processorResult.status, 'placed');
});

// ---------------------------------------------------------------------------
// Test 7: Cancellation / errors → no hang, no leaked timer
// ---------------------------------------------------------------------------

test('Processor throws: no hang, timer cleaned up, error re-thrown', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000070';
  const batchKey = 'batch_test_error';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const { delayFn, controller } = createTestDelay();

  const processor = async () => {
    throw new Error('AI_GATEWAY_TIMEOUT');
  };

  const firstReceiptMs = Date.now() - 2000;

  await assert.rejects(
    () => runWithDelayedAck(
      { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
      processor,
      batchKey,
      waId,
      false,
      firstReceiptMs
    ),
    { message: 'AI_GATEWAY_TIMEOUT' }
  );

  assert.equal(controller.wasCancelled, true, 'Timer cancelled after error');

  // ack_deadline cleaned up
  const deadline = await storage.get('ack_deadline');
  assert.equal(deadline, null, 'ack_deadline cleaned up after error');

  // No ACK in outbox
  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 0, 'No ACK sent on error');
});

// ---------------------------------------------------------------------------
// Test 8: Paused → ACK suppressed
// ---------------------------------------------------------------------------

test('Paused automation: deadline fires but ACK suppressed', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000080';
  const batchKey = 'batch_test_paused';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  // Set automation as paused
  d1.sqlite.exec(`
    INSERT OR REPLACE INTO automation_config (key, value_json, updated_at)
    VALUES ('automation_paused', '{"paused":true}', ${Math.floor(Date.now() / 1000)});
  `);

  let resolveProcessor;
  const processor = () => new Promise((resolve) => {
    resolveProcessor = resolve;
  });

  const { delayFn, controller } = createTestDelay();
  const firstReceiptMs = Date.now() - 2000;

  const racePromise = runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  await new Promise(r => setTimeout(r, 10));

  // Fire timer — but paused should suppress ACK
  controller.fire();
  await new Promise(r => setTimeout(r, 50));

  // No ACK in outbox (suppressed by pause check)
  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 0, 'No ACK when automation is paused');

  // Resolve processor with paused status
  resolveProcessor({ success: false, status: 'paused', error: 'Automation is currently paused' });

  const result = await racePromise;
  assert.equal(result.processorResult.status, 'paused');
  assert.equal(result.ackSent, false, 'ACK not sent when paused');
});

// ---------------------------------------------------------------------------
// Test 9: Final state already committed → no late ACK
// ---------------------------------------------------------------------------

test('Final state committed: deadline fires but job already completed → no ACK', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000090';
  const batchKey = 'batch_test_final';

  seedCustomer(d1, waId);
  // Seed job as already completed (simulates another path committed final)
  seedJob(d1, batchKey, waId, 'completed');

  let resolveProcessor;
  const processor = () => new Promise((resolve) => {
    resolveProcessor = resolve;
  });

  const { delayFn, controller } = createTestDelay();
  const firstReceiptMs = Date.now() - 2000;

  const racePromise = runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    processor,
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  await new Promise(r => setTimeout(r, 10));

  // Fire timer — but final state check should prevent ACK
  controller.fire();
  await new Promise(r => setTimeout(r, 50));

  const ackCount = countOutboxByDedupe(d1, 'out_ack_batch_');
  assert.equal(ackCount, 0, 'No ACK when job already completed');

  resolveProcessor({ success: true, orderId: 'ord_final_001', status: 'placed' });

  const result = await racePromise;
  assert.equal(result.ackSent, false);
});

// ---------------------------------------------------------------------------
// Test 10: Default threshold constant value
// ---------------------------------------------------------------------------

test('DEFAULT_ACK_THRESHOLD_MS is 15000', () => {
  assert.equal(DEFAULT_ACK_THRESHOLD_MS, 15000);
});

test('retry ACK remains linked to its order across targeted and pending dispatch', async () => {
  for (const finalReply of [false, true]) {
    const d1 = createRealD1();
    const waId = '919100000128';
    const now = Math.floor(Date.now() / 1000);
    seedCustomer(d1, waId);
    d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, created_at, updated_at)
      VALUES ('original-order', ?, 'original-batch', 'processing', ?, ?)`).run(waId, now, now);
    const ack = await OutboxService.enqueue(d1, {
      dedupeKey: 'out_ack_retry_new-batch', customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Processing' },
      ackGuard: { batchKey: 'new-batch', existingOrderId: 'original-order' }
    });
    assert.ok(ack.id);
    assert.equal(JSON.parse(getAllOutbox(d1)[0].payload_json).orderId, 'original-order');
    if (finalReply) {
      await OutboxService.enqueue(d1, {
        dedupeKey: 'out_review_different-batch', customerWaId: waId,
        payload: { orderId: 'original-order', to: waId, type: 'text', text: 'Review required' }
      });
      await OutboxService.processPending(d1, makeEnv(d1));
    } else {
      d1.sqlite.exec(`UPDATE orders SET status = 'clarification_needed',
        updated_at = (SELECT created_at + 1 FROM outbox WHERE id = '${ack.id}') WHERE id = 'original-order'`);
      assert.equal((await OutboxService.processById(d1, makeEnv(d1), ack.id)).outcome, 'skipped');
    }
    assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(ack.id).status, 'cancelled');
    d1.sqlite.close();
  }
});

test('revision 3 ACK ignores historical review, while legacy ACKs still recognize completed retries', async () => {
  const d1 = createRealD1();
  const waId = '919100000129';
  const now = Math.floor(Date.now() / 1000);
  seedCustomer(d1, waId);
  d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, created_at, updated_at)
    VALUES ('original', ?, 'original-batch', 'review_required', 2, ?, ?)`).run(waId, now - 60, now - 30);
  await OutboxService.enqueue(d1, {
    dedupeKey: 'out_review_retry_original_rev2', customerWaId: waId,
    payload: { orderId: 'original', to: waId, type: 'text', text: 'Historical review' }
  });
  await OutboxService.enqueue(d1, {
    dedupeKey: 'retry_old_rev2_menu_0', customerWaId: waId,
    payload: { orderId: 'original', to: waId, type: 'text', text: 'Historical menu' }
  });
  d1.sqlite.prepare('UPDATE outbox SET created_at = ?').run(now + 60);
  const result = await runWithDelayedAck(
    { db: d1, env: makeEnv(d1), storage: createMockDOStorage(), existingOrderId: 'original',
      now: () => 15000, delay: createTestDelay().delayFn },
    async () => ({ success: false, status: 'media_pending' }), 'retry_original_rev3', waId, true, 0
  );
  assert.equal(result.ackSent, true);

  const nextAck = await OutboxService.enqueue(d1, {
    dedupeKey: 'out_ack_retry_retry_original_rev4', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Legacy ACK' }
  });
  await OutboxService.enqueue(d1, {
    dedupeKey: 'out_clarification_retry_original_rev4', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Current clarification' }
  });
  assert.equal((await OutboxService.processById(d1, makeEnv(d1), nextAck.id)).outcome, 'skipped');
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(nextAck.id).status, 'cancelled');

  for (const batchKey of ['retry_original_rev5', 'retry_original']) {
    const ack = await OutboxService.enqueue(d1, {
      dedupeKey: `out_ack_retry_${batchKey}`, customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Legacy ACK' }
    });
    d1.sqlite.exec("UPDATE orders SET status = 'cancelled' WHERE id = 'original'");
    assert.equal((await OutboxService.processById(d1, makeEnv(d1), ack.id)).outcome, 'skipped');
    assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(ack.id).status, 'cancelled');
  }
  d1.sqlite.close();
});

test('legacy retry ACK resolves the original batch key to the actual order ID', async () => {
  const d1 = createRealD1();
  const waId = '919100000131';
  const now = Math.floor(Date.now() / 1000);
  seedCustomer(d1, waId);
  const foreign = '919100000132';
  seedCustomer(d1, foreign);
  d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, created_at, updated_at)
    VALUES ('orig', ?, 'foreign-batch', 'placed', 3, ?, ?)`).run(foreign, now, now);
  d1.sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, revision, created_at, updated_at)
    VALUES ('ord_real', ?, 'orig', 'processing', 3, ?, ?)`).run(waId, now, now);
  const earlier = await OutboxService.enqueue(d1, {
    dedupeKey: 'out_ack_retry_retry_orig_rev2', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Unfinished retry' },
    ackGuard: { batchKey: 'retry_orig_rev2' }
  });
  assert.equal((await OutboxService.processById(d1, makeEnv(d1), earlier.id)).outcome, 'sent');
  // A same-customer ID collision must also lose to the original batch key.
  d1.sqlite.prepare("UPDATE orders SET customer_wa_id = ? WHERE id = 'orig'").run(waId);
  const colliding = await OutboxService.enqueue(d1, {
    dedupeKey: 'out_ack_retry_retry_orig_rev1', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Unfinished retry with ID collision' },
    ackGuard: { batchKey: 'retry_orig_rev1' }
  });
  assert.ok(colliding.id);
  assert.equal((await OutboxService.processById(d1, makeEnv(d1), colliding.id)).outcome, 'sent');
  const ack = await OutboxService.enqueue(d1, {
    dedupeKey: 'out_ack_retry_retry_orig_rev3', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Legacy ACK' }
  });
  await OutboxService.enqueue(d1, {
    dedupeKey: 'out_placed_ord_real_rev3', customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Current receipt' }
  });
  assert.equal((await OutboxService.processById(d1, makeEnv(d1), ack.id)).outcome, 'skipped');
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(ack.id).status, 'cancelled');
  d1.sqlite.close();
});

test('Terminal reply cancels a failed ACK attempt before any final flush or cron retry', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = { ...makeEnv(d1), MOCK_OUTBOUND: 'false' }; // Missing sender fails locally, without network.
  const batchKey = 'batch_failed_ack';
  const waId = '919100000123';
  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);
  let clock = 15000;
  let finish;
  const running = runWithDelayedAck(
    { db: d1, env, storage, now: () => clock, delay: createTestDelay().delayFn },
    () => new Promise(resolve => { finish = resolve; }), batchKey, waId, false, 0
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getAllOutbox(d1)[0].status, 'failed');
  clock = 16000;
  finish({ success: true, status: 'placed' });
  const failedAckResult = await running;
  assert.equal(failedAckResult.ackSent, false, 'ackSent must be false when ACK dispatch fails');
  assert.equal(getAllOutbox(d1)[0].status, 'cancelled');
  assert.equal(getAllOutbox(d1)[0].updated_at, 16);
  assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending', 'failed')").get().n, 0);
  assert.equal((await OutboxService.processPending(d1, env, 10)).processed, 0);
});

test('Fast terminal cancels only its pre-existing pending ACK and preserves provider outcomes', async () => {
  for (const status of ['pending', 'failed', 'sent', 'sending', 'uncertain']) {
    const d1 = createRealD1();
    const storage = createMockDOStorage();
    const env = makeEnv(d1);
    const batchKey = `batch_preexisting_${status}`;
    const waId = '919100000124';
    seedCustomer(d1, waId);
    seedJob(d1, batchKey, waId);
    const ack = await OutboxService.enqueue(d1, {
      dedupeKey: `out_ack_${batchKey}`, customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Processing' }
    });
    d1.sqlite.prepare('UPDATE outbox SET status = ? WHERE id = ?').run(status, ack.id);
    await OutboxService.enqueue(d1, {
      dedupeKey: 'unrelated_pending', customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Unrelated' }
    });
    await runWithDelayedAck(
      { db: d1, env, storage, now: () => 8000, delay: createTestDelay().delayFn },
      async () => ({ success: true, status: 'placed' }), batchKey, waId, false, 0
    );
    assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(ack.id).status,
      ['pending', 'failed'].includes(status) ? 'cancelled' : status);
    assert.equal(d1.sqlite.prepare("SELECT status FROM outbox WHERE dedupe_key = 'unrelated_pending'").get().status, 'pending');
  }
});

test('Committed final outbox suppresses ACK while processor is still unresolved', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const batchKey = 'batch_committed';
  const waId = '919100000122';
  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);
  await OutboxService.enqueue(d1, {
    dedupeKey: `out_enquiry_${batchKey}`, customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Final ready' }
  });
  let finish;
  const running = runWithDelayedAck(
    { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
    () => new Promise(resolve => { finish = resolve; }), batchKey, waId, false, 0
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getAllOutbox(d1).length, 1);
  finish({ success: true, status: 'enquiry_handled' });
  assert.equal((await running).ackSent, false);
});

test('An exact menu reply suppresses ACK before enqueue; a lookalike key does not', async () => {
  for (const exact of [true, false]) {
    const d1 = createRealD1();
    const storage = createMockDOStorage();
    const env = makeEnv(d1);
    const waId = '919100000125';
    const batchKey = 'batch_menu_committed';
    seedCustomer(d1, waId);
    seedJob(d1, batchKey, waId);
    await OutboxService.enqueue(d1, {
      dedupeKey: exact ? `${batchKey}_menu_0` : `${batchKey}XmenuX0`,
      customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Final ready' }
    });
    let finish;
    const running = runWithDelayedAck(
      { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
      () => new Promise(resolve => { finish = resolve; }), batchKey, waId, false, 0
    );
    await new Promise(resolve => setImmediate(resolve));
    const ack = d1.sqlite.prepare('SELECT status FROM outbox WHERE dedupe_key = ?').get(`out_ack_${batchKey}`);
    finish({ success: true, status: 'menu_handled' });
    assert.equal((await running).ackSent, !exact);
    assert.equal(ack?.status, exact ? undefined : 'sent');
  }
});

test('A menu committed after ACK enqueue cancels the pending ACK before dispatch', async t => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000126';
  const batchKey = 'batch_menu_after_enqueue';
  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);
  const enqueue = OutboxService.enqueue.bind(OutboxService);
  t.mock.method(OutboxService, 'enqueue', async (db, entry) => {
    const result = await enqueue(db, entry);
    await enqueue(db, {
      dedupeKey: `${batchKey}_menu_0`, customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Final ready' }
    });
    return result;
  });
  const dispatch = t.mock.method(OutboxService, 'processById', async () => ({ outcome: 'sent' }));
  let finish;
  const running = runWithDelayedAck(
    { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
    () => new Promise(resolve => { finish = resolve; }), batchKey, waId, false, 0
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE dedupe_key = ?').get(`out_ack_${batchKey}`).status, 'cancelled');
  finish({ success: true, status: 'menu_handled' });
  assert.equal((await running).ackSent, false);
  assert.equal(dispatch.mock.callCount(), 0);
});

test('At deadline: immediate terminal result suppresses ACK; immediate media_pending sends once', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000120';
  const batchKey = 'batch_boundary';
  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);
  const run = (status) => runWithDelayedAck(
    { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
    async () => ({ success: status === 'placed', status }), batchKey, waId, false, 0
  );
  assert.equal((await run('placed')).ackSent, false);
  assert.equal(getAllOutbox(d1).length, 0);
  await storage.put('active_batch', { batchKey });
  await run('media_pending');
  await run('media_pending');
  assert.equal(getAllOutbox(d1).length, 1);
  assert.equal(getAllOutbox(d1)[0].status, 'sent');
  assert.equal((await storage.get('ack_deadline')).deadlineAt, 15000);
  assert.equal((await storage.get('active_batch')).batchKey, batchKey);
});

test('Processor completion waits for in-flight targeted ACK dispatch', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000121';
  const batchKey = 'batch_inflight';
  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);
  let finishProcessor;
  let finishSend;
  let signalSend;
  const started = new Promise(resolve => { signalSend = resolve; });
  const original = OutboxService.processById;
  OutboxService.processById = async () => {
    signalSend();
    await new Promise(resolve => { finishSend = resolve; });
    return { outcome: 'sent' };
  };
  try {
    let returned = false;
    const running = runWithDelayedAck(
      { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
      () => new Promise(resolve => { finishProcessor = resolve; }), batchKey, waId, false, 0
    ).then(result => { returned = true; return result; });
    await started;
    finishProcessor({ success: true, status: 'placed' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(returned, false);
    finishSend();
    await running;
    assert.equal(returned, true);
  } finally {
    OutboxService.processById = original;
  }
});

// ---------------------------------------------------------------------------
// Test 11: Env override of threshold
// ---------------------------------------------------------------------------

test('ACK_DELAY_THRESHOLD_MS env override changes timer duration', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = { ...makeEnv(d1), ACK_DELAY_THRESHOLD_MS: '5000' };
  const waId = '919100000110';
  const batchKey = 'batch_test_envoverride';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const { delayFn, controller } = createTestDelay();
  const firstReceiptMs = Date.now() - 1000; // 1s ago

  // Processor resolves immediately
  const result = await runWithDelayedAck(
    { db: d1, env, storage, now: () => Date.now(), delay: delayFn },
    async () => ({ success: true, orderId: 'ord_env_001', status: 'placed' }),
    batchKey,
    waId,
    false,
    firstReceiptMs
  );

  // remaining = 5000 - 1000 = ~4000
  assert.equal(controller.requestedMs <= 4100, true, `Timer should be ~4000ms, got ${controller.requestedMs}`);
  assert.ok(controller.requestedMs >= 3800, `Timer should be ~4000ms, got ${controller.requestedMs}`);
  assert.equal(result.ackSent, false);
});

test('Delayed-ACK race: terminal menu commits after ACK precheck & concurrent processPending runs -> ACK NOT dispatched', async () => {
  const d1 = createRealD1();
  const storage = createMockDOStorage();
  const env = makeEnv(d1);
  const waId = '919100000127';
  const batchKey = 'batch_ack_flush_race';

  seedCustomer(d1, waId);
  seedJob(d1, batchKey, waId);

  const origEnqueue = OutboxService.enqueue.bind(OutboxService);

  // Case A: terminal menu commits after precheck, right before enqueue runs -> atomic SQL ackGuard suppresses ACK insert
  let finishA;
  const { delayFn: delayFnA, controller: controllerA } = createTestDelay();
  const enqueueBeforeRace = OutboxService.enqueue;
  let reachedAckEnqueue = false;
  OutboxService.enqueue = async (db, entry) => {
    if (entry.dedupeKey === `out_ack_${batchKey}`) {
      reachedAckEnqueue = true;
      await origEnqueue(d1, {
        dedupeKey: `${batchKey}_menu_0`, customerWaId: waId,
        payload: { to: waId, type: 'text', text: 'Final menu' }
      });
    }
    return origEnqueue(db, entry);
  };
  const runningA = runWithDelayedAck(
    { db: d1, env, storage, now: () => 5000, delay: delayFnA },
    () => new Promise(resolve => { finishA = resolve; }),
    batchKey,
    waId,
    false,
    0
  );
  await Promise.resolve();
  await Promise.resolve();
  controllerA.fire();
  await new Promise(resolve => setImmediate(resolve));
  finishA({ success: true, status: 'menu_handled' });
  try {
    assert.equal((await runningA).ackSent, false);
    assert.equal(reachedAckEnqueue, true, 'ACK must pass the precheck before the menu commits');
  } finally {
    OutboxService.enqueue = enqueueBeforeRace;
  }
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = ?').get(`out_ack_${batchKey}`).n, 0,
    'atomic ackGuard must suppress inserting ACK row when final reply exists');

  // Case B: pre-existing pending ACK row racing against concurrent OutboxService.processPending() after terminal menu commits
  const batchKeyB = 'batch_ack_flush_race_b';
  seedJob(d1, batchKeyB, waId);
  await origEnqueue(d1, {
    dedupeKey: `out_ack_${batchKeyB}`,
    customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Your messages are being processed.' }
  });
  await origEnqueue(d1, {
    dedupeKey: `${batchKeyB}_menu_0`,
    customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Final menu B' }
  });

  const pendingRes = await OutboxService.processPending(d1, env, 10);
  const ackRow = d1.sqlite.prepare('SELECT status, error_message FROM outbox WHERE dedupe_key = ?').get(`out_ack_${batchKeyB}`);
  assert.equal(ackRow.status, 'cancelled');
  assert.equal(ackRow.error_message, 'ACK_SUPPRESSED_FINAL_READY');
  assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE dedupe_key = ?').get(`${batchKeyB}_menu_0`).status, 'sent');
  assert.ok(pendingRes.sent >= 1);

  // Case C: genuine interleaving — final menu commits & dispatches DURING ACK's customer lookup (right before ACK's fetch)
  const batchKeyC = 'batch_ack_lookup_interleave';
  const liveEnv = {
    DB: d1,
    MOCK_OUTBOUND: 'false',
    YCLOUD_API_KEY: 'yc-test',
    YCLOUD_WHATSAPP_FROM: '+919100000000',
    AUTH_SECRET: 'test_hmac_secret_32_characters_long',
    PUBLIC_APP_URL: 'https://example.workers.dev'
  };
  seedJob(d1, batchKeyC, waId);
  const ackEnq = await origEnqueue(d1, {
    dedupeKey: `out_ack_${batchKeyC}`,
    customerWaId: waId,
    payload: { to: waId, type: 'text', text: 'Your messages are being processed.' }
  });

  const dispatchedExternalIds = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    dispatchedExternalIds.push(body.externalId);
    return Response.json({ whatsappMessage: { id: `yc_${body.externalId}` } });
  };

  // Wrap db.prepare to commit and dispatch the final menu DURING the ACK's SELECT * FROM customers lookup
  const origPrepare = d1.prepare.bind(d1);
  let interleaved = false;
  const wrappedDb = {
    prepare(sql) {
      const stmt = origPrepare(sql);
      if (!interleaved && sql.includes('SELECT * FROM customers WHERE wa_id')) {
        return {
          bind(...params) {
            const bound = stmt.bind(...params);
            return {
              ...bound,
              async first() {
                if (!interleaved) {
                  interleaved = true;
                  const menuEnq = await origEnqueue(d1, {
                    dedupeKey: `${batchKeyC}_menu_0`,
                    customerWaId: waId,
                    payload: { to: waId, type: 'text', text: 'Final menu C' }
                  });
                  await OutboxService.processById(d1, liveEnv, menuEnq.id);
                }
                return bound.first();
              }
            };
          }
        };
      }
      return stmt;
    },
    batch: d1.batch.bind(d1)
  };

  try {
    const ackOutcome = await OutboxService.processById(wrappedDb, liveEnv, ackEnq.id);
    assert.equal(ackOutcome.outcome, 'skipped');
    assert.equal(ackOutcome.reason, 'already_cancelled');
    assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(ackEnq.id).status, 'cancelled');
    assert.equal(dispatchedExternalIds.includes(ackEnq.id), false, 'stale ACK must NEVER reach fetch');
    assert.equal(dispatchedExternalIds.length, 1, 'only final menu C should be dispatched');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('ackSent is false when OutboxService.processById returns outcome "failed" or "skipped"', async t => {
  for (const mockedOutcome of [
    { outcome: 'failed' },
    { outcome: 'skipped', reason: 'already_failed' },
    { outcome: 'skipped', reason: 'lease_conflict' }
  ]) {
    const d1 = createRealD1();
    const storage = createMockDOStorage();
    const env = makeEnv(d1);
    const waId = '919100000199';
    const batchKey = `batch_ack_${mockedOutcome.outcome}_${mockedOutcome.reason ?? 'none'}`;
    seedCustomer(d1, waId);
    seedJob(d1, batchKey, waId);
    const processSpy = t.mock.method(OutboxService, 'processById', async () => mockedOutcome);
    let finish;
    const running = runWithDelayedAck(
      { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
      () => new Promise(resolve => { finish = resolve; }),
      batchKey,
      waId,
      false,
      0
    );
    await new Promise(resolve => setImmediate(resolve));
    finish({ success: false, status: 'media_pending', error: 'waiting' });
    const res = await running;
    assert.equal(res.ackSent, false, `ackSent must be false for ${JSON.stringify(mockedOutcome)}`);
    assert.equal(processSpy.mock.callCount(), 1, 'processById must not be retried redundantly in the same run');
    processSpy.mock.restore();
  }
});

test('out_selection_ and out_selection_list_ suppress delayed ACK in delayed-ack and outbox', async () => {
  for (const prefix of ['out_selection_', 'out_selection_list_']) {
    const d1 = createRealD1();
    const storage = createMockDOStorage();
    const env = makeEnv(d1);
    const waId = '919100000201';
    const batchKey = `batch_${prefix}suppressed`;
    seedCustomer(d1, waId);
    seedJob(d1, batchKey, waId);
    await OutboxService.enqueue(d1, {
      dedupeKey: `${prefix}${batchKey}`,
      customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Selection reply ready' }
    });
    let finish;
    const running = runWithDelayedAck(
      { db: d1, env, storage, now: () => 15000, delay: createTestDelay().delayFn },
      () => new Promise(resolve => { finish = resolve; }),
      batchKey,
      waId,
      false,
      0
    );
    await new Promise(resolve => setImmediate(resolve));
    finish({ success: true, status: 'menu_handled' });
    assert.equal((await running).ackSent, false);
    assert.equal(countOutboxByDedupe(d1, `out_ack_${batchKey}`), 0, `${prefix} must suppress ACK insert`);

    // Also verify OutboxService.processPending cancels a pre-existing ACK when selection reply exists
    const batchKey2 = `batch_${prefix}pending_ack`;
    seedJob(d1, batchKey2, waId);
    const preAck = await OutboxService.enqueue(d1, {
      dedupeKey: `out_ack_${batchKey2}`,
      customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Your messages are being processed.' }
    });
    await OutboxService.enqueue(d1, {
      dedupeKey: `${prefix}${batchKey2}`,
      customerWaId: waId,
      payload: { to: waId, type: 'text', text: 'Selection reply ready 2' }
    });
    assert.equal((await OutboxService.processById(d1, env, preAck.id)).outcome, 'skipped');
    assert.equal(d1.sqlite.prepare('SELECT status FROM outbox WHERE id = ?').get(preAck.id).status, 'cancelled');
    d1.sqlite.close();
  }
});
