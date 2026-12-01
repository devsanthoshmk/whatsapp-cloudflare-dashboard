import test from 'node:test';
import assert from 'node:assert/strict';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { ExtractedItemSchema } from '../src/contracts/order.ts';
const DB = { prepare: () => ({ first: async () => null }) };
const env = { DB, AI_GATEWAY_API_KEY: 'test-key', AI_GATEWAY_BASE_URL: 'https://pack-test.trycloudflare.com' };

test('pack metadata is retained and legacy items remain valid', () => {
  const item = { rawName: 'Narai', quantity: 1, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle', estimatedUnitPricePaise: 30000 };
  assert.deepEqual(ExtractedItemSchema.parse(item).packSize, item.packSize);
  assert.equal(ExtractedItemSchema.parse(item).priceBasis, 'bottle');
  assert.equal(ExtractedItemSchema.parse({ rawName: 'Legacy' }).priceBasis, undefined);
  assert.equal(ExtractedItemSchema.parse({ rawName: 'Dolo', strength: '650mg' }).strength, '650mg');
});

test('quantity is bounded billable integer; malformed pack metadata fails, not stripped', () => {
  for (const quantity of [0, -1, 0.5, 10001, Infinity, NaN, '1']) {
    assert.equal(ExtractedItemSchema.safeParse({ rawName: 'X', quantity }).success, false);
  }
  for (const quantity of [1, 500, 10000]) {
    assert.equal(ExtractedItemSchema.safeParse({ rawName: 'X', quantity }).success, true);
  }
  for (const packSize of [{ value: 0, unit: 'ml' }, { value: -1, unit: 'g' }, { value: Infinity, unit: 'ml' }, { value: NaN, unit: 'ml' }, { value: '500', unit: 'ml' }, { value: 500, unit: 'tablet' }, { value: 500 }, { unit: 'ml' }, null, { value: 500, unit: 'ml', typo: 1 }]) {
    assert.equal(ExtractedItemSchema.safeParse({ rawName: 'X', packSize }).success, false);
  }
  for (const unit of ['ml', 'l', 'g', 'kg']) {
    assert.equal(ExtractedItemSchema.safeParse({ rawName: 'X', packSize: { value: 0.5, unit } }).success, true);
  }
  for (const priceBasis of ['', ' ', 1, null]) {
    assert.equal(ExtractedItemSchema.safeParse({ rawName: 'X', priceBasis }).success, false);
  }
});

test('real adapter requests pack-aware contract and preserves mocked model outputs', async () => {
  const originalFetch = globalThis.fetch;
  const outputs = [
    { rawName: 'Narai', quantity: 1, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle', estimatedUnitPricePaise: 30000 },
    { rawName: 'Narai', quantity: 2, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle', estimatedUnitPricePaise: 30000 },
    { rawName: 'Narai', quantity: 1, unit: 'bottle', packSize: { value: 1, unit: 'l' }, priceBasis: 'bottle', estimatedUnitPricePaise: 60000 },
    { rawName: 'Narai', quantity: 1, unit: 'portion', packSize: { value: 500, unit: 'ml' }, priceBasis: 'portion', estimatedUnitPricePaise: 30000 },
    { rawName: 'Dolo 650mg', quantity: 500, unit: 'tablet', strength: '650mg', priceBasis: 'tablet', estimatedUnitPricePaise: 200 }
  ];
  try {
    for (const item of outputs) {
      globalThis.fetch = async (_url, init) => {
        const prompt = JSON.parse(init.body).systemInstruction.parts[0].text;
        for (const required of ['BILLABLE COUNT', 'priceBasis is REQUIRED', 'packSize', '650mg', '500 tablets', 'loose/bulk 500ml', 'latest explicit quantity, pack size, and strength', 'Do NOT restrict extraction', 'Never claim accurate, verified, or current market pricing']) {
          assert.ok(prompt.includes(required), required);
        }
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ intent: 'order', items: [item] }) }] } }] });
      };
      const result = await AIGatewayService.extract(env, { customerWaId: 'test', messages: [{ id: 'm1', body: 'Now I need Rathakkuraivu, Narai half litre', direction: 'inbound' }] });
      assert.equal(result.requiresManualReview, undefined);
      assert.deepEqual(result.items[0], { ...item, sourceMessageIds: [] });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('real adapter routes malformed pack or quantity model output to manual review', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const invalid of [{ quantity: 0.5 }, { quantity: 10001 }, { packSize: { value: 500, unit: 'cc' } }, { packSize: { value: -500, unit: 'ml' } }]) {
      globalThis.fetch = async () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'order', items: [{ rawName: 'Narai', ...invalid }] }) }] } }] });
      const result = await AIGatewayService.extract(env, { customerWaId: 'test', messages: [] });
      assert.equal(result.requiresManualReview, true);
      assert.deepEqual(result.items, []);
      assert.equal(result.issues[0], 'INVALID_OUTPUT');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
