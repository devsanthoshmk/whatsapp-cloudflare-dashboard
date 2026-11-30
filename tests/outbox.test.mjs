import test from 'node:test';
import assert from 'node:assert/strict';
import { OutboxService } from '../src/services/outbox.ts';

// ---------------------------------------------------------------------------
// Mock DB factory — extended to support processById, stale-sending, payload inspection
// ---------------------------------------------------------------------------

function createMockDb(opts = {}) {
  const store = new Map();
  let batchLog = [];

  const db = {
    _store: store,
    _batchLog: batchLog,

    prepare(sql) {
      return {
        bind(...params) {
          return {
            async first() {
              if (sql.includes('SELECT id FROM outbox WHERE dedupe_key')) {
                const key = params[0];
                for (const row of store.values()) {
                  if (row.dedupe_key === key) return { id: row.id };
                }
                return null;
              }
              if (sql.includes('SELECT * FROM outbox WHERE id')) {
                return store.get(params[0]) || null;
              }
              if (sql.includes('SELECT * FROM customers WHERE wa_id')) {
                return {
                  wa_id: params[0],
                  csw_expires_at: Math.floor(Date.now() / 1000) + 86400
                };
              }
              return null;
            },
            async all() {
              if (sql.includes('SELECT * FROM outbox')) {
                // Filter to pending/failed only (like processPending query)
                const eligible = Array.from(store.values()).filter(r =>
                  r.status === 'pending' ||
                  (r.status === 'failed' && (r.attempts || 0) < 3)
                );
                return { results: eligible };
              }
              return { results: [] };
            },
            async run() {
              if (sql.includes('INSERT INTO outbox')) {
                const [id, dedupe_key, customer_wa_id, msg_type, payload_json] = params;
                if (Array.from(store.values()).some(r => r.dedupe_key === dedupe_key)) {
                  return { meta: { changes: 0 } };
                }
                store.set(id, {
                  id,
                  dedupe_key,
                  customer_wa_id,
                  message_type: msg_type,
                  payload_json,
                  status: 'pending',
                  attempts: 0,
                  provider_message_id: null,
                  error_message: null,
                  next_attempt_at: 0,
                  updated_at: Math.floor(Date.now() / 1000) - 5,
                });
                return { meta: { changes: 1 } };
              }

              if (sql.includes("SET status = 'sending'")) {
                const id = params[1];
                const row = store.get(id);
                if (row && (row.status === 'pending' || row.status === 'failed')) {
                  row.status = 'sending';
                  row.attempts = (row.attempts || 0) + 1;
                  row.updated_at = params[0];
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }

              if (sql.includes("SET status = 'sent'")) {
                // Both UPDATE outbox SET status='sent' and payload_json update
                // Extract id from last param or by position
                // Params: (providerId, payload_json?, now, id) or (providerId, now, id)
                let id, providerId, newPayloadJson;
                if (sql.includes('payload_json')) {
                  // mock path: (mockProviderId, markedPayload, now, id)
                  [providerId, newPayloadJson, , id] = params;
                } else {
                  // live path: (providerId, now, id)
                  [providerId, , id] = params;
                }
                const row = store.get(id);
                if (row) {
                  row.status = 'sent';
                  row.provider_message_id = providerId;
                  if (newPayloadJson !== undefined) row.payload_json = newPayloadJson;
                }
                return { meta: { changes: 1 } };
              }

              if (sql.includes("SET status = 'failed'")) {
                // error_message is always a SQL literal in our service, never a bind param.
                // All failure-path bind params are: [now, record.id]
                const id = params[1];
                const row = store.get(id);
                if (row) {
                  row.status = 'failed';
                  const m = sql.match(/error_message\s*=\s*'([^']+)'/);
                  row.error_message = m ? m[1] : 'UNKNOWN_FAILURE';
                }
                return { meta: { changes: 1 } };
              }

              // Stale sweep must be checked BEFORE the generic uncertain handler
              // because both SQL strings contain the word 'uncertain'.
              if (sql.includes('UPDATE outbox') && sql.includes("'uncertain'") && sql.includes('updated_at <= ?2')) {
                // params: [now, staleThreshold] — error_message is a SQL literal
                const staleThreshold = params[1];
                for (const row of store.values()) {
                  if (row.status === 'sending' && row.updated_at <= staleThreshold) {
                    row.status = 'uncertain';
                    row.error_message = 'STALE_SENDING';
                  }
                }
                return { meta: { changes: 1 } };
              }

              if (sql.includes("SET status = 'uncertain'")) {
                // Network/HTTP error path: params are [errMsg, now, id]
                const id = params[params.length - 1];
                const row = store.get(id);
                if (row) {
                  row.status = 'uncertain';
                  row.error_message = typeof params[0] === 'string' ? params[0] : 'UNCERTAIN';
                }
                return { meta: { changes: 1 } };
              }

              return { meta: { changes: 1 } };
            }
          };
        }
      };
    },

    async batch(stmts) {
      for (const st of stmts) {
        await st.run();
      }
    }
  };

  return db;
}

// ---------------------------------------------------------------------------
// Existing tests (preserved)
// ---------------------------------------------------------------------------

test('OutboxService: Deduplication key prevents duplicate entries', async () => {
  const db = createMockDb();

  const res1 = await OutboxService.enqueue(db, {
    dedupeKey: 'unique_quote_123',
    customerWaId: '919876543210',
    payload: { to: '919876543210', type: 'text', text: 'Quote 1' }
  });
  assert.equal(res1.alreadyExisted, false);

  const res2 = await OutboxService.enqueue(db, {
    dedupeKey: 'unique_quote_123',
    customerWaId: '919876543210',
    payload: { to: '919876543210', type: 'text', text: 'Duplicate Quote 1' }
  });
  assert.equal(res2.alreadyExisted, true);
  assert.equal(res2.id, res1.id);
});

test('OutboxService: Mock mode dispatches safely without external HTTP calls', async () => {
  const db = createMockDb();

  await OutboxService.enqueue(db, {
    dedupeKey: 'test_mock_send',
    customerWaId: '919876543210',
    payload: { to: '919876543210', type: 'text', text: 'Hello Test' }
  });

  const env = {
    DB: db,
    MOCK_OUTBOUND: 'true'
  };

  const dispatchResult = await OutboxService.processPending(db, env, 5);
  assert.equal(dispatchResult.processed, 1);
  assert.equal(dispatchResult.sent, 1);
  assert.equal(dispatchResult.uncertain, 0);
  assert.equal(dispatchResult.failed, 0);
});

// ---------------------------------------------------------------------------
// New tests
// ---------------------------------------------------------------------------

test('OutboxService: Mock dispatch persists mock:true in payload_json', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'mock_indicator_test',
    customerWaId: '919111111111',
    payload: { to: '919111111111', type: 'text', text: 'Mock indicator test' }
  });

  await OutboxService.processPending(db, { MOCK_OUTBOUND: 'true' }, 5);

  const row = db._store.get(id);
  assert.ok(row, 'row must exist after dispatch');
  assert.equal(row.status, 'sent', 'status must be sent');

  const persisted = JSON.parse(row.payload_json);
  assert.equal(persisted.mock, true, 'payload_json must contain mock:true for admin query');
});

test('OutboxService: Mock provider_message_id starts with mock_ (admin-derivable)', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'mock_prefix_test',
    customerWaId: '919222222222',
    payload: { to: '919222222222', type: 'text', text: 'Prefix test' }
  });

  await OutboxService.processPending(db, { MOCK_OUTBOUND: 'true' }, 5);

  const row = db._store.get(id);
  assert.ok(row.provider_message_id, 'provider_message_id must be set');
  assert.ok(
    row.provider_message_id.startsWith('mock_'),
    `provider_message_id '${row.provider_message_id}' must start with mock_`
  );
  // Confirm it encodes the outbox ID so admin API can correlate deterministically
  assert.ok(
    row.provider_message_id.includes(id),
    `provider_message_id must include outbox id '${id}' for deterministic admin correlation`
  );
});

test('OutboxService: processById dispatches single entry by ID', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'processbyid_test',
    customerWaId: '919333333333',
    payload: { to: '919333333333', type: 'text', text: 'Explicit ACK test' }
  });

  const result = await OutboxService.processById(db, { MOCK_OUTBOUND: 'true' }, id);
  assert.equal(result.outcome, 'sent', 'processById must return sent');

  const row = db._store.get(id);
  assert.equal(row.status, 'sent');
});

test('OutboxService: processById skips already-sent entry', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'processbyid_skip_test',
    customerWaId: '919444444444',
    payload: { to: '919444444444', type: 'text', text: 'Already sent' }
  });

  // First dispatch
  await OutboxService.processById(db, { MOCK_OUTBOUND: 'true' }, id);

  // Second call — should skip
  const result = await OutboxService.processById(db, { MOCK_OUTBOUND: 'true' }, id);
  assert.equal(result.outcome, 'skipped');
  assert.ok(result.reason && result.reason.includes('sent'), `expected reason to mention 'sent', got: ${result.reason}`);
});

test('OutboxService: processById returns skipped for unknown id', async () => {
  const db = createMockDb();
  const result = await OutboxService.processById(db, { MOCK_OUTBOUND: 'true' }, 'nonexistent_id');
  assert.equal(result.outcome, 'skipped');
  assert.equal(result.reason, 'not_found');
});

test('OutboxService: missing YCLOUD_API_KEY without MOCK_OUTBOUND fails with NOT_SENT', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'no_creds_test',
    customerWaId: '919555555555',
    payload: { to: '919555555555', type: 'text', text: 'No creds' }
  });

  // No YCLOUD_API_KEY and MOCK_OUTBOUND not set — must fail, not make real HTTP calls
  const result = await OutboxService.processPending(db, {}, 5);
  assert.equal(result.failed, 1, 'must fail when no creds and no mock mode');
  assert.equal(result.sent, 0);

  const row = db._store.get(id);
  assert.equal(row.status, 'failed');
  // Error message must reflect configuration failure, not a live attempt
  assert.ok(
    row.error_message && (row.error_message.includes('NOT_SENT') || row.error_message.includes('MOCK_OUTBOUND')),
    `error_message should indicate NOT_SENT config issue, got: ${row.error_message}`
  );
});

test('OutboxService: missing YCLOUD_WHATSAPP_FROM with API key present fails with NOT_SENT', async () => {
  const db = createMockDb();

  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'no_from_test',
    customerWaId: '919666666666',
    payload: { to: '919666666666', type: 'text', text: 'No from number' }
  });

  // API key present but no YCLOUD_WHATSAPP_FROM configured
  const result = await OutboxService.processPending(db, { YCLOUD_API_KEY: 'some_key' }, 5);
  assert.equal(result.failed, 1, 'must fail when YCLOUD_WHATSAPP_FROM absent');

  const row = db._store.get(id);
  assert.equal(row.status, 'failed');
  assert.ok(
    row.error_message && row.error_message.includes('YCLOUD_WHATSAPP_FROM'),
    `error_message should mention YCLOUD_WHATSAPP_FROM, got: ${row.error_message}`
  );
});

test('OutboxService: stale sending entries get marked uncertain in processPending sweep', async () => {
  const db = createMockDb();

  // Insert a record and manually set it to 'sending' with a very old updated_at
  const { id } = await OutboxService.enqueue(db, {
    dedupeKey: 'stale_sending_test',
    customerWaId: '919777777777',
    payload: { to: '919777777777', type: 'text', text: 'Stale sending test' }
  });

  const row = db._store.get(id);
  row.status = 'sending';
  row.updated_at = Math.floor(Date.now() / 1000) - 200; // 200s ago > 90s threshold

  // processPending sweep should mark it uncertain
  await OutboxService.processPending(db, { MOCK_OUTBOUND: 'true' }, 5);

  const updatedRow = db._store.get(id);
  assert.equal(
    updatedRow.status,
    'uncertain',
    `stale sending row must be marked uncertain, got: ${updatedRow.status}`
  );
  assert.ok(
    updatedRow.error_message && updatedRow.error_message.includes('STALE_SENDING'),
    `error message must mention STALE_SENDING, got: ${updatedRow.error_message}`
  );
});
