import type { Env } from '../types.ts';
import { OrderProcessor, type BatchOutcome } from '../services/order-processor.ts';
import { OutboxService } from '../services/outbox.ts';
import { sha256Hex } from '../services/order-processor.ts';
import { runWithDelayedAck } from '../services/delayed-ack.ts';
import { measureStage, type StageLatency } from '../services/stage-latency.ts';

interface BatchState {
  firstMessageTime: number;
  firstReceiptAt?: number;
  lastMessageTime: number;
  messageIds: string[];
  readyAt?: number;
  immediate?: boolean;
}

interface ActiveBatch {
  batchKey: string;
  messageIds: string[];
  customerWaId: string;
  startedAt: number;
  /** Epoch-ms of the first incoming receipt for this batch (includes debounce window). */
  firstReceiptAt?: number;
  stages?: StageLatency;
  mediaPendingSince?: number;
}
type OutboxRetry = { customerWaId: string; at: number };

/**
 * A durable retry entry persisted in DO storage.
 * Keyed by batchKey in the retry_queue map so entries survive restarts and crashes.
 */
interface RetryQueueEntry {
  orderId: string;
  customerWaId: string;
  batchKey: string;
  messageIds: string[];
  revision: number;
  enqueuedAt: number;
}

/** Non-terminal processor results: must NOT mark markers, must NOT clear active state. */
const NON_TERMINAL_STATUSES = new Set(['media_pending', 'paused']);

// Fallback base for non-Workers environments (e.g. Node test runner)
let DOBase: any;
try {
  // @ts-ignore
  const cf = await import('cloudflare:workers');
  DOBase = cf.DurableObject;
} catch {
  DOBase = class {
    ctx: any;
    env: any;
    constructor(ctx: any, env: any) {
      this.ctx = ctx;
      this.env = env;
    }
  };
}

export class CustomerOrdersDO extends DOBase {
  env: Env;
  private isRunning: boolean = false;
  private readonly mediaCompletedDuringAlarm = new Set<string>();

  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.env = env;
  }

  /**
   * HTTP interface for worker communication with DO
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'POST' && path === '/notify') {
      const body = await request.json<any>().catch(() => ({}));
      const { messageId, timestamp, customerWaId, interactiveReply } = body;

      if (!messageId || !customerWaId) {
        return new Response(JSON.stringify({ error: 'MISSING_PARAMS' }), { status: 400 });
      }

      await this.handleIncomingMessage(messageId, timestamp || Math.floor(Date.now() / 1000), customerWaId, interactiveReply === true);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (request.method === 'POST' && path === '/media-ready') {
      const { messageId } = await request.json<any>().catch(() => ({}));
      const active = await this.ctx.storage.get('active_batch') as ActiveBatch | null;
      if (active?.messageIds.includes(messageId)) {
        if (this.isRunning) this.mediaCompletedDuringAlarm.add(messageId);
        if (await this.ctx.storage.get('waiting_for_media') === active.batchKey) {
          await this.setWorkAlarm(Date.now() + 10);
        }
      }
      return new Response(null, { status: 204 });
    }

    if (request.method === 'GET' && path === '/status') {
      const state = (await this.ctx.storage.get('batch_state')) || null;
      const activeBatch = (await this.ctx.storage.get('active_batch')) || null;
      const retryQueue = (await this.ctx.storage.get('retry_queue')) || {};
      const alarm = await this.ctx.storage.getAlarm();
      return new Response(
        JSON.stringify({ state, activeBatch, retryQueue, alarmTime: alarm, isRunning: this.isRunning }),
        { status: 200 }
      );
    }

    if (request.method === 'POST' && path === '/retry') {
      return this.handleRetryEnqueue(request);
    }

    return new Response('Not Found', { status: 404 });
  }

  /**
   * Enqueue a manual retry for an existing order.
   * Validates required fields, enforces bounded messageIds, deduplicates by batchKey,
   * persists the entry durably, and arms the alarm only if no future alarm exists.
   */
  private async handleRetryEnqueue(request: Request): Promise<Response> {
    let body: any;
    try {
      body = await request.json<any>();
    } catch {
      return new Response(JSON.stringify({ error: 'INVALID_JSON' }), { status: 400 });
    }

    const { orderId, customerWaId, batchKey, messageIds, revision } = body || {};

    if (!orderId || typeof orderId !== 'string') {
      return new Response(JSON.stringify({ error: 'MISSING_FIELD', field: 'orderId' }), { status: 400 });
    }
    if (!customerWaId || typeof customerWaId !== 'string') {
      return new Response(JSON.stringify({ error: 'MISSING_FIELD', field: 'customerWaId' }), { status: 400 });
    }
    if (!batchKey || typeof batchKey !== 'string') {
      return new Response(JSON.stringify({ error: 'MISSING_FIELD', field: 'batchKey' }), { status: 400 });
    }
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return new Response(JSON.stringify({ error: 'MISSING_FIELD', field: 'messageIds' }), { status: 400 });
    }
    if (messageIds.length > 15) {
      return new Response(JSON.stringify({ error: 'TOO_MANY_MESSAGES', max: 15 }), { status: 400 });
    }
    if (!revision || typeof revision !== 'number') {
      return new Response(JSON.stringify({ error: 'MISSING_FIELD', field: 'revision' }), { status: 400 });
    }

    const retryQueue: Record<string, RetryQueueEntry> = (await this.ctx.storage.get('retry_queue')) || {};

    if (retryQueue[batchKey]) {
      return new Response(JSON.stringify({ ok: true, queued: true, deduplicated: true }), { status: 202 });
    }

    retryQueue[batchKey] = {
      orderId,
      customerWaId,
      batchKey,
      messageIds,
      revision,
      enqueuedAt: Math.floor(Date.now() / 1000)
    };
    await this.ctx.storage.put('retry_queue', retryQueue);

    // Only set alarm if none is already scheduled — avoids overriding paused/backoff alarms
    const currentAlarm = await this.ctx.storage.get('work_alarm_at');
    if (!currentAlarm) {
      await this.setWorkAlarm(Date.now() + 100);
    }

    return new Response(JSON.stringify({ ok: true, queued: true }), { status: 202 });
  }

  /**
   * Handle incoming message notification.
   * Interactive replies are ready immediately; text waits for a short burst.
   * Uses receipt-based timestamp, not untrusted sender timestamp.
   */
  async handleIncomingMessage(messageId: string, _senderTimestamp: number, customerWaId: string, interactiveReply = false): Promise<void> {
    const now = Date.now();
    const receiptTime = Math.floor(now / 1000);
    let state = await this.ctx.storage.get('batch_state') as BatchState | null;

    if (!state || state.messageIds.length === 0) {
      state = {
        firstMessageTime: receiptTime,
        firstReceiptAt: now,
        lastMessageTime: receiptTime,
        messageIds: [messageId]
      };
      await this.ctx.storage.put('customer_wa_id', customerWaId);
    } else {
      if (!state.messageIds.includes(messageId)) {
        state.messageIds.push(messageId);
      }
      state.lastMessageTime = receiptTime;
    }

    state.immediate ||= interactiveReply;
    const firstReceipt = state.firstReceiptAt ?? state.firstMessageTime * 1000;
    state.readyAt = state.immediate ? Math.min(state.readyAt ?? Infinity, now + 10) : Math.min(now + 1500, firstReceipt + 4500);

    await this.ctx.storage.put('batch_state', state);
    if (!await this.ctx.storage.get('active_batch')) {
      await this.setWorkAlarm(Math.max(now, state.readyAt));
    }
  }

  /**
   * Alarm entry point.
   *
   * Resume/routing priority (in order):
   *   1. If active_batch exists:
   *      a. Its batchKey is in retry_queue → resume as retry (processNextRetry)
   *      b. Otherwise → resume as normal batch (processNormalBatch)
   *   2. No active_batch:
   *      a. retry_queue has entries → start next retry
   *      b. batch_state has messages → start normal batch
   *
   * Non-terminal results (media_pending, paused) keep active_batch, keep markers=0,
   * re-arm alarm (+5s or +30s). Terminal results clear active_batch and mark markers.
   *
   * finally: re-arms alarm for remaining work ONLY if no future alarm already scheduled
   * (preserves paused +30s and backoff +15s set during processing).
   */
  async alarm(): Promise<void> {
    if (this.isRunning) {
      if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    this.isRunning = true;
    const alarmStartedAt = Date.now();

    try {
      const retry = await this.ctx.storage.get('outbox_retry') as OutboxRetry | undefined;
      const workAt = await this.ctx.storage.get('work_alarm_at') as number | undefined;
      const outboxDue = retry && retry.at <= alarmStartedAt;
      // 1. Automation pause check
      const pauseReadStartedAt = Date.now();
      const pausedRow = await this.env.DB.prepare(
        "SELECT value_json FROM automation_config WHERE key = 'automation_paused'"
      ).first<{ value_json: string }>();
      const pauseReadMs = Math.max(0, Date.now() - pauseReadStartedAt);

      if (pausedRow) {
        try {
          const val = JSON.parse(pausedRow.value_json);
          if (val?.paused === true) {
            const resumeAt = Date.now() + 30000;
            if (outboxDue) await this.ctx.storage.put('outbox_retry', { ...retry, at: resumeAt });
            await this.setWorkAlarm(resumeAt);
            return;
          }
        } catch {
          // ignore parse error
        }
      }

      // Keep inbound debounce/backoff intact when an outbox-only alarm fires early.
      if (outboxDue) {
        try {
          const next = await OutboxService.flushCustomer(this.env.DB, this.env, retry.customerWaId);
          if (next === undefined) await this.ctx.storage.delete('outbox_retry');
          else await this.ctx.storage.put('outbox_retry', { ...retry, at: next * 1000 });
        } catch {
          await this.ctx.storage.put('outbox_retry', { ...retry, at: Date.now() + 15000 });
        }
        const currentWorkAt = await this.ctx.storage.get('work_alarm_at') as number | undefined;
        if (currentWorkAt && currentWorkAt > Date.now()) return;
      }
      if (!outboxDue && retry && !workAt && retry.at > alarmStartedAt) return;
      await this.ctx.storage.delete(['work_alarm_at', 'waiting_for_media']);

      // 2. Determine what to process based on existing active_batch first
      const activeBatch = await this.ctx.storage.get('active_batch') as ActiveBatch | null;
      const retryQueue: Record<string, RetryQueueEntry> = (await this.ctx.storage.get('retry_queue')) || {};

      if (activeBatch) {
        // Resume whichever kind of work was interrupted
        if (retryQueue[activeBatch.batchKey]) {
          await this.processNextRetry(activeBatch.batchKey, alarmStartedAt, pauseReadMs);
        } else {
          await this.processNormalBatch(alarmStartedAt, pauseReadMs);
        }
        return;
      }

      // 3. No active batch — start next work
      const retryKeys = Object.keys(retryQueue);
      if (retryKeys.length > 0) {
        await this.processNextRetry(retryKeys[0], alarmStartedAt, pauseReadMs);
        return;
      }

      await this.processNormalBatch(alarmStartedAt, pauseReadMs);
    } catch (err: any) {
      console.error('[CustomerOrdersDO] Error in alarm:', err);
      const active = await this.ctx.storage.get('active_batch') as ActiveBatch | null;
      if (active) {
        await this.env.DB.prepare(`
          UPDATE automation_jobs
          SET status = 'retry_queued', last_error = ?1, updated_at = ?2
          WHERE batch_key = ?3
        `).bind(err?.message || String(err), Math.floor(Date.now() / 1000), active.batchKey).run();
        // Backoff: set explicit future alarm; finally block will not override it
        await this.setWorkAlarm(Date.now() + 15000);
      }
    } finally {
      // Re-arm for remaining work ONLY if no future alarm already scheduled.
      // This preserves the paused +30s and backoff +15s set above.
      try {
        const workAt = await this.ctx.storage.get('work_alarm_at') as number | undefined;
        if (!workAt) {
          const remainingState = await this.ctx.storage.get('batch_state') as BatchState | null;
          const remainingQueue: Record<string, RetryQueueEntry> = (await this.ctx.storage.get('retry_queue')) || {};
          if (Object.keys(remainingQueue).length) {
            await this.setWorkAlarm(Date.now() + 10);
          } else if (remainingState?.messageIds.length) {
            await this.setWorkAlarm(Math.max(Date.now() + 10, remainingState.readyAt ?? 0));
          }
        }
        await this.armNextAlarm();
      } finally {
        this.mediaCompletedDuringAlarm.clear();
        this.isRunning = false;
      }
    }
  }

  private async setWorkAlarm(at: number) {
    await this.ctx.storage.put('work_alarm_at', at);
    await this.armNextAlarm();
  }

  private async armNextAlarm() {
    const workAt = await this.ctx.storage.get('work_alarm_at') as number | undefined;
    const retry = await this.ctx.storage.get('outbox_retry') as OutboxRetry | undefined;
    const next = Math.min(workAt ?? Infinity, retry?.at ?? Infinity);
    if (Number.isFinite(next) && await this.ctx.storage.getAlarm() !== next) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  private async rearmWaiting(batch: ActiveBatch, status: string) {
    await this.ctx.storage.put('active_batch', batch);
    if (status === 'paused') {
      await this.setWorkAlarm(Date.now() + 30000);
      return;
    }
    // Arm the backup first, so a concurrent notification can only accelerate it.
    await this.setWorkAlarm(Date.now() + 5000);
    await this.ctx.storage.put('waiting_for_media', batch.batchKey);
    if (batch.messageIds.some(id => this.mediaCompletedDuringAlarm.has(id))) {
      await this.setWorkAlarm(Date.now() + 10);
    }
  }

  private startStages(batch: ActiveBatch, firstReceiptMs: number, alarmStartedAt: number, pauseReadMs: number) {
    const stages = batch.stages ??= {
      doWaitMs: Math.max(0, alarmStartedAt - firstReceiptMs), mediaWaitMs: 0,
      d1ReadMs: 0, aiMs: 0, outboxDispatchMs: 0, totalMs: 0
    };
    stages.d1ReadMs += pauseReadMs;
    return stages;
  }

  private async dispatchFinal(batch: ActiveBatch, stages: StageLatency, result: BatchOutcome, firstReceiptMs: number, jobId: string, attemptStartedAt: number) {
    if (batch.mediaPendingSince !== undefined) {
      stages.mediaWaitMs = Math.max(0, attemptStartedAt - batch.mediaPendingSince);
    }
    const nextAttemptAt = await measureStage(stages, 'outboxDispatchMs', () =>
      OutboxService.processCustomerIds(this.env.DB, this.env, batch.customerWaId, result.outboxIds ?? []));
    if (nextAttemptAt !== undefined) {
      const retry = await this.ctx.storage.get('outbox_retry') as OutboxRetry | undefined;
      const at = Math.min(retry?.at ?? Infinity, nextAttemptAt * 1000);
      await this.ctx.storage.put('outbox_retry', { customerWaId: batch.customerWaId, at });
    }
    stages.totalMs = Math.max(0, Date.now() - firstReceiptMs);
    console.info(JSON.stringify({ event: 'order_stage_latency', jobId, orderId: result.orderId, status: result.status, ...stages }));
  }

  /**
   * Process a retry entry identified by batchKey.
   * Reads entry from storage (not a passed-in snapshot) so it always sees the latest.
   *
   * Non-terminal results (media_pending, paused):
   *   - keep active_batch in storage
   *   - keep inbound_markers at processed=0
   *   - keep retry_queue entry
   *   - set alarm +5s (media_pending) or +30s (paused)
   *
   * Terminal results: remove from retry_queue and active_batch inside a single transaction,
   * then mark markers processed.
   */
  private async processNextRetry(batchKey: string, alarmStartedAt: number, pauseReadMs: number): Promise<void> {
    const retryQueue: Record<string, RetryQueueEntry> = (await this.ctx.storage.get('retry_queue')) || {};
    const entry = retryQueue[batchKey];
    if (!entry) return;

    const { orderId, customerWaId, messageIds } = entry;
    const now = Math.floor(Date.now() / 1000);

    // Persist active_batch for crash recovery (idempotent write)
    // Use enqueuedAt as first receipt for retry threshold measurement
    const firstReceiptMs = entry.enqueuedAt * 1000;
    const resumed = await this.ctx.storage.get('active_batch') as ActiveBatch | null;
    const activeBatch: ActiveBatch = resumed?.batchKey === batchKey ? resumed :
      { batchKey, messageIds, customerWaId, startedAt: now, firstReceiptAt: firstReceiptMs };
    const stages = this.startStages(activeBatch, firstReceiptMs, alarmStartedAt, pauseReadMs);
    if (typeof this.ctx.storage.transaction === 'function') {
      await this.ctx.storage.transaction(async (txn: any) => {
        await txn.put('active_batch', activeBatch);
      });
    } else {
      await this.ctx.storage.put('active_batch', activeBatch);
    }

    // Claim automation_job
    const jobId = `job_retry_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    await this.env.DB.prepare(`
      INSERT INTO automation_jobs (
        id, batch_key, customer_wa_id, phase, status, attempts, lease_expires_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'retry_running', 'running', 1, ?4, ?5, ?5)
      ON CONFLICT(batch_key) DO UPDATE SET
        attempts = automation_jobs.attempts + 1,
        lease_expires_at = excluded.lease_expires_at,
        status = 'running',
        phase = 'retry_running',
        updated_at = excluded.updated_at
    `).bind(jobId, batchKey, customerWaId, now + 120, now).run();

    // Execute order processing with delayed ACK
    let result: BatchOutcome;
    try {
      const ackResult = await runWithDelayedAck(
        { db: this.env.DB, env: this.env, storage: this.ctx.storage, existingOrderId: orderId },
        () => OrderProcessor.processBatch(
          this.env.DB, this.env, batchKey, customerWaId, messageIds,
          orderId, stages // existingOrderId: updates the same order row
        ),
        batchKey,
        customerWaId,
        true, // isRetry
        firstReceiptMs
      );
      result = ackResult.processorResult;
    } catch (procErr: any) {
      // Unexpected throw — leave queue entry and active_batch for next alarm
      await this.env.DB.prepare(`
        UPDATE automation_jobs SET status = 'retry_queued', last_error = ?1, updated_at = ?2
        WHERE batch_key = ?3
      `).bind(procErr?.message || String(procErr), now, batchKey).run();
      await this.ctx.storage.delete(['active_batch']);
      await this.setWorkAlarm(Date.now() + 15000);
      return;
    }

    // NON-TERMINAL: keep everything, re-arm
    if (NON_TERMINAL_STATUSES.has(result.status)) {
      await this.env.DB.prepare(`
        UPDATE automation_jobs SET status = 'waiting', last_error = ?1, updated_at = ?2
        WHERE batch_key = ?3
      `).bind(result.error || result.status, now, batchKey).run();
      // media_pending: retry soon; paused handled by top-level pause check but guard here too
      if (result.status === 'media_pending') activeBatch.mediaPendingSince ??= Date.now();
      await this.rearmWaiting(activeBatch, result.status);
      return;
    }

    await this.dispatchFinal(activeBatch, stages, result, firstReceiptMs, jobId, alarmStartedAt);

    // TERMINAL: update job, mark markers, then atomically remove queue entry + active_batch
    await this.env.DB.prepare(`
      UPDATE automation_jobs SET phase = 'retry_completed', status = ?1, updated_at = ?2
      WHERE batch_key = ?3
    `).bind(result.success ? 'completed' : 'failed', now, batchKey).run();

    if (messageIds.length > 0) {
      const placeholders = messageIds.map((_, i) => `?${i + 1}`).join(',');
      await this.env.DB.prepare(`
        UPDATE inbound_markers SET processed = 1 WHERE message_id IN (${placeholders})
      `).bind(...messageIds).run();
    }

    // Read latest queue INSIDE transaction to avoid overwriting a concurrent enqueue
    if (typeof this.ctx.storage.transaction === 'function') {
      await this.ctx.storage.transaction(async (txn: any) => {
        const latestQueue: Record<string, RetryQueueEntry> = (await txn.get('retry_queue')) || {};
        delete latestQueue[batchKey];
        await txn.put('retry_queue', latestQueue);
        await txn.delete('active_batch');
      });
    } else {
      const latestQueue: Record<string, RetryQueueEntry> = (await this.ctx.storage.get('retry_queue')) || {};
      delete latestQueue[batchKey];
      await this.ctx.storage.put('retry_queue', latestQueue);
      await this.ctx.storage.delete(['active_batch']);
    }

  }

  /**
   * Normal batch processing path.
   *
   * Non-terminal results (media_pending, paused):
   *   - keep active_batch in storage (batch is already frozen)
   *   - keep inbound_markers at processed=0
   *   - set alarm +5s (media) or +30s (paused)
   *
   * Terminal results: clear active_batch, mark markers processed.
   */
  private async processNormalBatch(alarmStartedAt: number, pauseReadMs: number): Promise<void> {
    const freezeBatch = async () => {
      const active = await this.ctx.storage.get('active_batch') as ActiveBatch | null;
      if (active) return active;
      const customerWaId = await this.ctx.storage.get('customer_wa_id') as string | null;
      const state = await this.ctx.storage.get('batch_state') as BatchState | null;
      if (!state || !customerWaId || state.messageIds.length === 0) {
        await this.ctx.storage.delete(['batch_state', 'customer_wa_id']);
        return;
      }
      if (state.readyAt && state.readyAt > Date.now()) {
        await this.setWorkAlarm(state.readyAt);
        return;
      }

      const sortedIds = [...state.messageIds].sort();
      const hashId = (await sha256Hex(sortedIds.join(','))).substring(0, 16);
      const batchKey = `batch_${customerWaId}_${hashId}`;

      const activeBatch: ActiveBatch = { batchKey, messageIds: sortedIds, customerWaId, startedAt: Math.floor(Date.now() / 1000), firstReceiptAt: state.firstReceiptAt ?? state.firstMessageTime * 1000 };

      if (typeof this.ctx.storage.transaction === 'function') {
        await this.ctx.storage.transaction(async (txn: any) => {
          await txn.put('active_batch', activeBatch);
          await txn.delete('batch_state');
        });
      } else {
        await this.ctx.storage.put('active_batch', activeBatch);
        await this.ctx.storage.delete(['batch_state']);
      }
      return activeBatch;
    };

    // Freeze the queue before hashing can yield to an incoming notification.
    const activeBatch = typeof this.ctx.blockConcurrencyWhile === 'function'
      ? await this.ctx.blockConcurrencyWhile(freezeBatch) as ActiveBatch | undefined
      : await freezeBatch();
    if (!activeBatch) return;
    const { batchKey, messageIds: frozenMessageIds, customerWaId } = activeBatch;
    // Use persisted firstReceiptAt, falling back to startedAt for backcompat
    const firstReceiptMs = activeBatch.firstReceiptAt ?? (activeBatch.startedAt * 1000);
    const stages = this.startStages(activeBatch, firstReceiptMs, alarmStartedAt, pauseReadMs);
    const now = Math.floor(Date.now() / 1000);

    const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    await this.env.DB.prepare(`
      INSERT INTO automation_jobs (
        id, batch_key, customer_wa_id, phase, status, attempts, lease_expires_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'running', 'running', 1, ?4, ?5, ?5)
      ON CONFLICT(batch_key) DO UPDATE SET
        attempts = automation_jobs.attempts + 1,
        lease_expires_at = excluded.lease_expires_at,
        status = 'running',
        updated_at = excluded.updated_at
    `).bind(jobId, batchKey, customerWaId, now + 120, now).run();

    // Run processBatch with delayed ACK — ACK only if processing exceeds threshold
    const { processorResult: result } = await runWithDelayedAck(
      { db: this.env.DB, env: this.env, storage: this.ctx.storage },
      () => OrderProcessor.processBatch(
        this.env.DB, this.env, batchKey, customerWaId, frozenMessageIds, undefined, stages
      ),
      batchKey,
      customerWaId,
      false, // not a retry
      firstReceiptMs
    );

    // NON-TERMINAL: keep active_batch and markers untouched, re-arm
    if (NON_TERMINAL_STATUSES.has(result.status)) {
      await this.env.DB.prepare(`
        UPDATE automation_jobs SET status = 'waiting', last_error = ?1, updated_at = ?2
        WHERE batch_key = ?3
      `).bind(result.error || result.status, now, batchKey).run();
      if (result.status === 'media_pending') activeBatch.mediaPendingSince ??= Date.now();
      await this.rearmWaiting(activeBatch, result.status);
      return;
    }

    await this.dispatchFinal(activeBatch, stages, result, firstReceiptMs, jobId, alarmStartedAt);

    // TERMINAL: mark markers processed, clear active_batch
    await this.env.DB.prepare(`
      UPDATE automation_jobs SET phase = 'completed', status = ?1, updated_at = ?2
      WHERE batch_key = ?3
    `).bind(result.success ? 'completed' : 'failed', now, batchKey).run();

    const placeholders = frozenMessageIds.map((_, i) => `?${i + 1}`).join(',');
    await this.env.DB.prepare(`
      UPDATE inbound_markers SET processed = 1 WHERE message_id IN (${placeholders})
    `).bind(...frozenMessageIds).run();

    if (typeof this.ctx.storage.transaction === 'function') {
      await this.ctx.storage.transaction(async (txn: any) => {
        await txn.delete('active_batch');
      });
    } else {
      await this.ctx.storage.delete(['active_batch']);
    }

  }
}
