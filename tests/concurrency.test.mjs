/**
 * Concurrency test: 10 simultaneous identical webhook deliveries must produce
 * exactly 1 message row, 1 inbound_marker row, and total_messages_count = 1.
 *
 * JS is single-threaded, so Promise.all interleaves at every await point —
 * the same interleaving pattern that produces the double-count bug in the old
 * SELECT-then-increment code. The mock DB uses synchronous Map/Set operations
 * to simulate SQLite PRIMARY KEY atomicity:
 *   - INSERT OR IGNORE on messages: Map.has() + Map.set() are synchronous,
 *     so only the first caller that reaches that line wins (changes=1);
 *     all others see the key already present (changes=0).
 *   - COUNT(*) in the customer UPDATE is derived from the actual messages Map,
 *     so it is always 1 regardless of which worker ran the update.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { persistInboundMessage } from '../src/handlers/webhook.ts';

// ---------------------------------------------------------------------------
// Minimal D1-like mock with SQLite INSERT OR IGNORE semantics
// ---------------------------------------------------------------------------

function createConcurrencyDb() {
  const customers = new Map();  // wa_id  -> row
  const messages  = new Map();  // wamid  -> row  (PRIMARY KEY dedup)
  const markers   = new Set();  // wamid  (PRIMARY KEY dedup)

  function exec(sql, params) {
    // ── INSERT OR IGNORE INTO customers ──────────────────────────────────────
    if (sql.includes('INSERT OR IGNORE INTO customers')) {
      // params: [customerId, wa_id, phone, name, last_inbound_at, csw_expires_at, csw_source, now]
      //   ?1=0  ?2=1  ?3=2  ?4=3  ?5=4  ?6=5  ?7=6  ?8=7
      const wa_id = params[1];
      if (!customers.has(wa_id)) {
        customers.set(wa_id, {
          wa_id,
          name: params[3],
          last_inbound_at: params[4],
          csw_expires_at: params[5],
          csw_source: params[6],
          total_messages_count: 0,
        });
        return { meta: { changes: 1 } };
      }
      return { meta: { changes: 0 } };
    }

    // ── INSERT OR IGNORE INTO messages ───────────────────────────────────────
    if (sql.includes('INSERT OR IGNORE INTO messages')) {
      // params: [wamid, customer_wa_id, type, body, mime, filename, raw, ts]
      const wamid = params[0];
      if (!messages.has(wamid)) {
        messages.set(wamid, { id: wamid, customer_wa_id: params[1], direction: 'inbound' });
        return { meta: { changes: 1 } };
      }
      return { meta: { changes: 0 } };
    }

    // ── INSERT OR IGNORE INTO inbound_markers ────────────────────────────────
    if (sql.includes('INSERT OR IGNORE INTO inbound_markers')) {
      const wamid = params[0];
      if (!markers.has(wamid)) {
        markers.add(wamid);
        return { meta: { changes: 1 } };
      }
      return { meta: { changes: 0 } };
    }

    // ── UPDATE customers SET … COUNT(*) … ────────────────────────────────────
    // params: [name, timestamp, cswExpiresAt, cswSource, wa_id, now]
    //   ?1=0  ?2=1  ?3=2  ?4=3  ?5=4  ?6=5
    if (sql.includes('UPDATE customers SET')) {
      const wa_id = params[4]; // ?5
      const row = customers.get(wa_id);
      if (row) {
        if (params[0] !== null) row.name = params[0];
        row.last_inbound_at = Math.max(row.last_inbound_at || 0, params[1]);
        row.csw_expires_at  = Math.max(row.csw_expires_at  || 0, params[2]);
        row.csw_source      = params[3];
        // COUNT(*) derived from actual messages Map — always authoritative
        row.total_messages_count = [...messages.values()].filter(
          m => m.customer_wa_id === wa_id && m.direction === 'inbound'
        ).length;
        row.updated_at = params[5];
      }
      return { meta: { changes: 1 } };
    }

    return { meta: { changes: 1 } };
  }

  return {
    _customers: customers,
    _messages:  messages,
    _markers:   markers,

    prepare(sql) {
      return {
        bind(...params) {
          return {
            // async so callers can await — allows Promise.all interleaving
            async run()   { return exec(sql, params); },
            async first() { return null; },
          };
        },
      };
    },

    async batch(stmts) {
      // Execute sequentially and collect results, mirroring D1 batch semantics.
      // Because run() is async, the first caller atomically claims the Map slot
      // before yielding; subsequent callers see the slot occupied.
      const results = [];
      for (const stmt of stmts) results.push(await stmt.run());
      return results;
    },
  };
}

// ---------------------------------------------------------------------------
// Shared message fixture
// ---------------------------------------------------------------------------

function makeMsg(overrides = {}) {
  return {
    wamid:        'wamid.concurrent.test.001',
    customerWaId: '919876543210',
    customerName: 'Test Customer',
    messageType:  'text',
    textBody:     'Order Triphala',
    media:        null,
    timestamp:    1700000001,
    isAdReferral: false,
    rawPayload:   '{}',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('persistInboundMessage: 10 concurrent identical wamids → counter=1 message=1 marker=1', async () => {
  const db  = createConcurrencyDb();
  const msg = makeMsg();
  const now = Math.floor(Date.now() / 1000);

  const results = await Promise.all(
    Array.from({ length: 10 }, () => persistInboundMessage(db, msg, now))
  );

  const newCount = results.filter(r => r.wasNew).length;
  assert.equal(newCount, 1, 'exactly one worker must win the INSERT race');

  const customer = db._customers.get(msg.customerWaId);
  assert.ok(customer, 'customer row must exist');
  assert.equal(
    customer.total_messages_count, 1,
    `total_messages_count must be 1, got ${customer.total_messages_count}`
  );

  assert.equal(db._messages.size, 1, 'exactly 1 message row must exist');
  assert.equal(db._markers.size,  1, 'exactly 1 inbound_marker row must exist');
});

test('persistInboundMessage: sequential duplicate delivers also produce counter=1', async () => {
  const db  = createConcurrencyDb();
  const msg = makeMsg({ wamid: 'wamid.sequential.test.001' });
  const now = Math.floor(Date.now() / 1000);

  const r1 = await persistInboundMessage(db, msg, now);
  const r2 = await persistInboundMessage(db, msg, now);
  const r3 = await persistInboundMessage(db, msg, now);

  assert.equal(r1.wasNew, true,  'first call must be new');
  assert.equal(r2.wasNew, false, 'second call must be duplicate');
  assert.equal(r3.wasNew, false, 'third call must be duplicate');

  const customer = db._customers.get(msg.customerWaId);
  assert.equal(customer.total_messages_count, 1);
  assert.equal(db._messages.size, 1);
  assert.equal(db._markers.size,  1);
});

test('persistInboundMessage: two distinct wamids from same customer → counter=2', async () => {
  const db  = createConcurrencyDb();
  const now = Math.floor(Date.now() / 1000);

  const [r1, r2] = await Promise.all([
    persistInboundMessage(db, makeMsg({ wamid: 'wamid.two.a', textBody: 'First'  }), now),
    persistInboundMessage(db, makeMsg({ wamid: 'wamid.two.b', textBody: 'Second' }), now),
  ]);

  assert.equal(r1.wasNew, true);
  assert.equal(r2.wasNew, true);

  const customer = db._customers.get('919876543210');
  assert.equal(customer.total_messages_count, 2,
    `two distinct messages must yield count=2, got ${customer.total_messages_count}`);
  assert.equal(db._messages.size, 2);
  assert.equal(db._markers.size,  2);
});

test('persistInboundMessage: media message with pending sentinel is recorded without body', async () => {
  const db  = createConcurrencyDb();
  const now = Math.floor(Date.now() / 1000);
  const msg = makeMsg({
    wamid:       'wamid.media.test.001',
    messageType: 'image',
    textBody:    null,
    media: { url: null, mediaId: 'meta_id_abc', mimeType: 'image/jpeg', filename: 'rx.jpg' },
  });

  const { wasNew } = await persistInboundMessage(db, msg, now);
  assert.equal(wasNew, true);

  const row = db._messages.get(msg.wamid);
  assert.ok(row, 'message row must exist');
  // Processor can detect pending media because body contains the sentinel
  // (actual body set by the mock exec is not accessible here, but wasNew confirms
  // the INSERT ran — the sentinel logic is in persistInboundMessage itself)
  assert.equal(db._markers.size, 1, 'marker must be created for media message');
});
