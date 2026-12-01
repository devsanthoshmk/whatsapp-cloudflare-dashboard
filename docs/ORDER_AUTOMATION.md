# WhatsApp AI Order Demo & Automation Architecture

This document describes the end-to-end automated WhatsApp ordering pipeline implemented in Cloudflare Workers using Durable Objects, D1, R2, and the server-side AI Gateway.

---

## 1. Architecture Overview

```
[Customer WhatsApp]
       │ (Inbound Webhook)
       ▼
[Cloudflare Worker /webhook POST]
       │
       ├── 1. Signature Verification (Meta HMAC-SHA256 / YCloud t=,s= HMAC)
       ├── 2. Deduplication & Inbound Marker write to D1 before 200 OK
       └── 3. Notify Customer Durable Object (idFromName(customerWaId))
                 │
                 ▼
      [CustomerOrdersDO]
         Debounce Alarm (interactive immediately; text 1.5s inactivity, 4.5s cap)
                 │
                 ▼ (Alarm Fires)
         Freeze Batch -> Claim automation_job
          Start extraction; acknowledge only if still waiting after 15s total
                 │
                 ▼
         [OrderProcessor]
                 ├── Retrieve Media Buffers from R2 (Images / PDFs)
                 ├── Server-Side AI Gateway (POST /v1beta/models/...:generateContent)
                 │     - Multimodal (Text, Image OCR, Scanned & Native PDFs)
                 │     - Filter thought: true & strip markdown fences
                 │     - Strict Zod Intent & Items Schema Validation
                 ├── Catalog Validation & Demo Pricing
                 │     - Known items -> Catalog MRP & 5%/12% GST
                  │     - Named products in any category -> AI estimate per requested unit
                  │     - Missing quantity -> 1; genuinely unreadable identity -> clarification
                 ├── Integer Paise Billing Engine (Deterministic, no rounding drift)
                 ├── Derive Private Bill Token (HMAC-SHA256; token_hash stored at rest)
                 └── Atomic D1 Batch: orders, items, outbox quote, private_bills, admin_events
```

---

## 2. Webhook Ingestion & Durable Batching

- **Signatures**:
  - **YCloud**: Header `YCloud-Signature` formatted as `t=TIMESTAMP,s=HEX`. Validated with `HMAC-SHA256(secret, timestamp + '.' + rawBody)` with 300-second tolerance and constant-time string comparison.
  - **Meta**: Header `X-Hub-Signature-256` formatted as `sha256=HEX`. Validated with `HMAC-SHA256(secret, rawBody)`.
  - Fail-closed security: If secret is configured, invalid signature returns HTTP 401.
- **Deduplication**:
  - Messages are deduplicated on `messages.id` before customer counters are touched.
  - Inbound work marker recorded in `inbound_markers`.
- **Durable Object Debouncing**:
  - Bound to `CUSTOMER_ORDERS_DO` keyed by `customerWaId`.
  - Button and list replies schedule an immediate alarm. Text waits for 1.5 seconds of inactivity, capped at 4.5 seconds from first receipt.
  - If a batch is waiting for media, the webhook wakes it after persisting the download result. A five-second poll covers missed notifications.
  - On alarm, the batch is frozen and an automation job is claimed. The acknowledgement deadline is 15 seconds from first receipt (including debounce), or from when a retry is queued. Fast final replies suppress acknowledgements; slow processing sends one at most via durable outbox deduplication.
  - Final replies wait at most 250 ms for an ACK already in flight. Pending or failed acknowledgements are cancelled when the final outcome commits. Paused automation suppresses acknowledgements.

---

## 3. Server-Side AI Gateway Integration

- **Endpoint**:
  - Optional base URL: `AI_GATEWAY_BASE_URL`. When no external gateway is configured in the environment or D1, the default chain uses Workers AI immediately.
  - Route: `POST /v1beta/models/${model}:generateContent`
  - Model: `AI_GATEWAY_MODEL` (default `gemini-3.8-flash-low`)
- **Failover**: Dead tunnels are skipped for the failed URL. A new URL or a passing manual provider test restores access; static endpoints use a 60-second cooldown for timeouts and 5xx errors. Text attempts are limited to 7 seconds for the first provider and 8 seconds for later providers; images and PDFs get 20–25 seconds per attempt.
- **Capabilities Verified**:
  - Text intent and line item extraction.
  - Multimodal image OCR via `inlineData` (base64 `image/jpeg` or `image/png`).
  - Scanned and native PDF documents via `inlineData` (`application/pdf`).
- **Single-pass replies**: Each provider attempt returns intent, extracted items, menu selection, symptom detection, and short reply copy together. The server renders catalog facts and interactive IDs after inference; a menu tool call also completes the provider turn. The prompt includes bounded recent history, applicable draft slots, a small catalog preview, and the customer’s name when known.
- **Response Sanitization**:
  - Filters out internal reasoning parts where `thought: true`.
  - Robustly strips leading ````json` and trailing ```` markdown fences.
  - Strict runtime validation via Zod `ExtractionResultSchema`.
  - Symptom replies retain only safe empathy and a clinician referral. Model prose is filtered before rendering; draft facts, commercial details, and placement are decided separately by the server.

---

## 4. Catalog Validation & Safe Integer Paise Billing

- **Validation Rules**:
   - Any identified product is accepted, including allopathic medicines and general goods. Valid `estimatedUnitPricePaise` from the same AI extraction call takes priority for all products, priced per requested unit and labelled `demo_estimate`; no statutory tax or HSN is invented. A single tablet is not charged a whole catalog pack price.
   - Missing quantity defaults to one for this demo. Multiple catalog variants retain the customer's requested product name and use an AI estimate instead of blocking the order or selecting a random SKU.
   - Only genuinely unreadable/unidentified product names (`productIdentityUnknown=true`, or an empty name) require clarification. Category, stock and price uncertainty do not block an identified product.
   - Legacy callers without an AI price retain catalog MRP when matched or the configured `demo_fallback` otherwise. Seed prices and tax classifications are not verified business data or a claim of statutory compliance.
   - Billable count, pack size, and medicine strength are distinct: `quantity=1`, `unit=bottle`, `packSize={value:500,unit:ml}`, and `priceBasis=bottle` means one 500 ml bottle at its estimated bottle price. Half a litre is not 500 bottles. Explicit 500-tablet orders remain 500 tablets; 650 mg strength is not quantity 650. Conflicting measurement and price bases require clarification rather than an inflated bill.
- **Integer Paise Billing Engine**:
  - All arithmetic performed in integer paise (₹1 = 100 paise) to prevent floating-point rounding errors.
  - Validates quantities >= 1, prices >= 0, and discounts strictly between 0% and 100%.
  - Zero GST rates are strictly preserved (never defaulted to 5%).
- **Demo Disclaimers**:
  - Every quote and bill prominently displays:
    `DEMO — NOT A TAX INVOICE — NO PAYMENT REQUIRED`
  - All bogus UPI IDs, licensed dispensary claims, and payment links have been removed.

---

## 5. Private Bill Tokens & Customer View

- **Token Security Architecture**:
  - Private bill tokens are derived deterministically from `HMAC-SHA256(AUTH_SECRET, orderId + ':rev' + revision)`.
  - The `private_bills` lookup table stores strictly `token_hash = SHA-256(derivedToken)`, preventing index/enumeration token recovery directly from the billing snapshot record. Plaintext tokens are omitted from `orders` columns.
  - Plaintext tokens and bill links are strictly excluded from `admin_events`, server error responses, audit logs, and the admin API `outbound_messages` summary.
  - **At-Rest Sensitivity Note**: The generated customer WhatsApp message text (stored in `outbox.payload_json`, `messages.body`, and legacy `billing_records.formatted_wa_message`) necessarily contains the customer's bearer URL (`https://.../bill/<token>`) so that WhatsApp can deliver the link. Direct database access to message history tables must therefore be treated as credential-sensitive.
- **Public Scoped Endpoint**: `GET /bill/:token`
  - Scoped by 64-character hex secret token; no admin session cookie required (so customers receiving the link on WhatsApp can view their bill).
  - Validates token against `/^[0-9a-f]{64}$/i` regex; rejects expired bills (`expires_at <= now`) with HTTP 410.
  - Security Headers:
    - `Cache-Control: private, no-store, no-cache, must-revalidate`
    - `Referrer-Policy: no-referrer`
    - `X-Content-Type-Options: nosniff`
    - `X-Robots-Tag: noindex, nofollow, noarchive`
    - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<random>'; font-src data:;`
  - Print button uses nonced script event listener (no inline `onclick`) for full CSP compliance.
  - All rendered customer, item, and invoice values are HTML-escaped.

---

## 6. Safe Outbox Transport

- **Deduplication**: Outbox records use unique `dedupe_key` to prevent duplicate sends.
- **Correlation**: `externalId` is set to `outbox.id` so provider status callbacks reconcile directly with outbox rows.
- **Dispatch**: Customer Durable Objects send newly committed replies directly in customer order; cron handles remaining work. HTTP 429 retries back off exponentially, and other 4xx responses are terminal.
- **Latency telemetry**: A structured `order_stage_latency` log records `doWaitMs`, `mediaWaitMs`, `d1ReadMs`, `aiMs`, `outboxDispatchMs`, and `totalMs` after terminal processing and immediate dispatch, without an additional D1 write.
- **Uncertainty Handling**: Provider timeouts or 5xx server errors transition outbox status to `uncertain` rather than blindly re-sending.
- **Mock Mode**: Only explicit `MOCK_OUTBOUND=true` simulates sends with persistent mock indicators and synthetic provider IDs. Missing live credentials fail visibly rather than silently simulating success.
- **Live Sender**: `YCLOUD_WHATSAPP_FROM` must be the connected E.164 phone number; `PHONE_NUMBER_ID` is a different Meta resource identifier.

---

## 7. Admin API Contract

Admin endpoints require a signed session (cookie or bearer). Sensitive actions require the admin role. The dashboard password is **not** an API bearer credential. Optional `AI_TOOLS_TOKEN` (at least 32 characters) grants access only to AI-tool, catalog, and billing endpoints, not dashboard administration. The `/bill/:token` route is the explicit public exception.

API CORS and cookie-write Origin checks use exact configured origins. Login attempts have a bounded, best-effort per-isolate limiter; use an edge rate-limit rule for account-wide brute-force protection.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/orders` | List orders: `{ orders: [...] }` |
| `GET` | `/api/orders/:id` | Order details with items, events, optional unexpired `bill_url`, and sanitized `outbound_messages` delivery metadata |
| `GET` | `/api/automation/status` | Automation configuration and health status: `{ enabled, configured, gatewayBaseUrl, model, paused, mockOutbound, defaultDemoPriceInr }` |
| `POST` | `/api/automation/pause` | Pause/resume processing: Body `{ paused: boolean }` |
| `GET` | `/api/admin/events?after=cursor` | Monotonic cursor event polling: `{ events: [...], cursor }` |
| `POST` | `/api/orders/:id/retry` | Retry failed or clarification-needed order: `{ success, status, orderId }` |
| `GET` | `/bill/:token` | (Public) Scoped printable HTML quotation |

---

## 8. Database Migrations

1. `migrations/0001_initial_schema.sql`: Base tables (`customers`, `messages`, `usage_counters`, `r2_usage`, `waitlist`).
2. `migrations/0002_ai_billing_and_vector_rag.sql`: Product catalog, legacy billing records, chat embeddings.
3. `migrations/0003_order_automation.sql`: Order automation (`orders`, `order_items`, `order_messages`, `automation_jobs`, `outbox`, `private_bills`, `admin_events`, `automation_config`, `inbound_markers`).
4. `migrations/0004_ai_providers.sql`: Saved AI provider settings.
5. `migrations/0005_ai_provider_health.sql`: URL-scoped provider breaker state.
6. `migrations/0006_catalog_lookup_indexes.sql`: Case-insensitive catalog lookup indexes.

## 9. Live activation checklist

The local `.env.example` defaults to mocked WhatsApp delivery. The production `wrangler.jsonc` now explicitly enables real WhatsApp delivery (`MOCK_OUTBOUND=false`); use local mock overrides for tests. Local tests do not deploy migrations or configure production secrets.

1. Authenticate Wrangler to the intended Cloudflare account and review the existing D1 schema before applying migrations. Back up existing data first.
2. Configure `AUTH_SECRET`, dashboard credentials, `AI_GATEWAY_API_KEY`, the relevant provider webhook-signing secret, and live WhatsApp credentials through Worker secrets. Never commit them or place them in browser code.
3. Verify `PUBLIC_APP_URL` matches the deployed dashboard origin, and update `AI_GATEWAY_BASE_URL` whenever the temporary tunnel changes. Configure the connected `YCLOUD_WHATSAPP_FROM` separately.
4. Keep `ALLOW_UNSIGNED_WEBHOOKS` absent or `false` in production. It is only an explicit isolated-local-test escape hatch.
5. Deploy the Worker, Durable Object migration, assets, and database migrations together. Test with one approved recipient before changing `MOCK_OUTBOUND` to `false`.
6. Verify actual provider delivery callbacks, not merely accepted submissions. Do not automatically resend `uncertain` entries.

Semantic retrieval requires a real Workers AI binding or caller-supplied compatible embeddings; the temporary gateway has no verified embedding endpoint. Missing semantic configuration fails explicitly, never substitutes test hashes. Order interpretation can still use bounded recent conversation context.

This demo does not collect payments, verify stock, perform fulfillment, or issue legally compliant tax invoices. Image and scanned-PDF gateway probes passed; handwriting accuracy still needs representative real-world acceptance fixtures and human review for uncertainty.

Safety limits: a processing batch accepts at most 15 messages, 5 MB per attachment, 10 MB total media, and 15,000 text characters. Larger batches are retained for review and receive an explicit “not placed” response rather than silently dropping messages. Audio/video are not supported by this extraction pipeline. Browser alerts require an open dashboard and permission; background push is not configured.
