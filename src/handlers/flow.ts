import type { Context } from 'hono';
import type { Env } from '../types.ts';
import { loadProductFlowOptions, type FlowProductOption } from '../services/product-menu.ts';
import { hmacSha256Hex, timingSafeEqual } from './webhook.ts';

export const FLOW_DATA_API_VERSION = '3.0';
export const FLOW_INITIAL_SCREEN = 'PRODUCT_SELECT';
export const FLOW_SUCCESS_SCREEN = 'SUCCESS';

const MAX_SUBMITTED_ITEMS = 20;
const MAX_SKU_CHARS = 160;
const MAX_TEXT_CHARS = 500;

export type FlowOption = FlowProductOption;

export interface ProductFlowNavigateData {
  siddha_options: FlowOption[];
  ayurveda_options: FlowOption[];
  error_message: string;
  has_error: boolean;
}

export interface ProductFlowNavigatePayload {
  screen: typeof FLOW_INITIAL_SCREEN;
  data: ProductFlowNavigateData;
}

export interface FlowSubmissionParams {
  flow_token?: string;
  siddha_items: string[];
  ayurveda_items: string[];
  selected_products?: string[];
  extra_request: string;
  quantities: string;
  notes: string;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (value == null || value === '') return [];
  if (!Array.isArray(value) || value.length > MAX_SUBMITTED_ITEMS) return;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_SKU_CHARS) return;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeText(value: unknown): string | undefined {
  if (value == null) return '';
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed) return '';
  return Array.from(trimmed).length <= MAX_TEXT_CHARS ? trimmed : undefined;
}

export { loadProductFlowOptions as loadActiveCatalogFlowOptions };

/**
 * Build the outbound WhatsApp Flow `navigate` action payload (`flow_action_payload`).
 */
export async function buildFlowNavigatePayload(db: D1Database): Promise<ProductFlowNavigatePayload> {
  const data = await loadProductFlowOptions(db);
  return {
    screen: FLOW_INITIAL_SCREEN,
    data
  };
}

async function verifyOptionalMetaSignature(rawBody: string, headers: Headers, env: Env): Promise<{ valid: boolean; reason?: string }> {
  const sigHeader = headers.get('X-Hub-Signature-256') || headers.get('x-hub-signature-256');
  const secret = env.META_APP_SECRET || env.WEBHOOK_APP_SECRET;
  if (!sigHeader) {
    return { valid: true };
  }

  if (!secret) {
    return { valid: false, reason: 'META_APP_SECRET is not configured on server' };
  }

  if (!sigHeader.startsWith('sha256=')) {
    return { valid: false, reason: 'Malformed X-Hub-Signature-256 format' };
  }

  const provided = sigHeader.slice(7).trim().toLowerCase();
  const expected = (await hmacSha256Hex(secret, rawBody)).toLowerCase();
  if (!timingSafeEqual(provided, expected)) {
    return { valid: false, reason: 'Meta signature mismatch' };
  }

  return { valid: true };
}

/**
 * Handle WhatsApp Flows Data Exchange endpoint (plain JSON mode).
 * Supports Data API v3.0 actions: ping, INIT, BACK, and data_exchange -> SUCCESS.
 */
export async function handleFlowEndpoint(c: Context<{ Bindings: Env }>) {
  if (!c.env?.DB) {
    return c.json({ error: 'DB_UNAVAILABLE', message: 'Database binding is not configured' }, 500);
  }

  const rawBody = await c.req.text();
  if (rawBody.length > 32768) return c.json({ error: 'PAYLOAD_TOO_LARGE' }, 413);
  const sigCheck = await verifyOptionalMetaSignature(rawBody, c.req.raw.headers, c.env);
  if (!sigCheck.valid) {
    return c.json({ error: 'UNAUTHORIZED', message: sigCheck.reason || 'Invalid signature' }, 401);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'INVALID_JSON', message: 'Request body must be valid JSON' }, 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return c.json({ error: 'INVALID_PAYLOAD', message: 'Flow payload must be a JSON object' }, 400);
  }

  if (typeof parsed.encrypted_flow_data === 'string' && !parsed.action) {
    return c.json(
      { error: 'UNSUPPORTED_ENCRYPTED_FLOW', message: 'Plain JSON Flow data exchange payload expected' },
      400
    );
  }

  const requestBody = !parsed.action && parsed.data_exchange && typeof parsed.data_exchange === 'object'
    ? parsed.data_exchange
    : parsed;

  const action = typeof requestBody.action === 'string' ? requestBody.action.trim() : '';
  const screen = typeof requestBody.screen === 'string' ? requestBody.screen.trim() : '';
  const data = requestBody.data && typeof requestBody.data === 'object' && !Array.isArray(requestBody.data)
    ? requestBody.data
    : {};
  const flowToken = typeof requestBody.flow_token === 'string'
    ? requestBody.flow_token
    : (requestBody.flow_token != null ? String(requestBody.flow_token) : undefined);

  if (action === 'ping') {
    return c.json({
      version: FLOW_DATA_API_VERSION,
      data: { status: 'active' }
    }, 200);
  }

  if (action === 'INIT' || action === 'BACK') {
    const catalogData = await loadProductFlowOptions(c.env.DB);
    return c.json({
      version: FLOW_DATA_API_VERSION,
      screen: FLOW_INITIAL_SCREEN,
      data: catalogData
    }, 200);
  }

  if (action === 'data_exchange') {
    if (screen && screen !== FLOW_INITIAL_SCREEN) {
      return c.json({ error: 'UNKNOWN_SCREEN', message: `Unsupported Flow screen '${screen}'` }, 400);
    }

    const siddha_items = normalizeStringArray(data.siddha_items);
    const ayurveda_items = normalizeStringArray(data.ayurveda_items);
    const selected_products = normalizeStringArray(data.selected_products);
    const extra_request = normalizeText(data.extra_request);
    const quantities = normalizeText(data.quantities);
    const notes = normalizeText(data.notes);

    const selectionCount = new Set([...(siddha_items ?? []), ...(ayurveda_items ?? []), ...(selected_products ?? [])]).size;
    const invalid = !siddha_items || !ayurveda_items || !selected_products ||
      extra_request === undefined || quantities === undefined || notes === undefined || selectionCount > 30;
    if (invalid || (!selectionCount && !extra_request)) {
      const catalogData = await loadProductFlowOptions(c.env.DB);
      return c.json({
        version: FLOW_DATA_API_VERSION,
        screen: FLOW_INITIAL_SCREEN,
        data: {
          ...catalogData,
          has_error: true,
          error_message: invalid
            ? 'Please check the selection and submit no more than 30 items.'
            : 'Please select at least one product or enter a product request.'
        }
      }, 200);
    }

    const params: FlowSubmissionParams = {
      ...(flowToken !== undefined ? { flow_token: flowToken } : {}),
      siddha_items,
      ayurveda_items,
      ...(selected_products.length > 0 ? { selected_products } : {}),
      extra_request,
      quantities,
      notes
    };

    return c.json({
      version: FLOW_DATA_API_VERSION,
      screen: FLOW_SUCCESS_SCREEN,
      data: {
        extension_message_response: {
          params
        }
      }
    }, 200);
  }

  return c.json({ error: 'UNSUPPORTED_ACTION', message: `Unsupported Flow action '${action || 'missing'}'` }, 400);
}
