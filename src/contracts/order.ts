import { z } from 'zod';

export const InboundEnvelopeSchema = z.object({
  provider: z.enum(['meta', 'ycloud']),
  providerMessageId: z.string().min(1),
  customerWaId: z.string().min(1),
  customerName: z.string().nullable().optional(),
  receivedAt: z.number().int(),
  sourceTimestamp: z.number().int(),
  type: z.string().min(1),
  text: z.string().nullable().optional(),
  media: z.object({
    providerMediaId: z.string().optional(),
    url: z.string().optional(),
    mime: z.string().optional(),
    r2Key: z.string().optional(),
    filename: z.string().optional(),
    size: z.number().optional()
  }).nullable().optional(),
  isAdReferral: z.boolean().default(false),
  rawPayload: z.string().optional()
});

export type InboundEnvelope = z.infer<typeof InboundEnvelopeSchema>;

export const ExtractedItemSchema = z.object({
  rawName: z.string().min(1),
  quantity: z.number().int().min(1).max(10000).optional(),
  unit: z.string().optional(),
  // Size of ONE billable bottle/pack/bulk portion, never a count multiplier.
  packSize: z.object({
    value: z.number().finite().positive(),
    unit: z.enum(['ml', 'l', 'g', 'kg'])
  }).strict().optional(),
  // Matches the billable unit; optional only for legacy extraction compatibility.
  priceBasis: z.string().trim().min(1).optional(),
  strength: z.string().trim().min(1).optional(),
  /**
   * AI-estimated retail price in paise for ONE unit of the product as the customer described it
   * (e.g. one 500ml bottle, one bulk portion, or one tablet, not one strip).
   * priceBasis identifies that billable unit. Bounded integer 1..100000000. Required for order items;
   * catalog-validation prioritizes a valid AI per-requested-unit demo estimate for all products.
   */
  estimatedUnitPricePaise: z.number().int().min(1).max(100000000).optional(),
  /**
   * Set true ONLY when the product name is genuinely unreadable/unidentifiable (e.g. illegible
   * handwriting). Must NOT be set for products whose name is clear but price or category is uncertain.
   */
  productIdentityUnknown: z.boolean().optional(),
  sourceMessageIds: z.array(z.string()).default([]),
  evidence: z.string().optional(),
  clarificationNeeded: z.string().optional()
});

export type ExtractedItem = z.infer<typeof ExtractedItemSchema>;

const CanonicalMenuActionSchema = z.object({
  mode: z.enum(['full', 'siddha', 'ayurveda', 'custom_request', 'requested_product']).default('full'),
  product_name: z.string().trim().min(1).max(160).optional()
}).refine(action => action.mode !== 'requested_product' || Boolean(action.product_name), {
  message: 'product_name is required for requested_product'
});

export const MenuActionSchema = z.preprocess(input => {
  if (!input || typeof input !== 'object' || !('mode' in input) || input.mode !== 'product') return input;
  const name = 'product_name' in input ? input.product_name : undefined;
  return typeof name === 'string' && name.trim()
    ? { mode: 'requested_product', product_name: name }
    : { mode: 'full' };
}, CanonicalMenuActionSchema);

export type MenuAction = z.infer<typeof MenuActionSchema>;

export const ExtractionResultSchema = z.object({
  intent: z.enum(['order', 'enquiry', 'other']),
  items: z.array(ExtractedItemSchema).default([]),
  issues: z.array(z.string()).default([]),
  confidenceSummary: z.string().optional(),
  replySuggestion: z.string().optional(),
  replyText: z.string().trim().max(600).optional().catch(undefined),
  replyClosing: z.string().trim().max(240).optional().catch(undefined),
  symptomDetected: z.boolean().optional(),
  productQuery: z.string().trim().min(1).max(120).optional().catch(undefined),
  menuAction: MenuActionSchema.optional()
});

export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

export const ValidatedOrderItemSchema = z.object({
  id: z.string().optional(),
  sku: z.string().optional(),
  name: z.string().min(1),
  rawInputName: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPricePaise: z.number().int().nonnegative(),
  taxPaise: z.number().int().nonnegative(),
  totalPaise: z.number().int().nonnegative(),
  /**
   * catalog: price from verified product_catalog seed.
   * demo_estimate: price from AI estimatedUnitPricePaise (unknown product, demo only).
   * demo_fallback: AI did not return a valid price; env DEMO_FALLBACK_PRICE_PAISE used instead.
   */
  priceSource: z.enum(['catalog', 'demo_estimate', 'demo_fallback']),
  hsnCode: z.string().optional(),
  gstRate: z.number().min(0).max(1),
  clarificationPrompt: z.string().optional()
});

export type ValidatedOrderItem = z.infer<typeof ValidatedOrderItemSchema>;

export const OrderSnapshotSchema = z.object({
  id: z.string(),
  customerWaId: z.string(),
  batchKey: z.string(),
  status: z.enum([
    'received',
    'processing',
    'clarification_needed',
    'quoted',
    'completed',
    'cancelled',
    'failed',
    'review_required'
  ]),
  revision: z.number().int().default(1),
  demoFlag: z.boolean().default(true),
  billToken: z.string().optional(),
  items: z.array(ValidatedOrderItemSchema),
  subtotalPaise: z.number().int().nonnegative(),
  taxPaise: z.number().int().nonnegative(),
  discountPaise: z.number().int().nonnegative(),
  shippingPaise: z.number().int().nonnegative(),
  totalPaise: z.number().int().nonnegative(),
  currency: z.literal('INR').default('INR'),
  notes: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int()
});

export type OrderSnapshot = z.infer<typeof OrderSnapshotSchema>;

export const PrivateBillSnapshotSchema = z.object({
  orderId: z.string(),
  invoiceNumber: z.string(),
  customerWaId: z.string(),
  customerName: z.string().nullable().optional(),
  status: z.string(),
  items: z.array(ValidatedOrderItemSchema),
  subtotalPaise: z.number().int(),
  taxPaise: z.number().int(),
  discountPaise: z.number().int(),
  shippingPaise: z.number().int(),
  totalPaise: z.number().int(),
  currency: z.string().default('INR'),
  generatedAt: z.number().int(),
  expiresAt: z.number().int(),
  disclaimer: z.string()
});

export type PrivateBillSnapshot = z.infer<typeof PrivateBillSnapshotSchema>;

export const AdminEventSchema = z.object({
  id: z.number().int().optional(),
  cursorId: z.string(),
  eventType: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  customerWaId: z.string().nullable().optional(),
  details: z.record(z.string(), z.any()).optional(),
  createdAt: z.number().int()
});

export type AdminEvent = z.infer<typeof AdminEventSchema>;

export const AutomationStatusSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  gatewayBaseUrl: z.string(),
  model: z.string(),
  paused: z.boolean(),
  mockOutbound: z.boolean(),
  defaultDemoPriceInr: z.number()
});

export type AutomationStatus = z.infer<typeof AutomationStatusSchema>;
