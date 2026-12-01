import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './types.ts';
import { handleWebhookVerification, handleWebhookPost } from './handlers/webhook.ts';
import { handleFlowEndpoint } from './handlers/flow.ts';
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthCheck,
  handleGetWaitlist,
  handleUpdateWaitlistStatus,
  handleGetConversations,
  handleGetMessages,
  handleSendMessage,
  handleBatchSend,
  handleForwardMessage,
  handleDirectUpload,
  handleGetMedia,
  handleGetStats
} from './handlers/api.ts';
import {
  handleGetAIToolsSpec,
  handleExecuteAITool,
  handleQueryRAG,
  handleIndexRAG,
  handleGetCatalog,
  handleCalculateBilling,
  handleCreateInvoice,
  handleGetInvoices,
  handleGetInvoiceById
} from './handlers/ai-api.ts';
import {
  handleGetOrders,
  handleGetOrderById,
  handleGetAutomationStatus,
  handlePostAutomationPause,
  handleGetAdminEvents,
  handlePostOrderRetry,
  handleGetPublicBill
} from './handlers/orders-api.ts';
import { AuthService } from './services/auth.ts';
import { R2ZeroBillingGuard } from './services/r2-guard.ts';
import { OutboxService } from './services/outbox.ts';
import { CustomerOrdersDO } from './durable-objects/customer-orders.ts';
import { LoginLimiter, isAllowedOrigin, isAdminOperation, equalServiceToken } from './services/api-security.ts';
import { getAIProviders, putAIProviders, testAIProvider } from './handlers/provider-api.ts';

export { CustomerOrdersDO };

const app = new Hono<{ Bindings: Env }>();

const loginLimiter = new LoginLimiter();

app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  await next();
});

// Enable CORS for API routes with allowed safe methods
app.use('/api/*', cors({
  origin: (origin, c) => isAllowedOrigin(origin, c.req.url, c.env.PUBLIC_APP_URL) ? origin : '',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// Global error handler to prevent internal secrets or raw stack leaks
app.onError((err, c) => {
  console.error('[Application Error]:', err);
  return c.json({
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected server error occurred. Please contact support.'
  }, 500);
});

// Login rate limiting middleware
app.use('/api/auth/login', async (c, next) => {
  if (c.req.method === 'POST') {
    const origin = c.req.header('Origin');
    if (origin && !isAllowedOrigin(origin, c.req.url, c.env.PUBLIC_APP_URL)) {
      return c.json({ error: 'CSRF_BLOCKED', message: 'Untrusted origin' }, 403);
    }
    const clientIp = c.req.header('CF-Connecting-IP') || 'local';
    if (!loginLimiter.take(clientIp)) {
      c.header('Retry-After', '300');
      return c.json({ error: 'RATE_LIMIT_EXCEEDED', message: 'Too many login attempts. Please try again in 5 minutes.' }, 429);
    }
  }
  return next();
});

// Auth middleware to protect all /api/* routes EXCEPT /api/auth/*, /api/health, and /api/ai/tools (spec)
app.use('/api/*', async (c, next) => {
  // Pass through preflight CORS checks
  if (c.req.method === 'OPTIONS') {
    return next();
  }

  const path = c.req.path;
  if (path.startsWith('/api/auth/') || path === '/api/health' || path === '/api/ai/tools') {
    return next();
  }

  const method = c.req.method.toUpperCase();
  const isStateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

  // Check Authorization Bearer header first (API / Agent access)
  const authHeader = c.req.header('Authorization') || c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    // Dedicated tool credential, never the dashboard password. No admin controls.
    const toolPath = (path.startsWith('/api/ai/') && !path.startsWith('/api/ai/providers')) || path === '/api/catalog' || path.startsWith('/api/billing/');
    if (toolPath && await equalServiceToken(bearerToken, c.env.AI_TOOLS_TOKEN)) {
      return next();
    }
    const secret = c.env.AUTH_SECRET;
    if (secret && (await AuthService.verifySessionToken(bearerToken, secret))) {
      if (isAdminOperation(path, method) && AuthService.extractSessionData(bearerToken)?.role !== 'admin') {
        return c.json({ error: 'FORBIDDEN', message: 'Administrator access required' }, 403);
      }
      return next();
    }
  }

  // Cookie-based session verification with CSRF & Origin checks
  const cookieHeader = c.req.header('Cookie') || c.req.header('cookie');
  const token = AuthService.extractSessionCookie(cookieHeader);
  if (!token) {
    return c.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
  }

  if (isStateChanging) {
    const origin = c.req.header('Origin');
    if (origin) {
      if (!isAllowedOrigin(origin, c.req.url, c.env.PUBLIC_APP_URL)) return c.json({ error: 'CSRF_BLOCKED', message: 'Untrusted origin' }, 403);
    } else {
      const referer = c.req.header('Referer');
      if (referer) {
        let refererOrigin = '';
        try { refererOrigin = new URL(referer).origin; } catch { /* rejected below */ }
        if (!isAllowedOrigin(refererOrigin, c.req.url, c.env.PUBLIC_APP_URL)) return c.json({ error: 'CSRF_BLOCKED', message: 'Untrusted referrer' }, 403);
      } else if (c.req.header('Sec-Fetch-Site') === 'cross-site') {
        return c.json({ error: 'CSRF_BLOCKED', message: 'Cross-site request blocked' }, 403);
      }
    }
  }

  const secret = c.env.AUTH_SECRET;
  if (!secret) {
    return c.json({ error: 'SERVER_MISCONFIGURED', message: 'AUTH_SECRET is not configured on server' }, 500);
  }
  const isValid = await AuthService.verifySessionToken(token, secret);
  if (!isValid) {
    return c.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
  }

  if (isAdminOperation(path, method) && AuthService.extractSessionData(token)?.role !== 'admin') {
    return c.json({ error: 'FORBIDDEN', message: 'Administrator access required' }, 403);
  }

  return next();
});

// Webhook routes (exempt from session auth so Meta/YCloud webhooks can deliver)
app.get('/webhook', handleWebhookVerification);
app.post('/webhook', handleWebhookPost);

// WhatsApp Flows Data Exchange route (exempt from session auth; plain JSON endpoint)
app.post('/whatsapp/flow', handleFlowEndpoint);

// Public customer-accessible bill route (scoped by private hash token, no admin session cookie needed)
app.get('/bill/:token', handleGetPublicBill);

// Auth routes
app.post('/api/auth/login', handleAuthLogin);
app.post('/api/auth/logout', handleAuthLogout);
app.get('/api/auth/check', handleAuthCheck);

// API routes
app.get('/api/waitlist', handleGetWaitlist);
app.patch('/api/waitlist/:id', handleUpdateWaitlistStatus);
app.post('/api/waitlist/:id/status', handleUpdateWaitlistStatus);
app.get('/api/conversations', handleGetConversations);
app.get('/api/messages/:wa_id', handleGetMessages);
app.post('/api/send', handleSendMessage);
app.post('/api/send-batch', handleBatchSend);
app.post('/api/messages/forward', handleForwardMessage);
app.post('/api/upload', handleDirectUpload);
app.get('/api/media/:key{.+$}', handleGetMedia);
app.get('/api/stats', handleGetStats);

// AI Tools Harness & Execution routes
app.get('/api/ai/tools', handleGetAIToolsSpec);
app.post('/api/ai/tools/execute', handleExecuteAITool);
app.get('/api/ai/providers', getAIProviders);
app.put('/api/ai/providers', putAIProviders);
app.post('/api/ai/providers/:id/test', testAIProvider);

// AI Vector RAG routes
app.post('/api/ai/rag/query', handleQueryRAG);
app.post('/api/ai/rag/index', handleIndexRAG);

// AYUSH Catalog & Billing routes
app.get('/api/catalog', handleGetCatalog);
app.post('/api/billing/calculate', handleCalculateBilling);
app.post('/api/billing/invoices', handleCreateInvoice);
app.get('/api/billing/invoices', handleGetInvoices);
app.get('/api/billing/invoices/:id', handleGetInvoiceById);

// Order Automation & Monitoring Admin routes
app.get('/api/orders', handleGetOrders);
app.get('/api/orders/:id', handleGetOrderById);
app.get('/api/automation/status', handleGetAutomationStatus);
app.post('/api/automation/pause', handlePostAutomationPause);
app.get('/api/admin/events', handleGetAdminEvents);
app.post('/api/orders/:id/retry', handlePostOrderRetry);

// Health check
app.get('/api/health', (c) => c.json({
  status: 'ok',
  service: 'whatsapp-cloudflare-dashboard',
  durableObjects: Boolean(c.env.CUSTOMER_ORDERS_DO),
  time: new Date().toISOString()
}));

export default {
  fetch: app.fetch,

  // Scheduled cron job for recovery, outbox retries, and storage reconciliation
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const now = Math.floor(Date.now() / 1000);

        // 1. Process pending/retryable outbox entries
        try {
          const outboxResult = await OutboxService.processPending(env.DB, env, 20);
          if (outboxResult.processed > 0) {
            console.log(`[CRON OUTBOX] Processed ${outboxResult.processed} items (Sent: ${outboxResult.sent}, Uncertain: ${outboxResult.uncertain}, Failed: ${outboxResult.failed})`);
          }
        } catch (err: any) {
          console.error('[CRON OUTBOX ERROR]:', err);
        }

        // 2. Recover stranded inbound markers by real message IDs
        try {
          const strandedMarkers = await env.DB.prepare(`
            SELECT message_id, customer_wa_id, created_at FROM inbound_markers
            WHERE processed = 0 AND created_at < ?1
            LIMIT 20
          `).bind(now - 60).all<{ message_id: string; customer_wa_id: string; created_at: number }>();

          if (strandedMarkers.results && strandedMarkers.results.length > 0 && env.CUSTOMER_ORDERS_DO) {
            for (const row of strandedMarkers.results) {
              const doId = env.CUSTOMER_ORDERS_DO.idFromName(row.customer_wa_id);
              const doStub = env.CUSTOMER_ORDERS_DO.get(doId);
              await doStub.fetch('http://do/notify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  messageId: row.message_id,
                  timestamp: row.created_at,
                  customerWaId: row.customer_wa_id
                })
              });
            }
          }
        } catch (err: any) {
          console.error('[CRON STRANDED RECOVERY ERROR]:', err);
        }

        // 3. Recover expired automation job leases and notify DO
        try {
          const expiredJobs = await env.DB.prepare(`
            SELECT batch_key, customer_wa_id FROM automation_jobs
            WHERE status = 'running' AND lease_expires_at < ?1 AND attempts < max_attempts
            LIMIT 10
          `).bind(now).all<{ batch_key: string; customer_wa_id: string }>();

          if (expiredJobs.results && expiredJobs.results.length > 0) {
            for (const job of expiredJobs.results) {
              await env.DB.prepare(`
                UPDATE automation_jobs
                SET status = 'pending', lease_expires_at = 0, attempts = attempts + 1, updated_at = ?1
                WHERE batch_key = ?2
              `).bind(now, job.batch_key).run();

              if (env.CUSTOMER_ORDERS_DO) {
                const doId = env.CUSTOMER_ORDERS_DO.idFromName(job.customer_wa_id);
                const doStub = env.CUSTOMER_ORDERS_DO.get(doId);
                await doStub.fetch('http://do/status').catch(() => {});
              }
            }
          }
        } catch (err: any) {
          console.error('[CRON JOB LEASE RECOVERY ERROR]:', err);
        }

        // 4. Recover stale outbox rows in sending state (>120s stale lease)
        try {
          await env.DB.prepare(`
            UPDATE outbox
            SET status = 'uncertain', error_message = 'SEND_TIMEOUT_STALE_LEASE', updated_at = ?1
            WHERE status = 'sending' AND updated_at < ?2
          `).bind(now, now - 120).run();
        } catch (err: any) {
          console.error('[CRON STALE OUTBOX RECOVERY ERROR]:', err);
        }

        // 5. Daily R2 storage reconciliation
        try {
          const res = await R2ZeroBillingGuard.reconcileStorage(env.DB);
          console.log(`[R2 RECONCILE] Active storage reconciled: ${res.activeBytes} bytes`);
        } catch (err: any) {
          console.error('[CRON R2 RECONCILE ERROR]:', err);
        }
      })()
    );
  }
};
