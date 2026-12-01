import type { Context } from 'hono';
import type { Env, Customer, Message } from '../types.ts';
import { R2ZeroBillingGuard } from '../services/r2-guard.ts';
import { interactiveReply } from '../services/product-menu.ts';
import { formatFlowReplyBody, parseNfmReply, type FlowSelection } from '../services/flow-reply.ts';

export interface ParsedInboundMessage {
  wamid: string;
  customerWaId: string;
  customerName: string | null;
  messageType: string;
  interactiveReply?: boolean;
  flowReply?: FlowSelection;
  textBody: string | null;
  media: {
    /**
     * For YCloud: direct HTTPS download URL.
     * For Meta: initially null; mediaId must be resolved via Graph API.
     */
    url: string | null;
    /** Meta Cloud API media ID - must be resolved to URL via Graph API before download */
    mediaId: string | null;
    mimeType: string;
    filename?: string;
  } | null;
  timestamp: number;
  isAdReferral: boolean;
  rawPayload: string;
}

export interface ParsedStatusUpdate {
  wamid: string;
  providerId?: string | null;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  externalId?: string | null;
}

/**
 * Allowlisted hosts per provider.
 * Credentials are ONLY sent to these hosts; redirects to other hosts are blocked.
 */
const YCLOUD_ALLOWED_HOSTS = new Set(['api.ycloud.com']);
const META_ALLOWED_HOSTS = new Set(['graph.facebook.com', 'lookaside.fbsbx.com']);

/** Maximum bytes we will buffer from a media download (5 MB). */
const MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** Download timeout in milliseconds. */
const MEDIA_DOWNLOAD_TIMEOUT_MS = 10_000;

/**
 * Allowed MIME type prefixes for inbound media.
 * Downloads whose Content-Type does not match are rejected.
 */
const ALLOWED_MIME_PREFIXES = ['image/', 'video/', 'audio/', 'application/pdf', 'application/octet-stream'];

/**
 * Constant-time string comparison to prevent timing attacks.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Compute HMAC-SHA256 hex digest using Web Crypto API.
 */
export async function hmacSha256Hex(secret: string, data: string | ArrayBuffer): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const dataBuffer = typeof data === 'string' ? enc.encode(data) : data;
  const signature = await crypto.subtle.sign('HMAC', key, dataBuffer);
  return Array.from(new Uint8Array(signature))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verify Webhook Signatures:
 * 1. Meta: X-Hub-Signature-256 = sha256=HEX (HMAC-SHA256 of raw bytes with APP_SECRET)
 * 2. YCloud: YCloud-Signature = t=UNIX_SECONDS,s=HEX (HMAC-SHA256 of timestamp + '.' + raw body)
 *
 * Fail-closed: if no signature header is present and no ALLOW_UNSIGNED_WEBHOOKS=true,
 * the request is rejected even when no signing secrets are configured.
 */
export async function verifyWebhookSignature(
  rawBody: string,
  headers: Headers,
  env: Env
): Promise<{ valid: boolean; reason?: string }> {
  // Check YCloud Signature header
  const ycloudSigHeader = headers.get('YCloud-Signature') || headers.get('ycloud-signature');
  const ycloudSecret = (env as any).YCLOUD_WEBHOOK_SECRET || env.WEBHOOK_APP_SECRET;

  if (ycloudSigHeader) {
    if (!ycloudSecret) {
      return { valid: false, reason: 'YCLOUD_WEBHOOK_SECRET is not configured on server' };
    }

    // Format: t=1618827000,s=26c7a... or multiple s=
    const parts = ycloudSigHeader.split(',').map(p => p.trim());
    let timestampStr: string | null = null;
    const signatures: string[] = [];

    for (const part of parts) {
      if (part.startsWith('t=')) {
        if (timestampStr !== null) {
          return { valid: false, reason: 'Duplicate timestamp in YCloud signature' };
        }
        timestampStr = part.slice(2);
      } else if (part.startsWith('s=')) {
        signatures.push(part.slice(2));
      }
    }

    if (!timestampStr || signatures.length === 0) {
      return { valid: false, reason: 'Malformed YCloud-Signature header' };
    }

    const t = parseInt(timestampStr, 10);
    const now = Math.floor(Date.now() / 1000);
    // 300-second tolerance per YCloud docs
    if (Math.abs(now - t) > 300) {
      return { valid: false, reason: 'YCloud signature timestamp expired' };
    }

    // YCloud signs: HMAC-SHA256(secret, "${timestamp}.${rawBody}")
    const signedPayload = `${timestampStr}.${rawBody}`;
    const expectedSig = await hmacSha256Hex(ycloudSecret, signedPayload);

    const matches = signatures.some(sig => timingSafeEqual(sig.toLowerCase(), expectedSig.toLowerCase()));
    if (!matches) {
      return { valid: false, reason: 'YCloud signature mismatch' };
    }

    return { valid: true };
  }

  // Check Meta Cloud API Signature header (X-Hub-Signature-256)
  const metaSigHeader = headers.get('X-Hub-Signature-256') || headers.get('x-hub-signature-256');
  const metaSecret = env.META_APP_SECRET || env.WEBHOOK_APP_SECRET;

  if (metaSigHeader) {
    if (!metaSecret) {
      return { valid: false, reason: 'META_APP_SECRET is not configured on server' };
    }

    if (!metaSigHeader.startsWith('sha256=')) {
      return { valid: false, reason: 'Malformed X-Hub-Signature-256 format' };
    }

    const signature = metaSigHeader.slice(7).trim();
    const expectedSig = await hmacSha256Hex(metaSecret, rawBody);

    if (!timingSafeEqual(signature.toLowerCase(), expectedSig.toLowerCase())) {
      return { valid: false, reason: 'Meta signature mismatch' };
    }

    return { valid: true };
  }

  // No signature header present at all.
  // Fail closed UNLESS ALLOW_UNSIGNED_WEBHOOKS==='true' (explicit local dev opt-in).
  if (env.ALLOW_UNSIGNED_WEBHOOKS === 'true') {
    return { valid: true };
  }

  return { valid: false, reason: 'Missing required webhook signature header; set ALLOW_UNSIGNED_WEBHOOKS=true for local dev' };
}

/**
 * Handle Webhook GET verification (Meta Challenge Handshake)
 */
export async function handleWebhookVerification(c: Context<{ Bindings: Env }>) {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  const expectedToken = c.env.WEBHOOK_VERIFY_TOKEN;

  if (mode === 'subscribe' && expectedToken && token === expectedToken) {
    return c.text(challenge || '', 200);
  }

  return c.text('Forbidden: Invalid verification token', 403);
}

/**
 * Resolve a Meta media ID to a secure download URL using the Graph API.
 * Never sends the META_ACCESS_TOKEN to any host other than graph.facebook.com.
 */
async function resolveMetaMediaUrl(
  mediaId: string,
  accessToken: string
): Promise<{ url: string; mimeType?: string } | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), MEDIA_DOWNLOAD_TIMEOUT_MS);

  try {
    const metaRes = await fetch(
      `https://graph.facebook.com/v19.0/${encodeURIComponent(mediaId)}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'Cloudflare-Worker-WhatsApp-Bot'
        },
        signal: controller.signal,
        redirect: 'manual' // Never follow redirects with auth headers
      }
    );

    if (!metaRes.ok) {
      console.warn(`[Webhook] Meta media ID resolution failed: HTTP ${metaRes.status} for media ID ${mediaId}`);
      return null;
    }

    const data: any = await metaRes.json().catch(() => null);
    if (!data?.url) {
      console.warn(`[Webhook] Meta media ID ${mediaId} returned no URL`);
      return null;
    }

    // Validate the returned URL is on an allowed Meta host before we use it
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(data.url);
    } catch {
      console.warn(`[Webhook] Meta returned invalid media URL for ID ${mediaId}`);
      return null;
    }

    if (!META_ALLOWED_HOSTS.has(parsedUrl.hostname)) {
      console.warn(`[Webhook] Meta returned media URL on disallowed host ${parsedUrl.hostname}, rejecting`);
      return null;
    }

    return { url: data.url, mimeType: data.mime_type };
  } catch (err: any) {
    console.warn(`[Webhook] Meta media resolution error for ID ${mediaId}:`, err?.message);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Download media from an allowlisted URL with strict safety constraints:
 * - Only fetches from approved hosts per provider
 * - Never forwards provider credentials to wrong hosts or through redirects
 * - Enforces 10s timeout and 5MB stream cap
 * - Validates Content-Type against allowed MIME prefixes
 *
 * Returns the buffer and actual MIME type, or null on any failure.
 */
async function safeDownloadMedia(
  url: string,
  provider: 'ycloud' | 'meta',
  env: Env
): Promise<{ buffer: ArrayBuffer; mimeType: string } | null> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    console.warn('[Webhook] Invalid media URL rejected:', url);
    return null;
  }

  // Enforce https only
  if (parsedUrl.protocol !== 'https:') {
    console.warn(`[Webhook] Non-HTTPS media URL rejected: ${parsedUrl.protocol}`);
    return null;
  }

  // Enforce host allowlist per provider
  const allowedHosts = provider === 'ycloud' ? YCLOUD_ALLOWED_HOSTS : META_ALLOWED_HOSTS;
  if (!allowedHosts.has(parsedUrl.hostname)) {
    console.warn(`[Webhook] Media URL host ${parsedUrl.hostname} not in ${provider} allowlist, rejecting (SSRF prevention)`);
    return null;
  }

  // Build headers - credentials only go to their own provider's allowlisted hosts
  const fetchHeaders: Record<string, string> = {
    'User-Agent': 'Cloudflare-Worker-WhatsApp-Bot'
  };

  if (provider === 'ycloud' && env.YCLOUD_API_KEY) {
    fetchHeaders['X-API-Key'] = env.YCLOUD_API_KEY;
  } else if (provider === 'meta' && env.META_ACCESS_TOKEN) {
    fetchHeaders['Authorization'] = `Bearer ${env.META_ACCESS_TOKEN}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), MEDIA_DOWNLOAD_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      headers: fetchHeaders,
      signal: controller.signal,
      // Never follow redirects with credentials attached
      redirect: 'manual'
    });

    // If redirect is returned, reject to avoid credential forwarding to unknown hosts
    if (res.status >= 300 && res.status < 400) {
      console.warn(`[Webhook] Media URL returned redirect (${res.status}), rejecting to prevent SSRF`);
      return null;
    }

    if (!res.ok || !res.body) {
      console.warn(`[Webhook] Media download failed: HTTP ${res.status}`);
      return null;
    }

    // Validate Content-Type
    const contentType = res.headers.get('Content-Type') || 'application/octet-stream';
    const mimeBase = contentType.split(';')[0].trim().toLowerCase();
    const allowed = ALLOWED_MIME_PREFIXES.some(prefix => mimeBase.startsWith(prefix));
    if (!allowed) {
      console.warn(`[Webhook] Media Content-Type '${mimeBase}' not in allowed list, rejecting`);
      return null;
    }

    // Stream with 5MB cap - read chunks and bail early if limit exceeded
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MEDIA_MAX_BYTES) {
          reader.cancel().catch(() => {});
          console.warn(`[Webhook] Media download exceeded ${MEDIA_MAX_BYTES} bytes cap, rejected`);
          return null;
        }
        chunks.push(value);
      }
    }

    // Assemble buffer
    const buffer = new ArrayBuffer(totalBytes);
    const view = new Uint8Array(buffer);
    let offset = 0;
    for (const chunk of chunks) {
      view.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return { buffer, mimeType: mimeBase };
  } catch (err: any) {
    console.warn('[Webhook] Media download error:', err?.message);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

function parseInteractiveMessage(msg: any): {
  textBody: string | null;
  interactiveReply: boolean;
  flowReply?: FlowSelection;
} {
  if (msg?.interactive?.type === 'nfm_reply' && msg.interactive?.nfm_reply) {
    const flowReply = parseNfmReply(msg.interactive.nfm_reply);
    const fallback = typeof msg.interactive.nfm_reply?.body === 'string' && msg.interactive.nfm_reply.body.trim()
      ? msg.interactive.nfm_reply.body.trim()
      : 'Flow reply submitted';
    return {
      textBody: flowReply ? formatFlowReplyBody(flowReply, fallback) : fallback,
      interactiveReply: true,
      ...(flowReply ? { flowReply } : {})
    };
  }
  const reply = interactiveReply(msg);
  return {
    textBody: reply?.title || null,
    interactiveReply: Boolean(reply)
  };
}

/**
 * Parses all inbound messages and status updates from Meta or YCloud payload.
 */
export function parseWebhookAllEvents(payload: any): {
  messages: ParsedInboundMessage[];
  statuses: ParsedStatusUpdate[];
} {
  const messages: ParsedInboundMessage[] = [];
  const statuses: ParsedStatusUpdate[] = [];

  try {
    const rawPayload = JSON.stringify(payload);

    // 1. YCloud Inbound Message
    if (payload.type === 'whatsapp.inbound_message.received' && payload.whatsappInboundMessage) {
      const msg = payload.whatsappInboundMessage;
      const wamid = msg.wamid || msg.id;
      const from = msg.from ? msg.from.replace(/\+/g, '') : '';
      const name = msg.customerProfile?.name || null;
      const type = msg.type || 'text';
      const sendTime = msg.sendTime ? Math.floor(new Date(msg.sendTime).getTime() / 1000) : Math.floor(Date.now() / 1000);
      const isAd = Boolean(msg.referral);

      let media: ParsedInboundMessage['media'] = null;
      let textBody: string | null = null;
      let isInteractiveReply = false;
      let flowReply: FlowSelection | undefined;

      if (type === 'interactive') {
        const parsedInteractive = parseInteractiveMessage(msg);
        textBody = parsedInteractive.textBody;
        isInteractiveReply = parsedInteractive.interactiveReply;
        flowReply = parsedInteractive.flowReply;
      } else if (type === 'text') {
        textBody = msg.text?.body || '';
      } else if (msg[type] && typeof msg[type] === 'object') {
        const m = msg[type];
        // YCloud provides direct download URL via link/url field
        media = {
          url: m.link || m.url || null,
          mediaId: null, // YCloud does not use Graph API media IDs
          mimeType: m.mime_type || 'application/octet-stream',
          filename: m.filename
        };
        textBody = m.caption || null;
      }

      if (wamid && from) {
        messages.push({
          wamid,
          customerWaId: from,
          customerName: name,
          messageType: type,
          textBody,
          ...(isInteractiveReply ? { interactiveReply: true } : {}),
          ...(flowReply ? { flowReply } : {}),
          media,
          timestamp: sendTime,
          isAdReferral: isAd,
          rawPayload
        });
      }
    }

    // 2. YCloud Status Update
    if (payload.type === 'whatsapp.message.updated' && payload.whatsappMessage) {
      const s = payload.whatsappMessage;
      statuses.push({
        wamid: s.wamid || s.id,
        providerId: s.id || null,
        status: s.status,
        errorCode: s.errorCode || s.errors?.[0]?.code || null,
        errorMessage: s.errorMessage || s.errors?.[0]?.message || null,
        externalId: s.externalId || null
      });
    }

    // 3. Meta Cloud API Entries
    if (Array.isArray(payload.entry)) {
      for (const entry of payload.entry) {
        if (Array.isArray(entry.changes)) {
          for (const change of entry.changes) {
            const val = change.value;
            if (!val) continue;

            let customerName: string | null = null;
            if (Array.isArray(val.contacts) && val.contacts.length > 0) {
              customerName = val.contacts[0].profile?.name || null;
            }

            if (Array.isArray(val.messages)) {
              for (const msg of val.messages) {
                const from = msg.from ? msg.from.replace(/\+/g, '') : '';
                const wamid = msg.id;
                const type = msg.type || 'text';
                const timestamp = msg.timestamp ? Number(msg.timestamp) : Math.floor(Date.now() / 1000);
                const isAd = Boolean(msg.referral);

                let media: ParsedInboundMessage['media'] = null;
                let textBody: string | null = null;
                let isInteractiveReply = false;
                let flowReply: FlowSelection | undefined;

                if (type === 'interactive') {
                  const parsedInteractive = parseInteractiveMessage(msg);
                  textBody = parsedInteractive.textBody;
                  isInteractiveReply = parsedInteractive.interactiveReply;
                  flowReply = parsedInteractive.flowReply;
                } else if (type === 'text') {
                  textBody = msg.text?.body || '';
                } else if (msg[type] && typeof msg[type] === 'object') {
                  const m = msg[type];
                  // Meta Cloud API: media objects have an `id` field (not a URL).
                  // The id must be resolved via Graph API to get a temporary download URL.
                  // `link` is only present for link/url type messages, not standard image/document.
                  const mediaId = m.id || null;
                  const directUrl = m.link || m.url || null; // only for link-type messages

                  media = {
                    url: directUrl,
                    mediaId: mediaId,
                    mimeType: m.mime_type || 'application/octet-stream',
                    filename: m.filename
                  };
                  textBody = m.caption || null;
                }

                if (wamid && from) {
                  messages.push({
                    wamid,
                    customerWaId: from,
                    customerName,
                    messageType: type,
                    textBody,
                    ...(isInteractiveReply ? { interactiveReply: true } : {}),
                    ...(flowReply ? { flowReply } : {}),
                    media,
                    timestamp,
                    isAdReferral: isAd,
                    rawPayload
                  });
                }
              }
            }

            if (Array.isArray(val.statuses)) {
              for (const st of val.statuses) {
                const wamid = st.id || st.wamid;
                const status = st.status;
                const err = st.errors?.[0];
                if (wamid && status) {
                  statuses.push({
                    wamid,
                    status,
                    errorCode: err?.code || null,
                    errorMessage: err?.title || err?.message || null
                  });
                }
              }
            }
          }
        }
      }
    }
  } catch (err: any) {
    console.error('[WebhookParser] Parse error:', err);
  }

  return { messages, statuses };
}

/**
 * Detect provider from parsed message: 'ycloud' if mediaId is null, 'meta' if mediaId is set.
 */
function detectProvider(msg: ParsedInboundMessage): 'ycloud' | 'meta' {
  return msg.media?.mediaId ? 'meta' : 'ycloud';
}

/**
 * Resolve and download media for a parsed inbound message, store in R2.
 * Returns { r2Key, mediaUrl, mediaSize } or null values on failure.
 *
 * Security properties:
 * - Meta media IDs are resolved via Graph API (never exposed as SSRF vector)
 * - Credentials never forwarded to non-allowlisted hosts or through redirects
 * - 10s timeout, 5MB cap, MIME allowlist enforced
 */
async function downloadAndStoreMedia(
  msg: ParsedInboundMessage,
  bucket: R2Bucket,
  db: D1Database,
  env: Env,
  now: number
): Promise<{ r2Key: string | null; mediaUrl: string | null; mediaSize: number; mediaError: string | null }> {
  if (!msg.media) {
    return { r2Key: null, mediaUrl: null, mediaSize: 0, mediaError: null };
  }

  const provider = detectProvider(msg);

  // Determine download URL
  let downloadUrl: string | null = msg.media.url;
  let resolvedMime: string = msg.media.mimeType;

  if (provider === 'meta' && msg.media.mediaId) {
    // Must resolve Meta media ID to URL first
    if (!env.META_ACCESS_TOKEN) {
      console.warn(`[Webhook] META_ACCESS_TOKEN not configured; cannot download Meta media ID ${msg.media.mediaId}`);
      return {
        r2Key: null,
        mediaUrl: null,
        mediaSize: 0,
        mediaError: `MEDIA_UNRESOLVABLE: META_ACCESS_TOKEN not configured for media ID ${msg.media.mediaId}`
      };
    }

    const resolved = await resolveMetaMediaUrl(msg.media.mediaId, env.META_ACCESS_TOKEN);
    if (!resolved) {
      return {
        r2Key: null,
        mediaUrl: null,
        mediaSize: 0,
        mediaError: `MEDIA_RESOLUTION_FAILED: could not resolve Meta media ID ${msg.media.mediaId}`
      };
    }
    downloadUrl = resolved.url;
    if (resolved.mimeType) resolvedMime = resolved.mimeType;
  }

  if (!downloadUrl) {
    return {
      r2Key: null,
      mediaUrl: null,
      mediaSize: 0,
      mediaError: 'MEDIA_NO_URL: no download URL available for attachment'
    };
  }

  const estimatedBytes = 2 * 1024 * 1024;
  const preCheck = await R2ZeroBillingGuard.preCheckPut(db, estimatedBytes);
  if (!preCheck.allowed) {
    return {
      r2Key: null,
      mediaUrl: null,
      mediaSize: 0,
      mediaError: 'MEDIA_R2_CAP: R2 billing cap reached, media not stored'
    };
  }

  const downloaded = await safeDownloadMedia(downloadUrl, provider, env);
  if (!downloaded) {
    return {
      r2Key: null,
      mediaUrl: null,
      mediaSize: 0,
      mediaError: 'MEDIA_DOWNLOAD_FAILED: download rejected or failed (see logs)'
    };
  }

  const { buffer, mimeType: actualMime } = downloaded;
  const cleanFilename = msg.media.filename
    ? msg.media.filename.replace(/[^a-zA-Z0-9._-]/g, '_')
    : 'file';

  // Include wamid in key to prevent collisions between simultaneous attachments
  // from the same customer at the same timestamp
  const r2Key = `media/${msg.customerWaId}/${msg.timestamp}_${msg.wamid}_${cleanFilename}`;

  await bucket.put(r2Key, buffer, {
    httpMetadata: {
      contentType: actualMime || resolvedMime,
      contentDisposition: `inline; filename="${cleanFilename}"`,
      cacheControl: 'private, no-store'
    }
  });

  const mediaSize = buffer.byteLength;
  const mediaUrl = `/api/media/${encodeURIComponent(r2Key)}`;
  const [stmtStorage, stmtOps] = R2ZeroBillingGuard.getRecordPutStatements(db, mediaSize, now);
  await db.batch([stmtStorage, stmtOps]);

  return { r2Key, mediaUrl, mediaSize, mediaError: null };
}

/**
 * Atomically persist one inbound message and its marker, keeping the customer
 * message-count accurate even under concurrent duplicate deliveries.
 *
 * Race-safe design:
 *   Step 1 — INSERT OR IGNORE customer row (establish existence, no counter).
 *   Step 2 — db.batch([INSERT OR IGNORE message, INSERT OR IGNORE marker]).
 *            Exactly one concurrent worker wins the PRIMARY KEY constraint.
 *   Step 3 — Only the winner (meta.changes > 0) updates the customer row,
 *            deriving total_messages_count from COUNT(*) rather than +1,
 *            so the value is always authoritative regardless of interleaving.
 *
 * Returns wasNew=true only for the winning worker; all others return false.
 * Callers must skip DO notification and media download when wasNew=false.
 */
export async function persistInboundMessage(
  db: D1Database,
  msg: ParsedInboundMessage,
  now: number
): Promise<{ wasNew: boolean }> {
  const customerId = `cust_${msg.customerWaId}`;
  const windowDuration = msg.isAdReferral ? 72 * 3600 : 24 * 3600;
  const cswExpiresAt = msg.timestamp + windowDuration;
  const cswSource: 'ad' | 'organic' = msg.isAdReferral ? 'ad' : 'organic';

  // Step 1: Guarantee the customer row exists before we reference it via FK.
  // No counter increment — avoids the double-count race.
  await db.prepare(`
    INSERT OR IGNORE INTO customers (
      id, wa_id, phone_number, name,
      last_inbound_at, csw_expires_at, csw_source,
      total_messages_count, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?8)
  `).bind(
    customerId,
    msg.customerWaId,
    `+${msg.customerWaId}`,
    msg.customerName,
    msg.timestamp,
    cswExpiresAt,
    cswSource,
    now
  ).run();

  // Determine initial body for the message stub.
  // Media sentinel lets the order processor know it must wait; it is overwritten
  // by the async download callback on success or final failure.
  const initialBody: string | null =
    msg.textBody ||
    (msg.media && (msg.media.url || msg.media.mediaId)
      ? 'MEDIA_PENDING: download in progress'
      : msg.media
        ? 'MEDIA_UNRESOLVABLE: no url or mediaId in attachment'
        : null);

  // Step 2: Atomic message + marker insert.
  // The PRIMARY KEY on messages.id ensures at most one worker succeeds.
  const batchResults = await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO messages (
        id, customer_wa_id, direction, type, body,
        media_r2_key, media_url, media_mime, media_filename, media_size,
        status, raw_payload, created_at
      ) VALUES (?1, ?2, 'inbound', ?3, ?4, NULL, NULL, ?5, ?6, 0, 'received', ?7, ?8)
    `).bind(
      msg.wamid,
      msg.customerWaId,
      msg.messageType,
      initialBody,
      msg.media?.mimeType || null,
      msg.media?.filename || null,
      msg.rawPayload,
      msg.timestamp
    ),
    db.prepare(`
      INSERT OR IGNORE INTO inbound_markers (message_id, customer_wa_id, processed, created_at)
      VALUES (?1, ?2, 0, ?3)
    `).bind(msg.wamid, msg.customerWaId, now)
  ]);

  const wasNew = (batchResults[0].meta?.changes ?? 0) > 0;
  if (!wasNew) {
    return { wasNew: false };
  }

  // Step 3: Only the winning worker updates customer metadata.
  // COUNT(*) is authoritative — immune to +1 races from concurrent requests.
  await db.prepare(`
    UPDATE customers SET
      name       = COALESCE(?1, name),
      last_inbound_at = MAX(last_inbound_at, ?2),
      csw_expires_at  = MAX(csw_expires_at, ?3),
      csw_source      = ?4,
      total_messages_count = (
        SELECT COUNT(*) FROM messages
        WHERE customer_wa_id = ?5 AND direction = 'inbound'
      ),
      updated_at = ?6
    WHERE wa_id = ?5
  `).bind(
    msg.customerName,
    msg.timestamp,
    cswExpiresAt,
    cswSource,
    msg.customerWaId,
    now
  ).run();

  return { wasNew: true };
}

/**
 * Handle incoming Webhook POST (Meta and YCloud).
 *
 * Order of operations:
 * 1. Verify signature (fail-closed)
 * 2. Parse JSON
 * 3. Handle status updates (fast DB batch)
 * 4. For each message: persist webhook record immediately (before any media download)
 * 5. Notify Durable Object per customer
 * 6. Return 200 promptly
 * 7. Dispatch media downloads asynchronously via waitUntil so they don't block the response
 *    but are still guaranteed to complete before the Worker terminates
 *
 * Media download failures are written back to the message record so the
 * order processor can detect and handle missing media explicitly.
 */
export async function handleWebhookPost(c: Context<{ Bindings: Env }>) {
  const db = c.env.DB;
  const bucket = c.env.MEDIA_BUCKET;
  const now = Math.floor(Date.now() / 1000);

  // 1. Read raw request text for signature verification
  const rawBody = await c.req.text();

  // 2. Verify Signature Fail-Closed
  const sigResult = await verifyWebhookSignature(rawBody, c.req.raw.headers, c.env);
  if (!sigResult.valid) {
    console.warn(`[Webhook] Signature verification failed: ${sigResult.reason}`);
    return c.text(`Unauthorized: ${sigResult.reason}`, 401);
  }

  // 3. Parse JSON
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.text('Invalid JSON', 400);
  }

  // 4. Parse all events
  const { messages, statuses } = parseWebhookAllEvents(payload);

  // 5. Handle Status Updates
  if (statuses.length > 0) {
    const statusStmts: D1PreparedStatement[] = [];
    for (const st of statuses) {
      statusStmts.push(
        db.prepare(`
          UPDATE messages
          SET status = ?1, error_code = ?2, error_message = ?3
          WHERE id = ?4
             OR (?5 IS NOT NULL AND id = ?5)
             OR (?6 IS NOT NULL AND id = (
               SELECT provider_message_id FROM outbox WHERE id = ?6 AND provider_message_id IS NOT NULL LIMIT 1
             ))
             OR id IN (
               SELECT provider_message_id FROM outbox
               WHERE provider_message_id IS NOT NULL
                 AND (
                   provider_message_id = ?4
                   OR (?5 IS NOT NULL AND provider_message_id = ?5)
                   OR (json_valid(payload_json) AND json_extract(payload_json, '$.providerWamid') = ?4)
                 )
             )
        `).bind(st.status, st.errorCode || null, st.errorMessage || null, st.wamid, st.providerId || null, st.externalId || null)
      );

      // Reconcile outbox by externalId (correlation) or by provider_message_id / providerWamid
      if (st.externalId) {
        statusStmts.push(
          db.prepare(`
            UPDATE outbox
            SET status = CASE
              WHEN ?1 IN ('delivered', 'read') THEN 'sent'
              WHEN ?1 = 'failed' THEN 'failed'
              ELSE status
            END,
            error_message = COALESCE(?2, error_message),
            updated_at = ?3,
            payload_json = CASE WHEN json_valid(payload_json) AND ?5 LIKE 'wamid.%'
              THEN json_set(payload_json, '$.providerWamid', ?5) ELSE payload_json END
            WHERE id = ?4
          `).bind(st.status, st.errorMessage || null, now, st.externalId, st.wamid)
        );
      } else if (st.wamid || st.providerId) {
        statusStmts.push(
          db.prepare(`
            UPDATE outbox
            SET status = CASE
              WHEN ?1 IN ('delivered', 'read') THEN 'sent'
              WHEN ?1 = 'failed' THEN 'failed'
              ELSE status
            END,
            error_message = COALESCE(?2, error_message),
            updated_at = ?3,
            payload_json = CASE WHEN json_valid(payload_json) AND ?4 LIKE 'wamid.%'
              THEN json_set(payload_json, '$.providerWamid', ?4) ELSE payload_json END
            WHERE provider_message_id = ?4
               OR (?5 IS NOT NULL AND provider_message_id = ?5)
               OR (json_valid(payload_json) AND json_extract(payload_json, '$.providerWamid') = ?4)
          `).bind(st.status, st.errorMessage || null, now, st.wamid, st.providerId || null)
        );
      }
    }
    if (statusStmts.length > 0) {
      await db.batch(statusStmts);
    }
  }

  if (messages.length === 0) {
    return c.json({ status: 'ok', handledStatuses: statuses.length }, 200);
  }

  // 6. Handle Inbound Messages
  const touchedCustomers = new Set<string>();

  // Collect messages that need async media downloads after we return 200
  const pendingMediaDownloads: Array<() => Promise<void>> = [];

  for (const msg of messages) {
    // persistInboundMessage is race-safe: INSERT OR IGNORE + COUNT(*) update.
    // wasNew=false means a concurrent worker already handled this wamid; skip everything.
    const { wasNew } = await persistInboundMessage(db, msg, now);
    if (!wasNew) continue;

    touchedCustomers.add(msg.customerWaId);

    // 6b. Notify Durable Object promptly (before media download)
    if (c.env.CUSTOMER_ORDERS_DO) {
      try {
        const doId = c.env.CUSTOMER_ORDERS_DO.idFromName(msg.customerWaId);
        const doStub = c.env.CUSTOMER_ORDERS_DO.get(doId);
        await doStub.fetch('http://do/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messageId: msg.wamid,
            timestamp: msg.timestamp,
            customerWaId: msg.customerWaId,
            interactiveReply: msg.interactiveReply
          })
        });
      } catch (doErr: any) {
        console.warn(`[Webhook] Could not notify Durable Object for customer ${msg.customerWaId}:`, doErr);
      }
    }

    // 6c. Queue async media download for after 200 response
    if (msg.media && (msg.media.url || msg.media.mediaId)) {
      const capturedMsg = msg; // capture for async closure
      pendingMediaDownloads.push(async () => {
        const recordFailure = (reason: string) => db.prepare(`
          UPDATE messages SET body = ?1 WHERE id = ?2 AND media_r2_key IS NULL
        `).bind(`${capturedMsg.textBody ? capturedMsg.textBody + '\n' : ''}[MEDIA_FAILURE: ${reason}]`, capturedMsg.wamid).run();
        try {
          const { r2Key, mediaUrl, mediaSize, mediaError } = await downloadAndStoreMedia(
            capturedMsg, bucket, db, c.env, now
          );

          // Update the persisted message with media result (success or permanent failure)
          if (r2Key && mediaUrl) {
            await db.prepare(`
              UPDATE messages
              SET media_r2_key = ?1, media_url = ?2, media_size = ?3, body = ?4
              WHERE id = ?5
            `).bind(
              r2Key,
              mediaUrl,
              mediaSize,
              capturedMsg.textBody || null,
              capturedMsg.wamid
            ).run();
          } else if (mediaError) {
            await recordFailure(mediaError);
          }
        } catch (err: any) {
          console.error(`[Webhook] Async media download failed for ${capturedMsg.wamid}:`, err?.message);
          await recordFailure('Attachment download or storage failed').catch(() => {});
        } finally {
          const namespace = c.env.CUSTOMER_ORDERS_DO;
          if (namespace) {
            try {
              await namespace.get(namespace.idFromName(capturedMsg.customerWaId)).fetch('http://do/media-ready', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messageId: capturedMsg.wamid })
              });
            } catch {
              // The customer's alarm will poll again if this notification fails.
            }
          }
        }
      });
    }
  }

  // 7. Return 200 promptly, then run media downloads in background
  //    waitUntil ensures downloads finish before the Worker is terminated
  if (pendingMediaDownloads.length > 0 && (c.executionCtx as any)?.waitUntil) {
    const allDownloads = Promise.all(pendingMediaDownloads.map(fn => fn()));
    (c.executionCtx as any).waitUntil(allDownloads);
  }

  return c.json({
    status: 'ok',
    processedMessages: messages.length,
    customersNotified: Array.from(touchedCustomers)
  }, 200);
}
