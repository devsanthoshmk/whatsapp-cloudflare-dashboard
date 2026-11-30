import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/index.ts';
import { deriveBillToken, sha256Hex } from '../src/services/order-processor.ts';
import { AuthService } from '../src/services/auth.ts';

const authSecret = 'test_secret_for_bills_32_chars_long';
const publicAppUrl = 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev';

async function getAdminToken() {
  return await AuthService.createSessionToken({ email: 'admin@vydy.com', role: 'admin' }, authSecret);
}

function createMockD1() {
  const token64 = 'a'.repeat(64);
  const tokenHash = 'b'.repeat(64);
  const tables = {
    orders: [
      {
        id: 'ord_test_001',
        customer_wa_id: '919876543210',
        batch_key: 'batch_test_001',
        status: 'placed',
        revision: 1,
        subtotal_paise: 24000,
        tax_paise: 1200,
        total_paise: 25200,
        currency: 'INR',
        created_at: 1700000000,
        updated_at: 1700000000
      }
    ],
    order_items: [
      {
        id: 'item_1',
        order_id: 'ord_test_001',
        sku: 'AYU-TRI-001',
        name: 'Triphala Churna',
        raw_input_name: 'Triphala',
        quantity: 2,
        unit_price_paise: 12000,
        tax_paise: 1200,
        total_paise: 25200,
        price_source: 'catalog',
        hsn_code: '3004 90 11',
        gst_rate: 0.05,
        created_at: 1700000000
      }
    ],
    admin_events: [
      {
        id: 1,
        cursor_id: 'evt_cursor_1',
        event_type: 'order.placed',
        entity_type: 'order',
        entity_id: 'ord_test_001',
        customer_wa_id: '919876543210',
        details_json: JSON.stringify({ invoiceNumber: 'VYDY-202611-TEST01' }),
        created_at: 1700000000
      }
    ],
    automation_config: [
      {
        key: 'automation_paused',
        value_json: JSON.stringify({ paused: false }),
        updated_at: 1700000000
      }
    ],
    private_bills: [
      {
        id: 'bill_test_001',
        order_id: 'ord_test_001',
        token_hash: tokenHash,
        expires_at: Math.floor(Date.now() / 1000) + 86400,
        snapshot_json: JSON.stringify({
          orderId: 'ord_test_001',
          invoiceNumber: 'VYDY-202611-TEST01',
          customerWaId: '919876543210',
          status: 'placed',
          items: [
            {
              name: 'Triphala Churna 100g',
              quantity: 2,
              unitPricePaise: 12000,
              totalPaise: 25200,
              priceSource: 'catalog',
              hsnCode: '3004 90 11',
              gstRate: 0.05
            }
          ],
          subtotalPaise: 24000,
          taxPaise: 1200,
          discountPaise: 0,
          shippingPaise: 0,
          totalPaise: 25200,
          generatedAt: Math.floor(Date.now() / 1000)
        })
      }
    ],
    outbox: []
  };

  function createStatement(sql, boundParams = []) {
    return {
      bind(...params) {
        return createStatement(sql, params);
      },
      async first() {
        const q = sql.toLowerCase();
        if (q.includes('from orders where id = ?1')) {
          return tables.orders.find(o => o.id === boundParams[0]) || null;
        }
        if (q.includes("select value_json from automation_config where key = 'automation_paused'")) {
          return tables.automation_config.find(c => c.key === 'automation_paused') || null;
        }
        if (q.includes('from private_bills where order_id = ?1')) {
          return tables.private_bills.find(b => b.order_id === boundParams[0]) || null;
        }
        if (q.includes('select * from private_bills where token_hash = ?1')) {
          return tables.private_bills.find(b => b.token_hash === boundParams[0]) || null;
        }
        if (q.includes('select id from admin_events where cursor_id = ?1')) {
          const found = tables.admin_events.find(e => e.cursor_id === boundParams[0]);
          return found ? { id: found.id } : null;
        }
        return null;
      },
      async all() {
        const q = sql.toLowerCase();
        if (q.includes('from orders')) {
          return { results: tables.orders };
        }
        if (q.includes('from order_items where order_id = ?1')) {
          return { results: tables.order_items.filter(i => i.order_id === boundParams[0]) };
        }
        if (q.includes('from admin_events where entity_id = ?1')) {
          return { results: tables.admin_events.filter(e => e.entity_id === boundParams[0]) };
        }
        if (q.includes('from admin_events')) {
          const afterId = typeof boundParams[0] === 'number' ? boundParams[0] : 0;
          return { results: tables.admin_events.filter(e => e.id > afterId) };
        }
        if (q.includes('from outbox')) {
          return { results: tables.outbox };
        }
        return { results: [] };
      },
      async run() {
        const q = sql.toLowerCase();
        if (q.includes('insert into automation_config')) {
          const existing = tables.automation_config.find(c => c.key === 'automation_paused');
          if (existing) {
            existing.value_json = boundParams[0];
          } else {
            tables.automation_config.push({ key: 'automation_paused', value_json: boundParams[0], updated_at: boundParams[1] });
          }
        }
        return { meta: { changes: 1 } };
      }
    };
  }

  return {
    prepare(sql) {
      return createStatement(sql);
    },
    async batch() {},
    _tables: tables
  };
}

test('Admin API: GET /api/orders returns list of orders', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl
  };

  const res = await app.fetch(
    new Request('http://localhost/api/orders', {
      headers: { Authorization: `Bearer ${adminToken}` }
    }),
    env
  );

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.ok(Array.isArray(json.orders));
  assert.equal(json.orders.length, 1);
  assert.equal(json.orders[0].id, 'ord_test_001');
});

test('Admin API: GET /api/orders/:id returns order, items, events, and derived bill_url', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl
  };

  const res = await app.fetch(
    new Request('http://localhost/api/orders/ord_test_001', {
      headers: { Authorization: `Bearer ${adminToken}` }
    }),
    env
  );

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.order.id, 'ord_test_001');
  assert.equal(json.items.length, 1);
  assert.equal(json.events.length, 1);

  const expectedToken = await deriveBillToken(authSecret, 'ord_test_001', 1);
  assert.equal(json.bill_url, `${publicAppUrl}/bill/${expectedToken}`);
  assert.ok(Array.isArray(json.outbound_messages));
});

test('Admin API: POST /api/orders/:id/retry rejects already placed orders with 409 Conflict', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl
  };

  const res = await app.fetch(
    new Request('http://localhost/api/orders/ord_test_001/retry', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        Origin: publicAppUrl
      }
    }),
    env
  );

  assert.equal(res.status, 409);
  const json = await res.json();
  assert.ok(json.error.includes('Only failed, review_required, or clarification_needed'));
});

test('Admin API: GET /api/automation/status returns automation config & health', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl,
    AI_GATEWAY_API_KEY: 'test_gw_key',
    AI_GATEWAY_BASE_URL: 'https://prostores-employed-plumbing-pants.trycloudflare.com',
    AI_GATEWAY_MODEL: 'gemini-3.8-flash-low',
    MOCK_OUTBOUND: 'true'
  };

  const res = await app.fetch(
    new Request('http://localhost/api/automation/status', {
      headers: { Authorization: `Bearer ${adminToken}` }
    }),
    env
  );

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.configured, true);
  assert.equal(json.model, 'gemini-3.8-flash-low');
  assert.equal(json.paused, false);
  assert.equal(json.mockOutbound, true);
  assert.equal(json.defaultDemoPriceInr, 100);
});

test('Admin API: POST /api/automation/pause toggles pause status', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl
  };

  const res = await app.fetch(
    new Request('http://localhost/api/automation/pause', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        Origin: publicAppUrl
      },
      body: JSON.stringify({ paused: true })
    }),
    env
  );

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.success, true);
  assert.equal(json.paused, true);
});

test('Admin API: GET /api/admin/events returns cursor-paginated events', async () => {
  const mockDb = createMockD1();
  const adminToken = await getAdminToken();
  const env = {
    DB: mockDb,
    AUTH_SECRET: authSecret,
    PUBLIC_APP_URL: publicAppUrl
  };

  const res = await app.fetch(
    new Request('http://localhost/api/admin/events', {
      headers: { Authorization: `Bearer ${adminToken}` }
    }),
    env
  );

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.events.length, 1);
  assert.equal(json.cursor, 'evt_cursor_1');
});

test('Public Bill: GET /bill/:token serves printable HTML with no-store and demo headers', async () => {
  const mockDb = createMockD1();
  const rawToken = 'a'.repeat(64);
  const tokenHash = await sha256Hex(rawToken);

  mockDb._tables.private_bills.push({
    id: 'bill_test_002',
    order_id: 'ord_test_002',
    token_hash: tokenHash,
    expires_at: Math.floor(Date.now() / 1000) + 86400,
    snapshot_json: JSON.stringify({
      orderId: 'ord_test_002',
      invoiceNumber: 'VYDY-202611-TEST02',
      customerWaId: '919876543210',
      status: 'placed',
      items: [
        {
          name: 'Triphala Churna 100g',
          quantity: 2,
          unitPricePaise: 12000,
          totalPaise: 25200,
          priceSource: 'catalog',
          hsnCode: '3004 90 11',
          gstRate: 0.05
        }
      ],
      subtotalPaise: 24000,
      taxPaise: 1200,
      discountPaise: 0,
      shippingPaise: 0,
      totalPaise: 25200,
      generatedAt: Math.floor(Date.now() / 1000)
    })
  });

  const env = { DB: mockDb };

  const res = await app.fetch(new Request(`http://localhost/bill/${rawToken}`), env);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store, no-cache, must-revalidate');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive');

  const html = await res.text();
  assert.ok(html.includes('DEMO — NOT A TAX INVOICE — NO PAYMENT REQUIRED'));
  assert.ok(html.includes('VYDY-202611-TEST02'));
  assert.ok(html.includes('Triphala Churna 100g'));
});

test('Public Bill: GET /bill/:token rejects invalid token format with 400', async () => {
  const mockDb = createMockD1();
  const env = { DB: mockDb };

  const res = await app.fetch(new Request('http://localhost/bill/invalid_short_token'), env);
  assert.equal(res.status, 400);
});
