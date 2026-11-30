/**
 * delayed-ack.ts
 *
 * Runs processBatch concurrently with a deadline timer.
 * If the processor finishes before the deadline → no ACK is sent.
 * If the deadline fires while processing → enqueue exactly one neutral ACK,
 * dispatch it immediately via processById, then let processing continue.
 * After processing completes, any in-flight ACK send is awaited before
 * the final outbox flush, and no further ACK is enqueued.
 *
 * The threshold is measured from the first incoming receipt time
 * (which already includes the ~8s debounce window).
 */

import { OutboxService } from './outbox.ts';
import type { Env } from '../types.ts';

/** Default threshold in ms. Override via ACK_DELAY_THRESHOLD_MS env var. */
export const DEFAULT_ACK_THRESHOLD_MS = 15000;

export interface DelayedAckDeps {
  db: D1Database;
  env: Env;
  /** Retry orders retain their original batch_key; check their current revision too. */
  existingOrderId?: string;
  /** Durable Object storage – used to persist ackDeadline and read final state */
  storage: {
    get(key: string): Promise<any>;
    put(key: string, val: any): Promise<void>;
    delete(keys: string | string[]): Promise<void>;
  };
  /** Override for testing – defaults to Date.now */
  now?: () => number;
  /** Override for testing – defaults to real setTimeout/clearTimeout */
  delay?: (ms: number) => { promise: Promise<void>; cancel: () => void };
}

export interface DelayedAckResult {
  /** The result from processBatch */
  processorResult: { success: boolean; orderId?: string; status: string; error?: string };
  /** Whether a delayed ACK was actually dispatched */
  ackSent: boolean;
}

/**
 * Run processBatch with a delayed-ACK deadline.
 *
 * @param deps        injected dependencies (DB, env, storage, optional clock/delay for tests)
 * @param processor   the processBatch call (a thunk so the caller controls arguments)
 * @param batchKey    used for dedupe keys and final-state DB check
 * @param customerWaId  recipient for the ACK
 * @param isRetry     true when called from processNextRetry (uses out_ack_retry_batch prefix)
 * @param firstReceiptMs  timestamp (ms) of the first incoming message receipt for this batch
 */
export async function runWithDelayedAck(
  deps: DelayedAckDeps,
  processor: () => Promise<{ success: boolean; orderId?: string; status: string; error?: string }>,
  batchKey: string,
  customerWaId: string,
  isRetry: boolean,
  firstReceiptMs: number
): Promise<DelayedAckResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const delayFn = deps.delay ?? defaultDelay;
  const thresholdMs = getThreshold(deps.env);

  // How long from now until the deadline fires

  // Dedupe key for the neutral ACK – matches existing outbox dedupe pattern
  const ackDedupeKey = isRetry ? `out_ack_retry_${batchKey}` : `out_ack_${batchKey}`;

  // Persist deadline so a crash-resumed alarm knows an ACK race was in progress
  const previous = await deps.storage.get('ack_deadline');
  const deadlineAt = previous?.batchKey === batchKey ? previous.deadlineAt : firstReceiptMs + thresholdMs;
  await deps.storage.put('ack_deadline', {
    batchKey,
    customerWaId,
    isRetry,
    deadlineAt,
    ackDedupeKey,
  });

  let ackSent = false;
  let ackAttempted = false;
  let ackSendPromise: Promise<void> | null = null;
  let processorDone = false;
  let pendingMedia = false;
  let processorResult: { success: boolean; orderId?: string; status: string; error?: string };
  const findFinalReply = () => deps.db.prepare(`
    SELECT id FROM outbox WHERE dedupe_key IN (?1, ?2, ?3, ?4, ?5, ?6)
    OR dedupe_key IN (SELECT 'out_placed_' || id || '_rev' || revision FROM orders WHERE batch_key = ?7)
    UNION ALL SELECT id FROM admin_events WHERE cursor_id = ?8
    LIMIT 1
  `).bind(`out_review_${batchKey}`, `out_clarification_${batchKey}`, `out_clar_${batchKey}`,
    `out_enquiry_${batchKey}`, `out_other_${batchKey}`, `${batchKey}_menu_0`,
    batchKey, `evt_batch_terminal_${batchKey}`).first();

  // If we've already exceeded the threshold, fire immediately but still check
  // that the processor hasn't somehow already committed a final state.
  const timer = delayFn(Math.max(0, deadlineAt - nowFn()));

  // Deadline handler – runs when timer fires
  const sendAck = async () => {
    if (processorDone && !pendingMedia) return;

    // Check if automation is paused – suppress ACK
    try {
      const pausedRow = await deps.db.prepare(
        "SELECT value_json FROM automation_config WHERE key = 'automation_paused'"
      ).first<{ value_json: string }>();
      if (pausedRow) {
        const val = JSON.parse(pausedRow.value_json);
        if (val?.paused === true) return;
      }
    } catch { return; }

    // Check if a terminal state was already committed for this batch
    // (guards against late-ACK when final was written by another path)
    try {
      const job = await deps.db.prepare(
        "SELECT status FROM automation_jobs WHERE batch_key = ?1"
      ).bind(batchKey).first<{ status: string }>();
      if (job && (job.status === 'completed' || job.status === 'failed')) return;
      const final = await findFinalReply();
      if (final) return;
    } catch { return; }
    if (processorDone && !pendingMedia) return;

    // Atomically enqueue the neutral ACK only if no final reply / terminal event exists
    const ackResult = await OutboxService.enqueue(deps.db, {
      dedupeKey: ackDedupeKey,
      customerWaId,
      payload: {
        to: customerWaId,
        type: 'text',
        text: 'Your messages are being processed.',
      },
      ackGuard: { batchKey, existingOrderId: deps.existingOrderId }
    });

    if (ackResult.suppressed || !ackResult.id) return;

    const committedFinal = await findFinalReply();
    if (committedFinal || (processorDone && !pendingMedia)) {
      await deps.db.prepare("UPDATE outbox SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY' WHERE id = ?1 AND status IN ('pending', 'failed')")
        .bind(ackResult.id).run();
      return;
    }
    {
      ackAttempted = true;
      ackSendPromise = (async () => {
        try {
          const { outcome } = await OutboxService.processById(deps.db, deps.env, ackResult.id);
          ackSent = outcome === 'sent';
        } catch { /* swallow – best effort */ }
      })();
      await ackSendPromise;
    }
  };
  const ackRace = timer.promise.then(sendAck).catch(() => {
    // Timer was cancelled or error – that's fine, suppress
  });

  // Run the actual processor
  try {
    processorResult = await processor();
    pendingMedia = processorResult.status === 'media_pending';
  } catch (err: any) {
    processorDone = true;
    timer.cancel();
    await ackRace;
    // Clean up deadline marker
    await deps.storage.delete('ack_deadline').catch(() => {});
    throw err;
  }

  processorDone = true;
  timer.cancel();

  // If an ACK dispatch is in-flight, await it before returning
  // so the caller can safely flush final outbox entries afterward
  if (ackSendPromise) {
    await ackSendPromise;
  }

  // Also await the ackRace promise to ensure no dangling unhandled rejections
  await ackRace;
  if (pendingMedia && nowFn() >= deadlineAt && !ackSent && !ackAttempted) await sendAck();

  // Clean up persisted deadline
  if (!pendingMedia && processorResult.status !== 'paused') {
    // A definitive ACK dispatch failure must not be retried by cron after the
    // final reply. Never alter sent, in-flight, or ambiguous provider outcomes.
    await deps.db.prepare(`
      UPDATE outbox SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
      WHERE dedupe_key = ?2 AND status IN ('pending', 'failed')
    `).bind(Math.floor(nowFn() / 1000), ackDedupeKey).run();
    await deps.storage.delete('ack_deadline').catch(() => {});
  }

  return { processorResult: processorResult!, ackSent };
}

/** Read threshold from env, falling back to default. */
function getThreshold(env: Record<string, any>): number {
  if (env.ACK_DELAY_THRESHOLD_MS) {
    const parsed = parseInt(String(env.ACK_DELAY_THRESHOLD_MS), 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_ACK_THRESHOLD_MS;
}

/** Default real-time delay with cancellation. */
function defaultDelay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timerId: ReturnType<typeof setTimeout>;
  let rejectFn: (err: Error) => void;

  const promise = new Promise<void>((resolve, reject) => {
    rejectFn = reject;
    if (ms <= 0) {
      resolve();
      return;
    }
    timerId = setTimeout(resolve, ms);
  });

  return {
    promise,
    cancel: () => {
      clearTimeout(timerId);
      // Reject to unblock any awaiter; the .catch() in the caller swallows it
      rejectFn?.(new Error('cancelled'));
    },
  };
}
