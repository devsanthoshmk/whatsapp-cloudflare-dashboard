import type { Env, Message } from '../types.ts';
import { AIGatewayService } from './ai-gateway.ts';
import { CatalogValidationService } from './catalog-validation.ts';
import { BillingEngine } from './billing.ts';
import { OutboxService } from './outbox.ts';
import type { ValidatedOrderItem } from '../contracts/order.ts';
import { buildProductMenu, inferMenuActionFromMessages, productMenuShortcuts } from './product-menu.ts';

export async function sha256Hex(message: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministically derives an HMAC-scoped secret bill token for customer view.
 * Plaintext token is never persisted in the database; only token_hash is stored at rest.
 * Requires AUTH_SECRET from environment.
 */
export async function deriveBillToken(secret: string, orderId: string, revision: number = 1): Promise<string> {
  if (!secret) {
    throw new Error('AUTH_SECRET is required to derive bill token');
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = enc.encode(`${orderId}:rev${revision}`);
  const signature = await crypto.subtle.sign('HMAC', key, data);
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export class OrderProcessor {
  /**
   * Process a frozen batch of inbound messages for a customer.
   * Includes bounded recent conversation context to resolve clarifications without repeating previous orders.
   * Atomic single D1 transaction covers order, items, messages, bill, outbox, and event.
   * Strictly enforces media presence: if media download is pending, returns nonterminal media_pending;
   * if failed/unsupported, creates review_required order (NEVER partial caption-only orders).
   */
  static async processBatch(
    db: D1Database,
    env: Env,
    batchKey: string,
    customerWaId: string,
    messageIds: string[],
    existingOrderId?: string
  ): Promise<{ success: boolean; orderId?: string; status: string; error?: string }> {
    const now = Math.floor(Date.now() / 1000);

    // 1. Idempotency Precheck: Check if this batch was already processed
    if (!existingOrderId) {
      const existingOrder = await db.prepare(
        'SELECT id, status FROM orders WHERE batch_key = ?1'
      ).bind(batchKey).first<{ id: string; status: string }>();

      if (existingOrder) {
        return { success: true, orderId: existingOrder.id, status: existingOrder.status };
      }
    }
    const existingMenu = await db.prepare('SELECT id FROM outbox WHERE dedupe_key = ?1')
      .bind(`${batchKey}_menu_0`).first<{ id: string }>();
    if (existingMenu) return { success: true, status: 'menu_handled' };

    // 2. Validate mandatory environment configuration
    if (!env.AUTH_SECRET) {
      throw new Error('AUTH_SECRET is required on server for cryptographic bill security');
    }

    const rawAppUrl = (env.PUBLIC_APP_URL || 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev').trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawAppUrl);
    } catch {
      throw new Error(`Invalid PUBLIC_APP_URL: "${rawAppUrl}"`);
    }

    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`PUBLIC_APP_URL must use https:// protocol, got: ${parsedUrl.protocol}`);
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error('PUBLIC_APP_URL must not contain embedded user credentials');
    }
    const publicAppUrl = parsedUrl.origin;

    // 3. Check if automation is globally paused
    const pausedConfig = await db.prepare(
      "SELECT value_json FROM automation_config WHERE key = 'automation_paused'"
    ).first<{ value_json: string }>();

    if (pausedConfig) {
      try {
        const val = JSON.parse(pausedConfig.value_json);
        if (val?.paused === true) {
          if (existingOrderId) {
            await db.prepare("UPDATE orders SET status = 'review_required', notes = 'Automation is paused', updated_at = ?1 WHERE id = ?2").bind(now, existingOrderId).run();
          }
          await this.logAdminEvent(db, 'automation.paused_skip', 'batch', batchKey, customerWaId, {
            reason: 'Automation is paused by admin'
          });
          return { success: false, status: 'paused', error: 'Automation is currently paused' };
        }
      } catch {
        // Ignore parse error
      }
    }

    // 3b. Check for one active open clarification draft for this customer to resolve follow-ups
    let activeClarOrder: { id: string; batch_key: string; revision: number } | null = null;
    let clarSourceMessages: Message[] = [];

    if (!existingOrderId) {
      activeClarOrder = await db.prepare(
        "SELECT id, batch_key, revision FROM orders WHERE customer_wa_id = ?1 AND status = 'clarification_needed' ORDER BY created_at DESC LIMIT 1"
      ).bind(customerWaId).first<{ id: string; batch_key: string; revision: number }>();

      if (activeClarOrder) {
        const { results: clarMsgRows } = await db.prepare(
          "SELECT message_id FROM order_messages WHERE order_id = ?1"
        ).bind(activeClarOrder.id).all<{ message_id: string }>();

        if (clarMsgRows && clarMsgRows.length > 0) {
          const clarPlaceholders = clarMsgRows.map((_, i) => `?${i + 1}`).join(',');
          const { results: clarMsgs } = await db.prepare(
            `SELECT * FROM messages WHERE id IN (${clarPlaceholders})`
          ).bind(...clarMsgRows.map(r => r.message_id)).all<Message>();
          clarSourceMessages = clarMsgs || [];
        }
      }
    }

    // 4. Batch Bounds: limit message count
    if (messageIds.length > 15) {
      const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const note = 'Batch exceeds limit of 15 messages. Requires manual review.';
      const batchStmts: D1PreparedStatement[] = [
        db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET
            status = 'review_required',
            notes = excluded.notes,
            updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, note, now)
      ];

      for (const mId of messageIds) {
        batchStmts.push(
          db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, mId, now)
        );
      }
      // A safety limit must still give both the customer and admin a final outcome.
      batchStmts.push(db.prepare(`
        INSERT OR IGNORE INTO outbox
          (id, dedupe_key, customer_wa_id, payload_json, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?5)
      `).bind(`out_limit_${orderId}`, `out_review_${batchKey}`, customerWaId,
        JSON.stringify({ to: customerWaId, type: 'text', text: 'Your order has not been placed. This message batch needs a staff review; please wait for the store to follow up.' }), now));
      batchStmts.push(db.prepare(`
        INSERT INTO admin_events
          (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
        VALUES (?1, 'order.review_required', 'order', ?2, ?3, ?4, ?5)
      `).bind(`evt_${crypto.randomUUID()}`, orderId, customerWaId,
        JSON.stringify({ reason: note, messageCount: messageIds.length }), now));
      await db.batch(batchStmts);

      return { success: true, orderId, status: 'review_required' };
    }

    // 5. Fetch the actual message records
    const placeholders = messageIds.map((_, i) => `?${i + 1}`).join(',');
    const { results: messages } = await db.prepare(
      `SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY created_at ASC`
    ).bind(...messageIds).all<Message>();

    if (!messages || messages.length === 0) {
      if (existingOrderId) {
        await db.prepare("UPDATE orders SET status = 'failed', notes = 'No matching messages found for batch', updated_at = ?1 WHERE id = ?2").bind(now, existingOrderId).run();
      }
      return { success: false, status: 'no_messages', error: 'No matching messages found for batch' };
    }

    // 6. Media Validation & Download Check (CRITICAL: NEVER partially process caption-only on missing media)
    for (const msg of messages) {
      const isMediaMessage = ['image', 'document', 'audio', 'video', 'sticker'].includes(msg.type) ||
        Boolean(msg.media_mime) ||
        Boolean(msg.media_filename);

      if (isMediaMessage && !msg.media_r2_key) {
        // Check if media download permanently failed
        const isPermanentFailure = msg.status === 'failed' ||
          msg.error_code != null ||
          (msg.body && (
            msg.body.includes('[Media download failed') ||
            msg.body.includes('MEDIA_FAILURE') ||
            msg.body.includes('MEDIA_DOWNLOAD_FAILED') ||
            msg.body.includes('MEDIA_UNRESOLVABLE') ||
            msg.body.includes('media_capped_free_limit')
          ));

        if (isPermanentFailure) {
          const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          const reason = `Attachment download failed for message ${msg.id}: ${msg.error_message || 'media unavailable'}.`;
          const batchStmts: D1PreparedStatement[] = [
            db.prepare(`
              INSERT INTO orders (
                id, customer_wa_id, batch_key, status, revision, demo_flag,
                subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
                notes, created_at, updated_at
              ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
              ON CONFLICT(id) DO UPDATE SET
                status = 'review_required',
                notes = excluded.notes,
                updated_at = excluded.updated_at
            `).bind(orderId, customerWaId, batchKey, reason, now)
          ];

          for (const m of messages) {
            batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
          }

          const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          batchStmts.push(
            db.prepare(`
              INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
              VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
              ON CONFLICT(dedupe_key) DO NOTHING
            `).bind(outboxId, `out_review_${batchKey}`, customerWaId, JSON.stringify({
              to: customerWaId,
              type: 'text',
              text: 'We received your message with an attachment, but could not download the file. Please resend the photo or prescription.'
            }), now)
          );

          const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          batchStmts.push(
            db.prepare(`
              INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
              VALUES (?1, 'order.review_required', 'order', ?2, ?3, ?4, ?5)
            `).bind(cursorId, orderId, customerWaId, JSON.stringify({ batchKey, reason }), now)
          );

          await db.batch(batchStmts);
          return { success: true, orderId, status: 'review_required' };
        }

        // Check if download is still pending (bounded wait window up to 20 seconds from message creation)
        const messageAge = now - (msg.created_at || now);
        if (messageAge < 20) {
          // Non-terminal: DO will re-arm alarm to wait for download to finish
          return { success: false, status: 'media_pending', error: `Media download in progress for message ${msg.id}` };
        }

        // Bounded wait exceeded (>20s): mark review_required
        const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const timeoutReason = `Media download timed out after ${messageAge}s for message ${msg.id}.`;
        const batchStmts: D1PreparedStatement[] = [
          db.prepare(`
            INSERT INTO orders (
              id, customer_wa_id, batch_key, status, revision, demo_flag,
              subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
              notes, created_at, updated_at
            ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
            ON CONFLICT(id) DO UPDATE SET
              status = 'review_required',
              notes = excluded.notes,
              updated_at = excluded.updated_at
          `).bind(orderId, customerWaId, batchKey, timeoutReason, now)
        ];

        for (const m of messages) {
          batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
        }

        await db.batch(batchStmts);
        return { success: true, orderId, status: 'review_required' };
      }

      // Validate supported MIME type: only image and PDF supported for extraction
      if (isMediaMessage && msg.media_r2_key) {
        const mime = (msg.media_mime || '').toLowerCase();
        const isSupportedMime = mime.startsWith('image/') || mime === 'application/pdf' || msg.media_filename?.endsWith('.pdf');
        if (!isSupportedMime) {
          // Unsupported modality (audio, video, sticker): route to review_required, NO fake vision fallback
          const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
          const unsupportedReason = `Unsupported media type "${msg.media_mime || msg.type}" for message ${msg.id}. Automated extraction only supports images and PDFs.`;
          const batchStmts: D1PreparedStatement[] = [
            db.prepare(`
              INSERT INTO orders (
                id, customer_wa_id, batch_key, status, revision, demo_flag,
                subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
                notes, created_at, updated_at
              ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
              ON CONFLICT(id) DO UPDATE SET
                status = 'review_required',
                notes = excluded.notes,
                updated_at = excluded.updated_at
            `).bind(orderId, customerWaId, batchKey, unsupportedReason, now)
          ];

          for (const m of messages) {
            batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
          }

          const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          batchStmts.push(
            db.prepare(`
              INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
              VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
              ON CONFLICT(dedupe_key) DO NOTHING
            `).bind(outboxId, `out_review_${batchKey}`, customerWaId, JSON.stringify({
              to: customerWaId,
              type: 'text',
              text: 'We received your audio/video attachment, but our automated system can only process photos and PDF documents. Please send an image or text message.'
            }), now)
          );

          await db.batch(batchStmts);
          return { success: true, orderId, status: 'review_required' };
        }
      }
    }

    // 7. Fetch bounded recent customer messages (last 6 messages outside current batch) for context
    const historyPlaceholders = messageIds.map((_, i) => `?${i + 2}`).join(',');
    const { results: recentHistory } = await db.prepare(`
      SELECT * FROM messages
      WHERE customer_wa_id = ?1 AND id NOT IN (${historyPlaceholders})
      ORDER BY created_at DESC, rowid DESC
      LIMIT 6
    `).bind(customerWaId, ...messageIds).all<Message>();

    const recentContext = (recentHistory || []).reverse();

    // 8. Retrieve attached media binaries from R2 with r2Obj.size check BEFORE arrayBuffer
    const mediaBuffers: Array<{ messageId: string; mime: string; buffer: ArrayBuffer; filename?: string }> = [];
    let totalMediaBytes = 0;
    const MAX_INDIVIDUAL_BYTES = 5 * 1024 * 1024; // 5 MB per file
    const MAX_TOTAL_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB total
    let unreadableAttachmentFound = false;
    let unreadableReason = '';

    for (const msg of messages) {
      if (msg.media_r2_key) {
        try {
          const r2Obj = await env.MEDIA_BUCKET.get(msg.media_r2_key);
          if (!r2Obj) {
            unreadableAttachmentFound = true;
            unreadableReason = `Attachment ${msg.media_r2_key} in message ${msg.id} could not be retrieved from storage.`;
            break;
          }

          // Check individual size BEFORE buffering
          if (r2Obj.size > MAX_INDIVIDUAL_BYTES) {
            unreadableAttachmentFound = true;
            unreadableReason = `Attachment ${msg.media_r2_key} (${r2Obj.size} bytes) exceeds 5MB limit.`;
            break;
          }

          // Check aggregate size BEFORE buffering
          totalMediaBytes += r2Obj.size;
          if (totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
            unreadableAttachmentFound = true;
            unreadableReason = `Total media size (${totalMediaBytes} bytes) exceeds 10MB limit.`;
            break;
          }

          const buf = await r2Obj.arrayBuffer();
          mediaBuffers.push({
            messageId: msg.id,
            mime: msg.media_mime || r2Obj.httpMetadata?.contentType || 'application/octet-stream',
            buffer: buf,
            filename: msg.media_filename || undefined
          });
        } catch (err: any) {
          unreadableAttachmentFound = true;
          unreadableReason = `Failed to read media attachment for message ${msg.id}: ${err?.message || String(err)}`;
          break;
        }
      }
    }

    if (unreadableAttachmentFound) {
      const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const batchStmts: D1PreparedStatement[] = [
        db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET
            status = 'review_required',
            notes = excluded.notes,
            updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, unreadableReason, now)
      ];

      for (const m of messages) {
        batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
      }

      const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
          VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
          ON CONFLICT(dedupe_key) DO NOTHING
        `).bind(outboxId, `out_review_${batchKey}`, customerWaId, JSON.stringify({
          to: customerWaId,
          type: 'text',
          text: 'We received your message with an attachment, but our automated system could not open it clearly. A pharmacy team member will review it shortly.'
        }), now)
      );

      const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (?1, 'order.review_required', 'order', ?2, ?3, ?4, ?5)
        `).bind(cursorId, orderId, customerWaId, JSON.stringify({ batchKey, reason: unreadableReason }), now)
      );

      await db.batch(batchStmts);
      return { success: true, orderId, status: 'review_required' };
    }

    // 9. Call AI Gateway for multimodal intent and item extraction with bounded context
    let extraction: Awaited<ReturnType<typeof AIGatewayService.extract>>;
    try {
      extraction = await AIGatewayService.extract(env, {
        customerWaId,
        messages,
        recentContext,
        mediaBuffers
      });
    } catch (extractErr: any) {
      if (existingOrderId) {
        await db.prepare("UPDATE orders SET status = 'review_required', notes = ?1, updated_at = ?2 WHERE id = ?3").bind(extractErr.message, now, existingOrderId).run();
      }
      return { success: false, status: 'review_required', error: extractErr.message };
    }

    const customer = await db.prepare(
      'SELECT name FROM customers WHERE wa_id = ?1'
    ).bind(customerWaId).first<{ name: string | null }>();

    // 10. Handle Manual Review Required / Unsupported Capability
    if (extraction.requiresManualReview) {
      const orderId = existingOrderId || `ord_rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const batchStmts: D1PreparedStatement[] = [
        db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET
            status = 'review_required',
            notes = excluded.notes,
            updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, extraction.reviewReason || 'Manual review required', now)
      ];

      for (const m of messages) {
        batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
      }

      const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
          VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
          ON CONFLICT(dedupe_key) DO NOTHING
        `).bind(outboxId, `out_review_${batchKey}`, customerWaId, JSON.stringify({
          to: customerWaId,
          type: 'text',
          text: 'We received your order request, but our system requires manual review. A pharmacy assistant will review it shortly.'
        }), now)
      );

      const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (?1, 'order.review_required', 'order', ?2, ?3, ?4, ?5)
        `).bind(cursorId, orderId, customerWaId, JSON.stringify({ batchKey, reason: extraction.reviewReason }), now)
      );

      await db.batch(batchStmts);
      return { success: true, orderId, status: 'review_required' };
    }

    const menuAction = extraction.menuAction ??
      (extraction.intent !== 'order' && !mediaBuffers.length
        ? inferMenuActionFromMessages(messages, recentContext)
        : undefined);
    if (extraction.menuMessages?.length || menuAction) {
      const menu = extraction.menuMessages?.length
        ? extraction.menuMessages
        : await buildProductMenu(db, menuAction!);
      const eventId = `evt_menu_${batchKey}`;
      const statements = menu.map((interactive, index) => db.prepare(`
        INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
        SELECT ?1, ?2, ?3, 'interactive', ?4, 'pending', 0, ?5, ?5, ?5
        WHERE NOT EXISTS (SELECT 1 FROM admin_events WHERE cursor_id = ?6)
        ON CONFLICT(dedupe_key) DO NOTHING
      `).bind(`out_${crypto.randomUUID()}`, `${batchKey}_menu_${index}`, customerWaId,
        JSON.stringify({ to: customerWaId, type: 'interactive', interactive }), now, eventId));
      statements.push(db.prepare(`
        INSERT OR IGNORE INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
        VALUES (?1, 'customer.product_menu_queued', 'batch', ?2, ?3, ?4, ?5)
      `).bind(eventId, batchKey, customerWaId,
        JSON.stringify({ mode: menuAction?.mode, messageCount: menu.length }), now));
      if (existingOrderId) {
        statements.push(db.prepare(
          "UPDATE orders SET status = 'cancelled', notes = 'Product browsing, no order placed', updated_at = ?1 WHERE id = ?2"
        ).bind(now, existingOrderId));
      }
      await db.batch(statements);
      return { success: true, status: 'menu_handled' };
    }

    // 11. Handle Intent: Enquiry or Other (DO NOT place orders for inquiries)
    if (extraction.intent === 'enquiry') {
      if (existingOrderId) {
        await db.prepare("UPDATE orders SET status = 'cancelled', notes = 'Customer inquiry, no order placed', updated_at = ?1 WHERE id = ?2").bind(now, existingOrderId).run();
      }
      await OutboxService.enqueue(db, {
        dedupeKey: `out_enquiry_${batchKey}`,
        customerWaId,
        payload: {
          to: customerWaId,
          type: 'interactive',
          interactive: productMenuShortcuts()
        }
      });

      await this.logAdminEvent(db, 'customer.enquiry_received', 'batch', batchKey, customerWaId, {
        summary: extraction.confidenceSummary,
        issues: extraction.issues
      });

      return { success: true, status: 'enquiry_handled' };
    }

    if (extraction.intent === 'other' || extraction.items.length === 0) {
      if (existingOrderId) {
        await db.prepare("UPDATE orders SET status = 'cancelled', notes = 'Non-order communication', updated_at = ?1 WHERE id = ?2").bind(now, existingOrderId).run();
      }
      const replyText =
        'Thank you for contacting Vydy AYUSH Store. How can we assist you with Ayurvedic wellness products today?';

      await OutboxService.enqueue(db, {
        dedupeKey: `out_other_${batchKey}`,
        customerWaId,
        payload: {
          to: customerWaId,
          type: 'text',
          text: replyText
        }
      });

      await this.logAdminEvent(db, 'customer.non_order_received', 'batch', batchKey, customerWaId, {
        summary: extraction.confidenceSummary
      });

      return { success: true, status: 'other_handled' };
    }

    // 12. (Removed) Blanket extraction.issues guard has been removed.
    // Product-identity ambiguity is now signalled via productIdentityUnknown: true on individual
    // extracted items and handled inside CatalogValidationService.validateItems (step 14 → 15).
    // Informational issues (price uncertainty, category notes, etc.) no longer block ordering.

    // 13. Validate sourceMessageIds belong to allowed batch/context
    const validMessageIds = new Set([...messages.map(m => m.id), ...recentContext.map(m => m.id)]);
    for (const it of extraction.items) {
      if (Array.isArray(it.sourceMessageIds)) {
        it.sourceMessageIds = it.sourceMessageIds.filter((id: string) => validMessageIds.has(id));
      }
    }

    // 14. Validate items against catalog
    const defaultDemoPricePaise = Number(env.DEMO_FALLBACK_PRICE_PAISE) || 10000;
    const validation = await CatalogValidationService.validateItems(db, extraction.items, defaultDemoPricePaise);

    // 15. Handle Ambiguities / Missing Quantities
    if (validation.hasAmbiguities) {
      const orderId = existingOrderId || `ord_clar_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const batchStmts: D1PreparedStatement[] = [
        db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'clarification_needed', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET
            status = 'clarification_needed',
            notes = excluded.notes,
            updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, validation.clarifications.join('; '), now)
      ];

      for (const m of messages) {
        batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
      }

      const clarificationMessage =
        '🌿 *VYDY AYUSH STORE — ORDER CLARIFICATION*\n\n' +
        'Thank you for your order! Before we can confirm your order, please clarify:\n\n' +
        validation.clarifications.map((c, i) => `${i + 1}. ${c}`).join('\n\n') +
        '\n\n_Please reply directly with the missing details._';

      const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO outbox (id, dedupe_key, customer_wa_id, message_type, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
          VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
          ON CONFLICT(dedupe_key) DO NOTHING
        `).bind(outboxId, `out_clarification_${batchKey}`, customerWaId, JSON.stringify({
          to: customerWaId,
          type: 'text',
          text: clarificationMessage
        }), now)
      );

      const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      batchStmts.push(
        db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (?1, 'order.clarification_requested', 'order', ?2, ?3, ?4, ?5)
        `).bind(cursorId, orderId, customerWaId, JSON.stringify({ clarifications: validation.clarifications }), now)
      );

      await db.batch(batchStmts);
      return { success: true, orderId, status: 'clarification_needed' };
    }

    // 16. All items validated: Deterministic Integer Paise Billing with tax-inclusive MRP semantics
    const calculation = BillingEngine.calculateInvoice({
      items: validation.items.map(it => ({
        sku: it.sku,
        name: it.name,
        unit_mrp: it.unitPricePaise / 100, // MRP is tax-inclusive retail price
        quantity: it.quantity,
        gst_rate: it.gstRate
      }))
    });

    const targetOrderId = existingOrderId || activeClarOrder?.id;
    const orderId = targetOrderId || `ord_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    let revision = 1;
    if (targetOrderId) {
      const prevOrder = await db.prepare('SELECT revision FROM orders WHERE id = ?1').bind(targetOrderId).first<any>();
      revision = (prevOrder?.revision || 1) + 1;
    }

    const derivedBillToken = await deriveBillToken(env.AUTH_SECRET, orderId, revision);
    const tokenHash = await sha256Hex(derivedBillToken);
    const invoiceNumber = BillingEngine.generateInvoiceNumber();
    const billExpiresAt = now + 30 * 86400; // 30 days

    const billUrl = `${publicAppUrl}/bill/${derivedBillToken}`;

    const formattedQuote = BillingEngine.formatWhatsAppInvoice(
      invoiceNumber,
      customerWaId,
      calculation,
      customer?.name,
      billUrl
    );

    const billSnapshot = {
      orderId,
      invoiceNumber,
      customerWaId,
      customerName: customer?.name || null,
      status: 'placed',
      items: validation.items,
      subtotalPaise: calculation.subtotal_paise,
      taxPaise: calculation.tax_paise,
      discountPaise: calculation.discount_paise,
      shippingPaise: calculation.shipping_paise,
      totalPaise: calculation.grand_total_paise,
      currency: 'INR',
      generatedAt: now,
      expiresAt: billExpiresAt,
      disclaimer: 'DEMO ORDER — NOT A TAX INVOICE — NO PAYMENT REQUIRED'
    };

    // 17. ATOMIC SINGLE D1 TRANSACTION: order + items + messages + bill + billing_records + outbox + event
    const batchStatements: D1PreparedStatement[] = [];

    // If retrying existing order, clean up old items first
    if (existingOrderId) {
      batchStatements.push(db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(orderId));
    }

    // Order placed
    batchStatements.push(db.prepare(`
      INSERT INTO orders (
        id, customer_wa_id, batch_key, status, revision, demo_flag,
        subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
        currency, notes, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'placed', ?4, 1, ?5, ?6, ?7, ?8, ?9, 'INR', ?10, ?11, ?11)
      ON CONFLICT(id) DO UPDATE SET
        batch_key = excluded.batch_key,
        status = 'placed',
        revision = excluded.revision,
        subtotal_paise = excluded.subtotal_paise,
        tax_paise = excluded.tax_paise,
        discount_paise = excluded.discount_paise,
        shipping_paise = excluded.shipping_paise,
        total_paise = excluded.total_paise,
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `).bind(
      orderId,
      customerWaId,
      batchKey,
      revision,
      calculation.subtotal_paise,
      calculation.tax_paise,
      calculation.discount_paise,
      calculation.shipping_paise,
      calculation.grand_total_paise,
      'Automated demo order placed via AI extraction',
      now
    ));

    // Order Items
    for (const item of validation.items) {
      const itemId = `item_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      batchStatements.push(db.prepare(`
        INSERT INTO order_items (
          id, order_id, sku, name, raw_input_name, quantity,
          unit_price_paise, tax_paise, total_paise, price_source,
          hsn_code, gst_rate, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
      `).bind(
        itemId,
        orderId,
        item.sku || null,
        item.name,
        item.rawInputName,
        item.quantity,
        item.unitPricePaise,
        item.taxPaise,
        item.totalPaise,
        item.priceSource,
        item.hsnCode || null,
        item.gstRate,
        now
      ));
    }

    // Order Messages Join
    for (const msg of messages) {
      batchStatements.push(db.prepare(`
        INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at)
        VALUES (?1, ?2, ?3)
      `).bind(orderId, msg.id, now));
    }

    // Private Bill (token_hash ONLY at rest, ON CONFLICT update on retry)
    batchStatements.push(db.prepare(`
      INSERT INTO private_bills (
        id, order_id, token_hash, expires_at, snapshot_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(order_id) DO UPDATE SET
        token_hash = excluded.token_hash,
        expires_at = excluded.expires_at,
        snapshot_json = excluded.snapshot_json
    `).bind(
      `bill_${orderId}`,
      orderId,
      tokenHash,
      billExpiresAt,
      JSON.stringify(billSnapshot),
      now
    ));

    // Compatibility: billing_records table
    batchStatements.push(db.prepare(`
      INSERT INTO billing_records (
        id, invoice_number, customer_wa_id, status, items_json,
        subtotal, tax_total, tax_breakdown_json, discount_total,
        shipping_fee, rounding_adjustment, grand_total, currency,
        notes, formatted_wa_message, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'draft', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'INR', ?12, ?13, ?14, ?14)
      ON CONFLICT(id) DO UPDATE SET
        invoice_number = excluded.invoice_number,
        items_json = excluded.items_json,
        subtotal = excluded.subtotal,
        tax_total = excluded.tax_total,
        tax_breakdown_json = excluded.tax_breakdown_json,
        discount_total = excluded.discount_total,
        shipping_fee = excluded.shipping_fee,
        rounding_adjustment = excluded.rounding_adjustment,
        grand_total = excluded.grand_total,
        formatted_wa_message = excluded.formatted_wa_message,
        updated_at = excluded.updated_at
    `).bind(
      `billrec_${orderId}`,
      invoiceNumber,
      customerWaId,
      JSON.stringify(calculation.items),
      calculation.subtotal,
      calculation.tax_total,
      JSON.stringify(calculation.tax_breakdown),
      calculation.discount_total,
      calculation.shipping_fee,
      calculation.rounding_adjustment,
      calculation.grand_total,
      'Automated DEMO placed order record',
      formattedQuote,
      now
    ));

    // Atomic Outbox statement (guarantees confirmation message is committed with the order)
    const outboxId = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const outboxDedupeKey = `out_placed_${orderId}_rev${revision}`;
    const outboxPayload = JSON.stringify({
      to: customerWaId,
      type: 'text',
      text: formattedQuote
    });

    batchStatements.push(db.prepare(`
      INSERT INTO outbox (
        id, dedupe_key, customer_wa_id, message_type,
        payload_json, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'text', ?4, 'pending', 0, ?5, ?5, ?5)
      ON CONFLICT(dedupe_key) DO NOTHING
    `).bind(outboxId, outboxDedupeKey, customerWaId, outboxPayload, now));

    // Atomic Admin Event statement (guarantees order event is committed with the order)
    const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const eventDetails = JSON.stringify({
      invoiceNumber,
      itemCount: validation.items.length,
      totalPaise: calculation.grand_total_paise,
      hasDemoPricing: validation.items.some(it => it.priceSource !== 'catalog')
    });

    batchStatements.push(db.prepare(`
      INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
      VALUES (?1, 'order.placed', 'order', ?2, ?3, ?4, ?5)
    `).bind(cursorId, orderId, customerWaId, eventDetails, now));

    // Execute everything in ONE atomic transaction
    await db.batch(batchStatements);

    return { success: true, orderId, status: 'placed' };
  }

  static async logAdminEvent(
    db: D1Database,
    eventType: string,
    entityType: string,
    entityId: string,
    customerWaId: string | null,
    details: Record<string, any>
  ): Promise<void> {
    const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = Math.floor(Date.now() / 1000);

    try {
      await db.prepare(`
        INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      `).bind(
        cursorId,
        eventType,
        entityType,
        entityId,
        customerWaId,
        JSON.stringify(details),
        now
      ).run();
    } catch (err: any) {
      console.warn('[OrderProcessor] Could not log admin event:', err);
    }
  }
}
