import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AIToolRegistry } from '../src/services/ai-tools.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { addMenuIntro, buildProductMenu, loadProductFlowOptions } from '../src/services/product-menu.ts';

const customer = '919876543210';

function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of ['0001_initial_schema', '0002_ai_billing_and_vector_rag', '0003_order_automation', '0004_ai_providers']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  function prepare(sql, values = []) {
    const bindings = /\?\d/.test(sql) ? [Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value]))] : values;
    return {
      bind: (...args) => prepare(sql, args),
      first: async () => sqlite.prepare(sql).get(...bindings) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...bindings) }),
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...bindings).changes) } })
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = await Promise.all(statements.map(statement => statement.run()));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'customer-demo', customer, customer, 'Demo customer', now, now + 3600, now, now
  );
  const env = {
    DB,
    AUTH_SECRET: 'test-only',
    AI_GATEWAY_API_KEY: 'test-key',
    YCLOUD_API_KEY: 'ycloud-key',
    YCLOUD_WHATSAPP_FROM: '+919100000000'
  };
  return { sqlite, env };
}

test('full menu omits flow without WHATSAPP_PRODUCT_FLOW_ID and sends one list message stating selection adds to order', async t => {
  const { env } = setup(t);
  for (const flowConfig of [undefined, {}, { WHATSAPP_PRODUCT_FLOW_ID: '   ' }]) {
    const messages = await buildProductMenu(env.DB, { mode: 'full' }, flowConfig);
    assert.deepEqual(messages.map(m => m.type), ['list']);
    assert.match(messages[0].body.text, /featured Siddha & Ayurveda products/i);
    assert.match(messages[0].body.text, /add it to your selection/i);
    assert.doesNotMatch(messages[0].body.text, /full range/i);
  }
});

test('full menu sends one crisp Flow CTA message when WHATSAPP_PRODUCT_FLOW_ID is set', async t => {
  const { sqlite, env } = setup(t);
  const flowEnv = { ...env, WHATSAPP_PRODUCT_FLOW_ID: '1234567890' };
  const messages = await buildProductMenu(env.DB, { mode: 'full' }, flowEnv);
  assert.deepEqual(messages.map(m => m.type), ['flow']);

  const [flow] = messages;
  assert.equal(flow.action.name, 'flow');
  assert.equal(flow.action.parameters.flow_message_version, '3');
  assert.equal(flow.action.parameters.flow_id, '1234567890');
  assert.equal(flow.action.parameters.mode, 'published');
  assert.equal(flow.action.parameters.flow_action, 'navigate');
  assert.ok(flow.action.parameters.flow_cta.length > 0 && flow.action.parameters.flow_cta.length <= 20);
  assert.ok(flow.action.parameters.flow_token);
  assert.equal(flow.action.parameters.flow_action_payload.screen, 'PRODUCT_SELECT');

  const { siddha_options, ayurveda_options } = flow.action.parameters.flow_action_payload.data;
  assert.equal(siddha_options.length, 5);
  assert.equal(ayurveda_options.length, 16);
  for (const option of [...siddha_options, ...ayurveda_options]) {
    assert.equal(typeof option.id, 'string');
    assert.equal(typeof option.title, 'string');
    assert.ok(option.title.length > 0 && option.title.length <= 30, option.title);
  }
  assert.ok(siddha_options.some(option => option.id === 'SID-CLA-001'));
  assert.ok(ayurveda_options.some(option => option.id === 'AYU-CLA-006'));
  assert.doesNotMatch(flow.footer.text, /list menu below/i);

  const withIntro = addMenuIntro(messages, 'Happy to show you around!');
  assert.match(withIntro[0].body.text, /^Happy to show you around!/);

  const draftMessages = await buildProductMenu(env.DB, { mode: 'full' }, {
    WHATSAPP_PRODUCT_FLOW_ID: ' 98765 ',
    WHATSAPP_PRODUCT_FLOW_MODE: ' Draft '
  });
  assert.equal(draftMessages[0].action.parameters.flow_id, '98765');
  assert.equal(draftMessages[0].action.parameters.mode, 'draft');

  // Out-of-stock / inactive items are excluded from flow navigation options.
  sqlite.exec("UPDATE product_catalog SET stock_quantity = 0 WHERE sku = 'SID-CLA-001'");
  sqlite.exec("UPDATE product_catalog SET is_active = 0 WHERE sku = 'AYU-CLA-001'");
  const filtered = await loadProductFlowOptions(env.DB);
  assert.equal(filtered.siddha_options.some(option => option.id === 'SID-CLA-001'), false);
  assert.equal(filtered.ayurveda_options.some(option => option.id === 'AYU-CLA-001'), false);
});

test('focused menu modes keep list/button responses without flow even when WHATSAPP_PRODUCT_FLOW_ID is set', async t => {
  const { env } = setup(t);
  const flowConfig = { WHATSAPP_PRODUCT_FLOW_ID: '1234567890', WHATSAPP_PRODUCT_FLOW_MODE: 'draft' };

  for (const mode of ['siddha', 'ayurveda']) {
    const messages = await buildProductMenu(env.DB, { mode }, flowConfig);
    assert.deepEqual(messages.map(m => m.type), ['list']);
    assert.match(messages[0].body.text, /add it to your selection/i);
  }
  assert.deepEqual((await buildProductMenu(env.DB, { mode: 'custom_request' }, flowConfig)).map(m => m.type), ['button']);
  assert.deepEqual((await buildProductMenu(env.DB, { mode: 'requested_product', product_name: 'Triphala' }, flowConfig)).map(m => m.type), ['button']);
});

test('ai-tools and ai-gateway pass env flow config into buildProductMenu', async t => {
  const { sqlite, env } = setup(t);
  const flowEnv = { ...env, WHATSAPP_PRODUCT_FLOW_ID: 'flow_live_123', WHATSAPP_PRODUCT_FLOW_MODE: 'draft' };

  const toolResult = await AIToolRegistry.execute('send_whatsapp_product_menu', {
    mode: 'full',
    customer_wa_id: `+${customer}`,
    enqueue: true
  }, flowEnv);
  assert.equal(toolResult.success, true, toolResult.error?.message);
  assert.deepEqual(toolResult.result.messages.map(m => m.interactive.type), ['flow']);
  assert.equal(toolResult.result.messages[0].interactive.action.parameters.flow_id, 'flow_live_123');
  assert.equal(toolResult.result.messages[0].interactive.action.parameters.mode, 'draft');
  assert.equal(toolResult.result.outboxIds.length, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  delete flowEnv.AI_GATEWAY_API_KEY;
  flowEnv.AI = {
    run: async () => ({
      response: JSON.stringify({
        intent: 'enquiry',
        items: [],
        issues: [],
        replyText: 'Here is our product menu.',
        menuAction: { mode: 'full' }
      })
    })
  };
  const extracted = await AIGatewayService.extract(flowEnv, {
    customerWaId: customer,
    messages: [{ id: 'ask-menu', direction: 'inbound', type: 'text', body: 'What products are available?' }]
  });
  assert.equal(extracted.intent, 'enquiry');
  assert.deepEqual(extracted.menuMessages.map(m => m.type), ['flow']);
  assert.equal(extracted.menuMessages[0].action.parameters.flow_id, 'flow_live_123');
  assert.equal(extracted.menuMessages[0].action.parameters.mode, 'draft');
  assert.match(extracted.menuMessages[0].body.text, /^Here is our product menu\./);
});
