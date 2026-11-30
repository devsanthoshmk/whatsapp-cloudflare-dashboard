import type { Env, Customer } from '../types.ts';

export type WhatsAppInteractive = {
  header?: { type: 'text'; text: string };
  body: { text: string };
  footer?: { text: string };
} & ({
  type: 'button';
  action: { buttons: Array<{ type: 'reply'; reply: { id: string; title: string } }> };
} | {
  type: 'list';
  action: {
    button: string;
    sections: Array<{ title: string; rows: Array<{ id: string; title: string; description?: string }> }>;
  };
});

export interface OutboxMessagePayload {
  orderId?: string;
  to: string;
  type: 'text' | 'image' | 'document' | 'audio' | 'interactive';
  interactive?: WhatsAppInteractive;
  text?: string;
  mediaUrl?: string;
  mediaFilename?: string;
  caption?: string;
  /**
   * Set to true by the outbox service when this entry was dispatched in mock mode.
   * Stored back into payload_json so the admin API can surface it without schema changes.
   * Also derivable from provider_message_id.startsWith('mock_').
   */
  mock?: boolean;
}

export interface OutboxRecord {
  id: string;
  dedupe_key: string;
  customer_wa_id: string;
  message_type: string;
  payload_json: string;
  status: 'pending' | 'sending' | 'sent' | 'uncertain' | 'failed';
  attempts: number;
  provider_message_id: string | null;
  error_message: string | null;
  next_attempt_at: number;
  created_at: number;
  updated_at: number;
}

/** Outbox entries stuck in 'sending' longer than this are presumed lost and marked uncertain. */
const STALE_SENDING_THRESHOLD_SECONDS = 90;

function batchKeyFromAckDedupeKey(dedupeKey: string): string | null {
  if (dedupeKey.startsWith('out_ack_retry_')) return dedupeKey.slice('out_ack_retry_'.length) || null;
  if (dedupeKey.startsWith('out_ack_')) return dedupeKey.slice('out_ack_'.length) || null;
  return null;
}

function retryBatchIdentity(batchKey: string) {
  const match = /^retry_(.+?)(?:_rev(\d+))?$/.exec(batchKey);
  return { orderId: match?.[1] ?? null, revision: match?.[2] ? Number(match[2]) : null };
}

function finalStateForOrder(identifier: string, createdAt: string, revision: string, customer: string, explicitId: string): string {
  const matchingOrders = `SELECT id FROM orders WHERE customer_wa_id = ${customer}
    AND id = COALESCE(${explicitId},
      (SELECT id FROM orders WHERE customer_wa_id = ${customer} AND batch_key = ${identifier}),
      ${identifier})`;
  const orderId = 'matched_order.id';
  return `
    SELECT 1 FROM orders WHERE id IN (${matchingOrders})
      AND (status IN ('placed', 'cancelled') OR (
        status IN ('review_required', 'clarification_needed', 'failed')
        AND updated_at > ${createdAt}
      ))
    UNION ALL
    SELECT 1 FROM (
      SELECT *, RTRIM(dedupe_key, '0123456789') AS key_prefix FROM outbox
    ) AS final_reply
    CROSS JOIN (${matchingOrders}) AS matched_order
    WHERE final_reply.customer_wa_id = ${customer}
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.orderId') END = ${orderId}
        OR key_prefix IN ('out_placed_' || ${orderId} || '_rev',
          'out_review_retry_' || ${orderId} || '_rev', 'out_clarification_retry_' || ${orderId} || '_rev',
          'out_clar_retry_' || ${orderId} || '_rev', 'out_enquiry_retry_' || ${orderId} || '_rev',
          'out_other_retry_' || ${orderId} || '_rev', 'out_menu_retry_' || ${orderId} || '_rev')
        OR dedupe_key IN ('out_review_retry_' || ${orderId}, 'out_clarification_retry_' || ${orderId},
          'out_clar_retry_' || ${orderId}, 'out_enquiry_retry_' || ${orderId},
          'out_other_retry_' || ${orderId}, 'out_menu_retry_' || ${orderId}))
      AND (dedupe_key GLOB 'out_placed_*' OR dedupe_key GLOB 'out_clarification_*'
        OR dedupe_key GLOB 'out_clar_*' OR dedupe_key GLOB 'out_review_*'
        OR dedupe_key GLOB 'out_enquiry_*' OR dedupe_key GLOB 'out_menu_*'
        OR dedupe_key GLOB '*_menu_[0-9]*' OR dedupe_key GLOB 'out_other_*')
      AND COALESCE((
        WITH RECURSIVE revision_tokens(tail, position) AS (
          SELECT dedupe_key, 0
          UNION ALL
          SELECT SUBSTR(tail, INSTR(tail, '_rev') + 4), position + 1
          FROM revision_tokens WHERE INSTR(tail, '_rev') > 0
        )
        SELECT CAST(tail AS INTEGER) >= ${revision}
        FROM revision_tokens
        WHERE position > 0 AND tail GLOB '[0-9]*'
          AND (LTRIM(tail, '0123456789') = '' OR SUBSTR(LTRIM(tail, '0123456789'), 1, 1) = '_')
        ORDER BY position DESC LIMIT 1
      ), created_at >= ${createdAt})
  `;
}

function linkedOrderId(record: OutboxRecord): string | null {
  try {
    const orderId = JSON.parse(record.payload_json)?.orderId;
    return typeof orderId === 'string' ? orderId : null;
  } catch {
    return null;
  }
}

async function hasFinalReplyForAckBatch(db: D1Database, ackBatchKey: string, record: OutboxRecord): Promise<boolean> {
  const retry = retryBatchIdentity(ackBatchKey);
  const row = await db.prepare(`
    SELECT id FROM admin_events WHERE cursor_id = ?1 AND customer_wa_id = ?12
    UNION ALL SELECT id FROM outbox WHERE customer_wa_id = ?12 AND (
      dedupe_key IN (?2, ?3, ?4, ?5, ?6, ?7)
      OR dedupe_key IN (SELECT 'out_placed_' || id || '_rev' || revision FROM orders
        WHERE customer_wa_id = ?12 AND (batch_key = ?8 OR id = ?8))
    )
    UNION ALL SELECT id FROM automation_jobs WHERE batch_key = ?8 AND customer_wa_id = ?12 AND status IN ('completed', 'failed')
    UNION ALL ${finalStateForOrder('?9', '?10', '?11', '?12', '?13')}
    LIMIT 1
  `).bind(
    `evt_batch_terminal_${ackBatchKey}`,
    `out_review_${ackBatchKey}`,
    `out_clarification_${ackBatchKey}`,
    `out_clar_${ackBatchKey}`,
    `out_enquiry_${ackBatchKey}`,
    `out_other_${ackBatchKey}`,
    `${ackBatchKey}_menu_0`,
    ackBatchKey, retry.orderId, record.created_at, retry.revision, record.customer_wa_id, linkedOrderId(record)
  ).first();
  return Boolean(row);
}

/**
 * Dispatch a single outbox record (already lease-locked to 'sending').
 * Shared by processPending and processById.
 * Returns the terminal outcome for the caller's counters.
 */
async function dispatchRecord(
  db: D1Database,
  env: Env,
  record: OutboxRecord,
  now: number
): Promise<'sent' | 'uncertain' | 'failed' | 'skipped'> {
  const ackBatchKey = batchKeyFromAckDedupeKey(record.dedupe_key);
  if (ackBatchKey && await hasFinalReplyForAckBatch(db, ackBatchKey, record)) {
    await db.prepare(`
      UPDATE outbox
      SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
      WHERE id = ?2 AND status IN ('pending', 'failed', 'sending')
    `).bind(now, record.id).run();
    return 'skipped';
  }

  // Customer service window check
  const customer = await db.prepare(
    'SELECT * FROM customers WHERE wa_id = ?1'
  ).bind(record.customer_wa_id).first<Customer>();

  if (customer && now >= customer.csw_expires_at) {
    await db.prepare(`
      UPDATE outbox
      SET status = 'failed', error_message = 'CSW_EXPIRED: 24h customer window closed', updated_at = ?1
      WHERE id = ?2
    `).bind(now, record.id).run();
    return 'failed';
  }

  // Re-check immediately before dispatch (closes window if a final reply committed during customer lookup)
  if (ackBatchKey && await hasFinalReplyForAckBatch(db, ackBatchKey, record)) {
    await db.prepare(`
      UPDATE outbox
      SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
      WHERE id = ?2 AND status IN ('pending', 'failed', 'sending')
    `).bind(now, record.id).run();
    return 'skipped';
  }

  let payload: OutboxMessagePayload;
  try {
    payload = JSON.parse(record.payload_json);
  } catch {
    await db.prepare(`
      UPDATE outbox
      SET status = 'failed', error_message = 'INVALID_PAYLOAD_JSON', updated_at = ?1
      WHERE id = ?2
    `).bind(now, record.id).run();
    return 'failed';
  }

  // Mock mode: ONLY when explicitly opted in via MOCK_OUTBOUND=true.
  // Missing credentials must surface as a visible failure, not silently simulate success.
  const isMock = env.MOCK_OUTBOUND === 'true';
  const summary = payload.interactive?.body.text || payload.text || payload.caption || '[Outbox Message]';

  if (isMock) {
    // Deterministic prefix 'mock_' lets the admin API identify mock dispatches
    // from provider_message_id alone without extra schema columns.
    const mockProviderId = `mock_out_${record.id}`;

    // Merge mock:true into payload_json so the admin outbound_messages query
    // can surface it as a first-class field without a schema migration.
    const markedPayload: OutboxMessagePayload = { ...payload, mock: true };

    await db.batch([
      db.prepare(`
        UPDATE outbox
        SET status = 'sent', provider_message_id = ?1, payload_json = ?2, updated_at = ?3
        WHERE id = ?4
      `).bind(mockProviderId, JSON.stringify(markedPayload), now, record.id),

      db.prepare(`
        INSERT OR IGNORE INTO messages (
          id, customer_wa_id, direction, type, body, status, raw_payload, created_at
        ) VALUES (?1, ?2, 'outbound', ?3, ?4, 'accepted', ?5, ?6)
      `).bind(
        mockProviderId,
        record.customer_wa_id,
        record.message_type,
        summary,
        // raw_payload carries the marked payload (with mock:true) for admin queries
        JSON.stringify(markedPayload),
        now
      )
    ]);

    return 'sent';
  }

  // Live YCloud dispatch.
  // Sender must be YCLOUD_WHATSAPP_FROM (valid E164 registered with YCloud).
  // PHONE_NUMBER_ID is a Meta resource identifier, not a valid YCloud sender.
  if (!env.YCLOUD_WHATSAPP_FROM) {
    await db.prepare(`
      UPDATE outbox
      SET status = 'failed',
          error_message = 'NOT_SENT: YCLOUD_WHATSAPP_FROM not configured; configure E164 sender number',
          updated_at = ?1
      WHERE id = ?2
    `).bind(now, record.id).run();
    return 'failed';
  }

  const fromNumber = env.YCLOUD_WHATSAPP_FROM.startsWith('+')
    ? env.YCLOUD_WHATSAPP_FROM
    : `+${env.YCLOUD_WHATSAPP_FROM}`;

  const ycloudPayload: Record<string, any> = {
    from: fromNumber,
    to: `+${record.customer_wa_id.replace(/\+/g, '')}`,
    type: record.message_type,
    externalId: record.id // Correlation key (not idempotency); matches status webhook's externalId
  };

  if (record.message_type === 'text') {
    ycloudPayload.text = { body: payload.text || '' };
  } else if (record.message_type === 'image') {
    ycloudPayload.image = { link: payload.mediaUrl, caption: payload.caption };
  } else if (record.message_type === 'document') {
    ycloudPayload.document = { link: payload.mediaUrl, filename: payload.mediaFilename || 'bill.pdf', caption: payload.caption };
  } else if (record.message_type === 'interactive') {
    ycloudPayload.interactive = payload.interactive;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);

  let providerRes: Response;
  try {
    try {
      providerRes = await fetch('https://api.ycloud.com/v2/whatsapp/messages/sendDirectly', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': env.YCLOUD_API_KEY || ''
        },
        body: JSON.stringify(ycloudPayload),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const data: any = await providerRes.json().catch(() => ({}));

    if (providerRes.ok) {
      const providerId = data.whatsappMessage?.id || data.id || `ycloud_${record.id}`;

      // Provider has accepted the message ('accepted' status in messages table).
      // Delivery status ('delivered', 'read') arrives later via status webhooks.
      await db.batch([
        db.prepare(`
          UPDATE outbox
          SET status = 'sent', provider_message_id = ?1, updated_at = ?2
          WHERE id = ?3
        `).bind(providerId, now, record.id),

        db.prepare(`
          INSERT OR IGNORE INTO messages (
            id, customer_wa_id, direction, type, body, status, raw_payload, created_at
          ) VALUES (?1, ?2, 'outbound', ?3, ?4, 'accepted', ?5, ?6)
        `).bind(
          providerId,
          record.customer_wa_id,
          record.message_type,
          summary,
          JSON.stringify(payload.type === 'interactive' ? ycloudPayload : data),
          now
        )
      ]);

      return 'sent';
    } else if (providerRes.status >= 500) {
      // Server-side error: message may or may not have been queued — uncertain
      await db.prepare(`
        UPDATE outbox
        SET status = 'uncertain', error_message = ?1, updated_at = ?2
        WHERE id = ?3
      `).bind(`HTTP_${providerRes.status}: ${JSON.stringify(data)}`, now, record.id).run();
      return 'uncertain';
    } else {
      // 4xx: definitive client error, do not retry
      await db.prepare(`
        UPDATE outbox
        SET status = 'failed', error_message = ?1, updated_at = ?2
        WHERE id = ?3
      `).bind(`HTTP_${providerRes.status}: ${JSON.stringify(data)}`, now, record.id).run();
      return 'failed';
    }
  } catch (err: any) {
    // Network drop or timeout: outcome unknown — mark uncertain, never blind-resend
    const errMsg = err?.name === 'AbortError'
      ? 'NETWORK_TIMEOUT_UNCERTAIN'
      : (err?.message || 'UNKNOWN_NETWORK_ERROR');
    await db.prepare(`
      UPDATE outbox
      SET status = 'uncertain', error_message = ?1, updated_at = ?2
      WHERE id = ?3
    `).bind(errMsg, now, record.id).run();
    return 'uncertain';
  }
}

export class OutboxService {
  /**
   * Enqueue a message into the outbox.
   * dedupeKey prevents duplicate entries; it is a correlation key, not an idempotency
   * token for the provider — the provider gets externalId = outbox.id for status reconciliation.
   */
  static async enqueue(
    db: D1Database,
    entry: {
      dedupeKey: string;
      customerWaId: string;
      messageType?: OutboxMessagePayload['type'];
      payload: OutboxMessagePayload;
      ackGuard?: { batchKey: string; existingOrderId?: string };
    }
  ): Promise<{ id: string; alreadyExisted: boolean; suppressed?: boolean }> {
    const id = `out_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = Math.floor(Date.now() / 1000);
    const msgType = entry.messageType || entry.payload.type || 'text';
    const payloadStr = JSON.stringify({
      ...entry.payload, ...(entry.ackGuard?.existingOrderId ? { orderId: entry.ackGuard.existingOrderId } : {})
    });

    try {
      const result = entry.ackGuard
        ? await db.prepare(`
            INSERT INTO outbox (
              id, dedupe_key, customer_wa_id, message_type,
              payload_json, status, attempts, next_attempt_at, created_at, updated_at
            )
            SELECT ?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6, ?6
            WHERE NOT EXISTS (
              SELECT 1 FROM outbox WHERE customer_wa_id = ?3 AND (
                dedupe_key IN (?7, ?8, ?9, ?10, ?11, ?12)
                OR dedupe_key IN (SELECT 'out_placed_' || id || '_rev' || revision FROM orders
                  WHERE customer_wa_id = ?3 AND (batch_key = ?13 OR id = ?13))
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM admin_events WHERE cursor_id = ?15 AND customer_wa_id = ?3
            )
            AND NOT EXISTS (
              SELECT 1 FROM automation_jobs WHERE batch_key = ?13 AND customer_wa_id = ?3 AND status IN ('completed', 'failed')
            )
            AND NOT EXISTS (${finalStateForOrder('?14', '?6', '?16', '?3', '?17')})
            ON CONFLICT(dedupe_key) DO NOTHING
          `).bind(
            id,
            entry.dedupeKey,
            entry.customerWaId,
            msgType,
            payloadStr,
            now,
            `out_review_${entry.ackGuard.batchKey}`,
            `out_clarification_${entry.ackGuard.batchKey}`,
            `out_clar_${entry.ackGuard.batchKey}`,
            `out_enquiry_${entry.ackGuard.batchKey}`,
            `out_other_${entry.ackGuard.batchKey}`,
            `${entry.ackGuard.batchKey}_menu_0`,
            entry.ackGuard.batchKey,
            retryBatchIdentity(entry.ackGuard.batchKey).orderId,
            `evt_batch_terminal_${entry.ackGuard.batchKey}`,
            retryBatchIdentity(entry.ackGuard.batchKey).revision,
            entry.ackGuard.existingOrderId ?? null
          ).run()
        : await db.prepare(`
            INSERT INTO outbox (
              id, dedupe_key, customer_wa_id, message_type,
              payload_json, status, attempts, next_attempt_at, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6, ?6)
            ON CONFLICT(dedupe_key) DO NOTHING
          `).bind(
            id,
            entry.dedupeKey,
            entry.customerWaId,
            msgType,
            payloadStr,
            now
          ).run();

      if (result.meta && result.meta.changes > 0) {
        return { id, alreadyExisted: false };
      }

      const existing = await db.prepare(
        'SELECT id FROM outbox WHERE dedupe_key = ?1'
      ).bind(entry.dedupeKey).first<{ id: string }>();

      if (entry.ackGuard && !existing) {
        return { id: '', alreadyExisted: false, suppressed: true };
      }

      return { id: existing?.id || id, alreadyExisted: true };
    } catch (err: any) {
      throw new Error(`Failed to enqueue outbox message: ${err?.message || String(err)}`);
    }
  }

  /**
   * Dispatch a single outbox entry by ID, for explicit ACK-driven processing.
   * Caller (e.g. Gemini's order processor DO) calls this after receiving a notification.
   *
   * Returns the terminal outcome, or null if the entry does not exist or cannot
   * be lease-locked (already sending/sent/uncertain elsewhere).
   */
  static async processById(
    db: D1Database,
    env: Env,
    id: string
  ): Promise<{ outcome: 'sent' | 'uncertain' | 'failed' | 'skipped'; reason?: string }> {
    const now = Math.floor(Date.now() / 1000);

    const record = await db.prepare(
      'SELECT * FROM outbox WHERE id = ?1'
    ).bind(id).first<OutboxRecord>();

    if (!record) {
      return { outcome: 'skipped', reason: 'not_found' };
    }

    if (!['pending', 'failed'].includes(record.status)) {
      return { outcome: 'skipped', reason: `already_${record.status}` };
    }

    const ackBatchKey = batchKeyFromAckDedupeKey(record.dedupe_key);
    if (ackBatchKey && await hasFinalReplyForAckBatch(db, ackBatchKey, record)) {
      await db.prepare(`
        UPDATE outbox
        SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
        WHERE id = ?2 AND status IN ('pending', 'failed')
      `).bind(now, id).run();
      return { outcome: 'skipped', reason: 'already_cancelled' };
    }

    // Acquire lease
    const leaseRes = await db.prepare(`
      UPDATE outbox
      SET status = 'sending', attempts = attempts + 1, updated_at = ?1
      WHERE id = ?2 AND status IN ('pending', 'failed')
    `).bind(now, id).run();

    if (!leaseRes.meta || leaseRes.meta.changes === 0) {
      return { outcome: 'skipped', reason: 'lease_conflict' };
    }

    const outcome = await dispatchRecord(db, env, record, now);
    if (outcome === 'skipped') {
      return { outcome: 'skipped', reason: 'already_cancelled' };
    }
    return { outcome };
  }

  /**
   * Process pending outbox entries in creation order.
   * Also sweeps stale 'sending' entries (stuck > 90s) and marks them uncertain
   * so they don't silently block retry logic.
   */
  static async processPending(
    db: D1Database,
    env: Env,
    limit: number = 10
  ): Promise<{ processed: number; sent: number; uncertain: number; failed: number }> {
    const now = Math.floor(Date.now() / 1000);
    const staleThreshold = now - STALE_SENDING_THRESHOLD_SECONDS;

    // Mark stale 'sending' entries uncertain before the main sweep.
    // These are entries that were lease-locked but whose Worker died before
    // updating the status (e.g. Worker CPU timeout, crash).
    await db.prepare(`
      UPDATE outbox
      SET status = 'uncertain',
          error_message = 'STALE_SENDING: worker did not confirm outcome within ${STALE_SENDING_THRESHOLD_SECONDS}s',
          updated_at = ?1
      WHERE status = 'sending' AND updated_at <= ?2
    `).bind(now, staleThreshold).run();

    const { results } = await db.prepare(`
      SELECT * FROM outbox
      WHERE (status = 'pending' OR (status = 'failed' AND attempts < 3 AND next_attempt_at <= ?1))
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?2
    `).bind(now, limit).all<OutboxRecord>();

    if (!results || results.length === 0) {
      return { processed: 0, sent: 0, uncertain: 0, failed: 0 };
    }

    let sent = 0;
    let uncertain = 0;
    let failed = 0;

    for (const record of results) {
      const ackBatchKey = batchKeyFromAckDedupeKey(record.dedupe_key);
      if (ackBatchKey && await hasFinalReplyForAckBatch(db, ackBatchKey, record)) {
        await db.prepare(`
          UPDATE outbox
          SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
          WHERE id = ?2 AND status IN ('pending', 'failed')
        `).bind(now, record.id).run();
        continue;
      }

      // Acquire lease
      const leaseRes = await db.prepare(`
        UPDATE outbox
        SET status = 'sending', attempts = attempts + 1, updated_at = ?1
        WHERE id = ?2 AND status IN ('pending', 'failed')
      `).bind(now, record.id).run();

      if (!leaseRes.meta || leaseRes.meta.changes === 0) {
        continue; // Another concurrent worker beat us to it
      }

      const outcome = await dispatchRecord(db, env, record, now);
      if (outcome === 'sent') sent++;
      else if (outcome === 'uncertain') uncertain++;
      else if (outcome === 'failed') failed++;
    }

    return { processed: results.length, sent, uncertain, failed };
  }
}
