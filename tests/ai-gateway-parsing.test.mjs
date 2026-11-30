import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanModelJson } from '../src/services/ai-gateway.ts';
import { ExtractionResultSchema, ExtractedItemSchema } from '../src/contracts/order.ts';

test('cleanModelJson: Strips leading and trailing markdown fences correctly', () => {
  const inputWithFence = '```json\n{"intent":"order","items":[{"rawName":"Triphala","quantity":2}]}\n```';
  const cleaned = cleanModelJson(inputWithFence);
  assert.equal(cleaned, '{"intent":"order","items":[{"rawName":"Triphala","quantity":2}]}');

  const inputWithTrailingOnly = '{"intent":"order","items":[{"rawName":"Ashwagandha","quantity":1}]}\n```';
  const cleanedTrailing = cleanModelJson(inputWithTrailingOnly);
  assert.equal(cleanedTrailing, '{"intent":"order","items":[{"rawName":"Ashwagandha","quantity":1}]}');
});

test('ExtractionResultSchema: Validates order, enquiry, and other intents strictly', () => {
  // Order intent with items including required estimatedUnitPricePaise
  const validOrder = {
    intent: 'order',
    items: [
      { rawName: 'Triphala Churna', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: ['msg_1'] }
    ],
    issues: []
  };
  const parsedOrder = ExtractionResultSchema.parse(validOrder);
  assert.equal(parsedOrder.intent, 'order');
  assert.equal(parsedOrder.items.length, 1);

  // Enquiry intent without items
  const validEnquiry = {
    intent: 'enquiry',
    items: [],
    issues: [],
    replySuggestion: 'Triphala is ₹120 per 100g pack.'
  };
  const parsedEnquiry = ExtractionResultSchema.parse(validEnquiry);
  assert.equal(parsedEnquiry.intent, 'enquiry');
  assert.equal(parsedEnquiry.items.length, 0);

  // Invalid intent throws Zod error
  assert.throws(() => {
    ExtractionResultSchema.parse({ intent: 'invalid_intent' });
  });
});

test('ExtractedItemSchema: Accepts estimatedUnitPricePaise bounded 1..100000000', () => {
  // Valid bounds
  const item = ExtractedItemSchema.parse({
    rawName: 'Dolo 650',
    quantity: 1,
    estimatedUnitPricePaise: 65,
    sourceMessageIds: ['msg_x']
  });
  assert.equal(item.estimatedUnitPricePaise, 65);

  // Upper bound valid
  const itemHigh = ExtractedItemSchema.parse({
    rawName: 'Gold Tablet',
    estimatedUnitPricePaise: 100000000,
    sourceMessageIds: []
  });
  assert.equal(itemHigh.estimatedUnitPricePaise, 100000000);

  // 0 is invalid (min 1)
  assert.throws(() => {
    ExtractedItemSchema.parse({ rawName: 'X', estimatedUnitPricePaise: 0, sourceMessageIds: [] });
  });

  // Exceeds max
  assert.throws(() => {
    ExtractedItemSchema.parse({ rawName: 'X', estimatedUnitPricePaise: 100000001, sourceMessageIds: [] });
  });

  // Non-integer (float) is invalid
  assert.throws(() => {
    ExtractedItemSchema.parse({ rawName: 'X', estimatedUnitPricePaise: 1.5, sourceMessageIds: [] });
  });
});

test('ExtractedItemSchema: productIdentityUnknown accepted as boolean, defaults to absent', () => {
  const withFlag = ExtractedItemSchema.parse({
    rawName: 'scrawled text',
    quantity: 1,
    estimatedUnitPricePaise: 500,
    productIdentityUnknown: true,
    sourceMessageIds: ['msg_y']
  });
  assert.equal(withFlag.productIdentityUnknown, true);

  // Without flag: field is absent/undefined, schema does not reject
  const withoutFlag = ExtractedItemSchema.parse({
    rawName: 'Dolo 650',
    quantity: 1,
    estimatedUnitPricePaise: 65,
    sourceMessageIds: ['msg_z']
  });
  assert.equal(withoutFlag.productIdentityUnknown, undefined);
});

test('ExtractionResultSchema: estimatedUnitPricePaise NaN / Infinity / negative rejected', () => {
  assert.throws(() => {
    ExtractionResultSchema.parse({
      intent: 'order',
      items: [{ rawName: 'X', estimatedUnitPricePaise: NaN, sourceMessageIds: [] }],
      issues: []
    });
  }, 'NaN should be rejected');

  assert.throws(() => {
    ExtractionResultSchema.parse({
      intent: 'order',
      items: [{ rawName: 'X', estimatedUnitPricePaise: Infinity, sourceMessageIds: [] }],
      issues: []
    });
  }, 'Infinity should be rejected');

  assert.throws(() => {
    ExtractionResultSchema.parse({
      intent: 'order',
      items: [{ rawName: 'X', estimatedUnitPricePaise: -1, sourceMessageIds: [] }],
      issues: []
    });
  }, 'Negative price should be rejected');
});
