# AI provider settings

The admin AI settings page manages the extraction provider order. The existing Gemini tunnel remains primary; Cloudflare Workers AI Gemma is the default fallback. Changing a saved tunnel URL or key does not require redeploying the Worker.

## Operating the chain

- Providers are tried in the displayed order, skipping disabled entries. Reorder to change the primary/fallback priority.
- A valid enquiry or non-order result is not a provider failure and must not trigger another model to reinterpret it as an order.
- Transport failures, rate limits, malformed extraction output, and unsupported input capabilities can move processing to the next eligible provider.
- All adapters use the same extraction contract and deterministic quantity/pack-size validation. Fallback is not permission to bypass billing validation.
- Save settings before testing a provider. A connection test performs a small real inference and can consume the provider's quota or paid allowance.

## Credentials

The existing primary can continue referencing its Worker environment secret. Entered replacement keys are encrypted server-side in D1; saved keys are never returned to the browser. An empty, untouched key field means keep the current credential. Explicit key removal and provider deletion are separate actions.

`AUTH_SECRET` is also the root for purpose-specific provider-key encryption. Rotating it without migrating encrypted records requires entering provider keys again. Database backups remain sensitive; this does not make message contents or customer bill links anonymous.

Only authenticated administrators can read or change provider settings and run provider tests. The scoped AI-tools service credential cannot administer provider credentials.

Changing a provider's URL origin or protocol type requires re-entering the API key to explicitly authorize its use at the new destination. Changing only a path on the same origin retains the existing key. Switching to the Cloudflare binding clears external credentials rather than keeping a hidden key that could later reappear.

## Network boundaries

Only approved public HTTPS provider destinations are accepted. The existing `*.trycloudflare.com` tunnel family and supported official API hosts are supported; adding another host requires explicit server-side allowlisting. Private/loopback addresses, embedded credentials, query strings, fragments, and redirects are rejected. This restriction prevents an admin-entered URL from exposing provider keys to arbitrary network destinations.

## Cloudflare fallback limitations

Gemma uses the Worker AI binding; it does not need a separate browser API key. Its inference consumes the account's shared Workers AI allowance. A free allowance is not unlimited free requests, and a Paid Workers account can incur AI overage charges. This interface does not change the account billing plan.

The Cloudflare fallback handles text, images, and PDFs without the tunnel. PDFs are opened locally in the Worker using bundled PDFium WebAssembly: every page is rendered to PNG and any selectable text is extracted. Gemma reads the page images (including scans/handwriting) together with that text. Mixed text/scanned documents do not lose their image-only pages. This is application-level conversion plus vision OCR, not native model PDF support.

Conversion runs only when a Workers AI provider is reached in the fallback chain, so a healthy native Gemini primary continues receiving the original PDF. Each PDF is limited to 5MB and the request to six PDF pages, 40,000 extracted characters, and 8MB rendered images. Page images are bounded to a 1600px longest edge. Oversized, damaged, locked, timed-out, and unreadable documents go to review; pages are never silently dropped to fit. Conversion uses no external converter, browser service, or customer-visible public URL. Vision inference consumes the same Workers AI quota. Blurry or ambiguous medicine details can still require human clarification.

## Concurrent edits

Settings writes carry a revision. If another admin saves first, reload the latest configuration before retrying; do not silently overwrite their changes. Unsaved provider keys must not be persisted to browser storage.
