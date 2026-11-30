import type { Context } from 'hono';
import type { Env } from '../types.ts';
import { OrderProcessor, sha256Hex, deriveBillToken } from '../services/order-processor.ts';
import { getActivePublicSummary } from '../services/provider-settings.ts';

function escapeHtml(str: any): string {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * GET /api/orders
 * Admin list of orders
 */
export async function handleGetOrders(c: Context<{ Bindings: Env }>) {
  const customerWaId = c.req.query('customer_wa_id');
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 20));

  let sql = 'SELECT * FROM orders';
  const params: any[] = [];

  if (customerWaId) {
    sql += ' WHERE customer_wa_id = ?1';
    params.push(customerWaId);
  }

  sql += ` ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
  params.push(limit);

  const { results: orders } = await c.env.DB.prepare(sql).bind(...params).all<any>();

  return c.json({ orders: orders || [] });
}

/**
 * GET /api/orders/:id
 * Retrieve specific order, items, events, derived bill URL, and sanitized outbound_messages metadata.
 * Only includes bill_url if an actual unexpired private_bills record exists.
 */
export async function handleGetOrderById(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'Order ID is required' }, 400);
  }

  const order = await c.env.DB.prepare(
    'SELECT * FROM orders WHERE id = ?1'
  ).bind(id).first<any>();

  if (!order) {
    return c.json({ error: `Order '${id}' not found` }, 404);
  }

  const { results: items } = await c.env.DB.prepare(
    'SELECT * FROM order_items WHERE order_id = ?1 ORDER BY created_at ASC'
  ).bind(id).all<any>();

  const { results: events } = await c.env.DB.prepare(
    'SELECT * FROM admin_events WHERE entity_id = ?1 ORDER BY created_at ASC'
  ).bind(id).all<any>();

  // Check if an actual unexpired private_bills record exists
  const now = Math.floor(Date.now() / 1000);
  const billRecord = await c.env.DB.prepare(
    'SELECT expires_at FROM private_bills WHERE order_id = ?1'
  ).bind(id).first<{ expires_at: number }>();

  let billUrl: string | null = null;
  if (billRecord && billRecord.expires_at > now && c.env.AUTH_SECRET) {
    const rawAppUrl = (c.env.PUBLIC_APP_URL || 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev').trim().replace(/\/+$/, '');
    const derivedToken = await deriveBillToken(c.env.AUTH_SECRET, order.id, order.revision || 1);
    billUrl = `${rawAppUrl}/bill/${derivedToken}`;
  }

  // Fetch associated outbound_messages metadata (safe without message body or bill tokens)
  const orderDedupePrefix = `out_placed_${order.id}%`;
  const ackDedupeKey = `out_ack_${order.batch_key}`;
  const clarDedupeKey = `out_clarification_${order.batch_key}`;
  const reviewDedupeKey = `out_review_${order.batch_key}`;

  const { results: outboxRows } = await c.env.DB.prepare(`
    SELECT id, dedupe_key, status, provider_message_id, error_message, created_at, updated_at
    FROM outbox
    WHERE dedupe_key LIKE ?1 OR dedupe_key = ?2 OR dedupe_key = ?3 OR dedupe_key = ?4
    ORDER BY created_at ASC
  `).bind(orderDedupePrefix, ackDedupeKey, clarDedupeKey, reviewDedupeKey).all<any>();

  const outbound_messages = (outboxRows || []).map(row => {
    const isMock = Boolean(row.provider_message_id?.startsWith('mock_') || c.env.MOCK_OUTBOUND === 'true');
    return {
      id: row.id,
      status: row.status,
      provider_status: row.status === 'sent' ? (isMock ? 'mock_dispatched' : 'accepted') : row.status,
      mock: isMock,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_error: row.error_message || null
    };
  });

  return c.json({
    order,
    items: items || [],
    events: (events || []).map(e => ({
      ...e,
      details: e.details_json ? JSON.parse(e.details_json) : null
    })),
    bill_url: billUrl,
    outbound_messages
  });
}

/**
 * GET /api/automation/status
 * Check automation configuration and health status
 */
export async function handleGetAutomationStatus(c: Context<{ Bindings: Env }>) {
  const pausedRow = await c.env.DB.prepare(
    "SELECT value_json FROM automation_config WHERE key = 'automation_paused'"
  ).first<{ value_json: string }>();

  let isPaused = false;
  if (pausedRow) {
    try {
      isPaused = JSON.parse(pausedRow.value_json)?.paused === true;
    } catch {
      isPaused = false;
    }
  }

  const defaultDemoPricePaise = Number(c.env.DEMO_FALLBACK_PRICE_PAISE) || 10000;
  let providerSummary: Awaited<ReturnType<typeof getActivePublicSummary>> | null = null;
  try { providerSummary = await getActivePublicSummary(c.env); } catch { /* report unavailable rather than configured from stale env */ }

  return c.json({
    enabled: Boolean(c.env.CUSTOMER_ORDERS_DO),
    configured: providerSummary?.configured ?? false,
    gatewayBaseUrl: providerSummary?.gatewayBaseUrl ?? null,
    model: providerSummary?.model ?? null,
    providerId: providerSummary?.providerId ?? null,
    providerRevision: providerSummary?.revision ?? null,
    paused: isPaused,
    mockOutbound: c.env.MOCK_OUTBOUND === 'true',
    defaultDemoPriceInr: defaultDemoPricePaise / 100
  });
}

/**
 * POST /api/automation/pause
 * Pause or resume automated order processing
 * Body: { paused: boolean }
 */
export async function handlePostAutomationPause(c: Context<{ Bindings: Env }>) {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const paused = Boolean(body?.paused);
  const now = Math.floor(Date.now() / 1000);

  await c.env.DB.prepare(`
    INSERT INTO automation_config (key, value_json, updated_at)
    VALUES ('automation_paused', ?1, ?2)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).bind(JSON.stringify({ paused }), now).run();

  await OrderProcessor.logAdminEvent(
    c.env.DB,
    'automation.pause_toggled',
    'system',
    'automation_config',
    null,
    { paused }
  );

  return c.json({ success: true, paused });
}

/**
 * GET /api/admin/events?after=cursor
 * Monotonic cursor-based event polling
 */
export async function handleGetAdminEvents(c: Context<{ Bindings: Env }>) {
  const afterCursor = c.req.query('after');
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50));

  let afterId = 0;
  if (afterCursor) {
    const row = await c.env.DB.prepare(
      'SELECT id FROM admin_events WHERE cursor_id = ?1'
    ).bind(afterCursor).first<{ id: number }>();
    if (row) {
      afterId = row.id;
    }
  }

  const { results: rawEvents } = await c.env.DB.prepare(`
    SELECT * FROM admin_events
    WHERE id > ?1
    ORDER BY id ASC
    LIMIT ?2
  `).bind(afterId, limit).all<any>();

  const events = (rawEvents || []).map(row => ({
    id: row.id,
    cursorId: row.cursor_id,
    eventType: row.event_type,
    entityType: row.entity_type,
    entityId: row.entity_id,
    customerWaId: row.customer_wa_id,
    details: row.details_json ? JSON.parse(row.details_json) : null,
    createdAt: row.created_at
  }));

  const nextCursor = events.length > 0 ? events[events.length - 1].cursorId : (afterCursor || null);

  return c.json({
    events,
    cursor: nextCursor
  });
}

/**
 * POST /api/orders/:id/retry
 * Retries a failed or clarification-needed order.
 * Strictly forbids retrying already placed orders (returns 409 Conflict).
 * Checks message presence BEFORE mutating state.
 * Dispatches to CustomerOrdersDO queue (NO inline AI execution).
 * Returns HTTP 202 Accepted.
 */
export async function handlePostOrderRetry(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id');
  if (!id) {
    return c.json({ error: 'Order ID is required' }, 400);
  }

  const order = await c.env.DB.prepare(
    'SELECT id, customer_wa_id, batch_key, status, revision FROM orders WHERE id = ?1'
  ).bind(id).first<any>();

  if (!order) {
    return c.json({ error: `Order '${id}' not found` }, 404);
  }

  // Reject retry on placed or completed orders
  const allowedRetryStatuses = ['failed', 'review_required', 'clarification_needed'];
  if (!allowedRetryStatuses.includes(order.status)) {
    return c.json({
      error: `Cannot retry order '${id}' with status '${order.status}'. Only failed, review_required, or clarification_needed orders can be retried.`
    }, 409);
  }

  // 1. Verify joined messages BEFORE mutating state!
  const { results: msgRows } = await c.env.DB.prepare(
    'SELECT message_id FROM order_messages WHERE order_id = ?1'
  ).bind(id).all<{ message_id: string }>();

  const messageIds = (msgRows || []).map(r => r.message_id);

  if (messageIds.length === 0) {
    return c.json({ error: 'No associated messages found for order retry' }, 400);
  }

  const previousStatus = order.status;
  const claimedRevision = (order.revision || 1) + 1;
  const now = Math.floor(Date.now() / 1000);

  // 2. Optimistic transition to 'processing'
  const transition = await c.env.DB.prepare(`
    UPDATE orders
    SET status = 'processing', revision = ?1, updated_at = ?2
    WHERE id = ?3 AND status IN ('failed', 'review_required', 'clarification_needed')
  `).bind(claimedRevision, now, id).run();

  if (!transition.meta || transition.meta.changes === 0) {
    return c.json({ error: 'Order status changed concurrently or retry already in progress' }, 409);
  }

  const retryBatchKey = `retry_${order.batch_key}_rev${claimedRevision}`;

  // 3. Dispatch to Customer's Durable Object for serialized execution (NO inline AI execution!)
  if (c.env.CUSTOMER_ORDERS_DO) {
    try {
      const doId = c.env.CUSTOMER_ORDERS_DO.idFromName(order.customer_wa_id);
      const doStub = c.env.CUSTOMER_ORDERS_DO.get(doId);
      const doRes = await doStub.fetch('http://do/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: order.id,
          customerWaId: order.customer_wa_id,
          batchKey: retryBatchKey,
          messageIds,
          revision: claimedRevision
        })
      });

      if (!doRes.ok) {
        throw new Error(`Coordinator returned HTTP ${doRes.status}`);
      }
    } catch (doErr: any) {
      // Revert state back on coordinator failure
      await c.env.DB.prepare(`
        UPDATE orders
        SET status = ?1, revision = revision - 1, notes = ?2, updated_at = ?3
        WHERE id = ?4 AND status = 'processing' AND revision = ?5
      `).bind(previousStatus, `Failed to enqueue in coordinator: ${doErr.message}`, now, id, claimedRevision).run();

      return c.json({ error: `Failed to enqueue retry in coordinator: ${doErr.message}` }, 500);
    }
  } else {
    // If no DO binding available in environment, queue durable job for scheduled worker
    await c.env.DB.prepare(`
      INSERT INTO automation_jobs (
        id, batch_key, customer_wa_id, phase, status, attempts, lease_expires_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'retry_queued', 'pending', 0, 0, ?4, ?4)
      ON CONFLICT(batch_key) DO UPDATE SET status = 'pending', lease_expires_at = 0, updated_at = excluded.updated_at
    `).bind(`job_retry_${Date.now()}`, retryBatchKey, order.customer_wa_id, now).run();
  }

  // Return HTTP 202 Accepted
  return c.json({
    success: true,
    status: 'processing',
    orderId: order.id,
    batchKey: retryBatchKey
  }, 202);
}

/**
 * GET /bill/:token
 * Public customer-accessible bill route.
 * Strictly validates 64-hex token regex, rejects expired bills (<= now),
 * escapes all rendered customer/item values, and uses CSP nonce for print script.
 */
export async function handleGetPublicBill(c: Context<{ Bindings: Env }>) {
  const token = c.req.param('token');
  if (!token || !/^[0-9a-f]{64}$/i.test(token)) {
    return c.text('Invalid bill token format. Expected 64-character hex string.', 400);
  }

  const tokenHash = await sha256Hex(token);
  const billRecord = await c.env.DB.prepare(
    'SELECT * FROM private_bills WHERE token_hash = ?1'
  ).bind(tokenHash).first<any>();

  if (!billRecord) {
    return c.text('Bill not found or invalid link', 404);
  }

  const now = Math.floor(Date.now() / 1000);
  if (billRecord.expires_at <= now) {
    return c.text('This quotation has expired.', 410);
  }

  let snapshot: any;
  try {
    snapshot = JSON.parse(billRecord.snapshot_json);
  } catch {
    return c.text('Error reading bill snapshot data', 500);
  }

  const nonce = crypto.randomUUID().replace(/-/g, '');

  c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
  c.header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src data:;`);

  const items: any[] = snapshot.items || [];
  const dateStr = new Date(snapshot.generatedAt * 1000).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });

  const subtotalInr = (snapshot.subtotalPaise / 100).toFixed(2);
  const taxInr = (snapshot.taxPaise / 100).toFixed(2);
  const shippingInr = (snapshot.shippingPaise / 100).toFixed(2);
  const discountInr = (snapshot.discountPaise / 100).toFixed(2);
  const totalInr = (snapshot.totalPaise / 100).toFixed(2);

  const safeInvoiceNumber = escapeHtml(snapshot.invoiceNumber);
  const safeCustomerName = snapshot.customerName ? `${escapeHtml(snapshot.customerName)} (${escapeHtml(snapshot.customerWaId)})` : escapeHtml(snapshot.customerWaId);
  const safeStatus = escapeHtml((snapshot.status || 'placed').toUpperCase());

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Vydy AYUSH Store — Demo Quotation #${safeInvoiceNumber}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #f8fafc;
      color: #1e293b;
      line-height: 1.5;
      padding: 16px;
    }
    .container {
      max-width: 680px;
      margin: 0 auto;
      background: #ffffff;
      border-radius: 12px;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -2px rgba(0, 0, 0, 0.05);
      overflow: hidden;
      border: 1px solid #e2e8f0;
    }
    .demo-banner {
      background: #fef3c7;
      border-bottom: 2px solid #f59e0b;
      color: #92400e;
      text-align: center;
      padding: 12px;
      font-weight: 700;
      font-size: 0.875rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
    }
    .header {
      padding: 24px;
      border-bottom: 1px solid #e2e8f0;
    }
    .brand-title {
      font-size: 1.5rem;
      font-weight: 800;
      color: #065f46;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .brand-subtitle {
      color: #64748b;
      font-size: 0.875rem;
      margin-top: 4px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 16px;
      margin-top: 16px;
      background: #f8fafc;
      padding: 12px 16px;
      border-radius: 8px;
      font-size: 0.875rem;
    }
    .meta-item strong {
      display: block;
      color: #475569;
      font-size: 0.75rem;
      text-transform: uppercase;
    }
    .content {
      padding: 24px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
    }
    th {
      text-align: left;
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #64748b;
      padding: 8px 12px;
      border-bottom: 2px solid #e2e8f0;
    }
    td {
      padding: 12px;
      border-bottom: 1px solid #f1f5f9;
      font-size: 0.875rem;
    }
    .text-right { text-align: right; }
    .badge {
      display: inline-block;
      font-size: 0.7rem;
      padding: 2px 6px;
      border-radius: 4px;
      font-weight: 600;
      margin-left: 4px;
    }
    .badge-catalog { background: #dcfce7; color: #166534; }
    .badge-demo { background: #fef3c7; color: #92400e; }
    .totals {
      margin-top: 20px;
      border-top: 2px solid #e2e8f0;
      padding-top: 12px;
    }
    .total-row {
      display: flex;
      justify-content: space-between;
      padding: 6px 0;
      font-size: 0.875rem;
      color: #475569;
    }
    .grand-total {
      font-size: 1.25rem;
      font-weight: 800;
      color: #0f172a;
      border-top: 1px dashed #cbd5e1;
      padding-top: 10px;
      margin-top: 6px;
    }
    .footer {
      background: #f8fafc;
      padding: 20px 24px;
      border-top: 1px solid #e2e8f0;
      text-align: center;
      font-size: 0.8125rem;
      color: #64748b;
    }
    .print-btn {
      display: inline-block;
      margin-top: 12px;
      padding: 8px 18px;
      background: #065f46;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      font-weight: 600;
      font-size: 0.875rem;
      cursor: pointer;
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      .container { border: none; box-shadow: none; max-width: 100%; }
      .print-btn { display: none; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="demo-banner">
      ⚠️ DEMO — NOT A TAX INVOICE — NO PAYMENT REQUIRED
    </div>
    <div class="header">
      <div class="brand-title">🌿 Vydy AYUSH Store</div>
      <div class="brand-subtitle">Automated Order & Quotation Demo</div>
      <div class="meta-grid">
        <div class="meta-item">
          <strong>Order Reference</strong>
          ${safeInvoiceNumber}
        </div>
        <div class="meta-item">
          <strong>Date</strong>
          ${dateStr}
        </div>
        <div class="meta-item">
          <strong>Customer</strong>
          ${safeCustomerName}
        </div>
        <div class="meta-item">
          <strong>Order Status</strong>
          ${safeStatus}
        </div>
      </div>
    </div>
    <div class="content">
      <table>
        <thead>
          <tr>
            <th>Item Details</th>
            <th class="text-right">Qty</th>
            <th class="text-right">Price</th>
            <th class="text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(it => `
            <tr>
              <td>
                <strong>${escapeHtml(it.name)}</strong>
                ${it.priceSource === 'demo_estimate' ? '<span class="badge badge-demo">AI demo estimate</span>' : it.priceSource === 'demo_fallback' ? '<span class="badge badge-demo">Demo fallback</span>' : '<span class="badge badge-catalog">Catalog</span>'}
                ${it.hsnCode ? `<div style="font-size: 0.75rem; color: #64748b;">HSN: ${escapeHtml(it.hsnCode)} | GST: ${(it.gstRate * 100).toFixed(0)}%</div>` : ''}
              </td>
              <td class="text-right">${Number(it.quantity) || 1}</td>
              <td class="text-right">₹${(it.unitPricePaise / 100).toFixed(2)}</td>
              <td class="text-right"><strong>₹${(it.totalPaise / 100).toFixed(2)}</strong></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      <div class="totals">
        <div class="total-row">
          <span>Subtotal</span>
          <span>₹${subtotalInr}</span>
        </div>
        ${snapshot.taxPaise > 0 ? `
          <div class="total-row">
            <span>Applicable GST</span>
            <span>₹${taxInr}</span>
          </div>
        ` : ''}
        ${snapshot.discountPaise > 0 ? `
          <div class="total-row">
            <span>Savings / Discount</span>
            <span>-₹${discountInr}</span>
          </div>
        ` : ''}
        ${snapshot.shippingPaise > 0 ? `
          <div class="total-row">
            <span>Shipping / Delivery</span>
            <span>₹${shippingInr}</span>
          </div>
        ` : ''}
        <div class="total-row grand-total">
          <span>Total</span>
          <span>₹${totalInr}</span>
        </div>
      </div>
    </div>
    <div class="footer">
      <p>This is an automated demonstration receipt. No payment has been processed or requested.</p>
      <button id="print-btn" class="print-btn" type="button">Print / Save PDF</button>
    </div>
  </div>
  <script nonce="${nonce}">
    document.getElementById('print-btn')?.addEventListener('click', function() {
      window.print();
    });
  </script>
</body>
</html>`;

  return c.html(html);
}
