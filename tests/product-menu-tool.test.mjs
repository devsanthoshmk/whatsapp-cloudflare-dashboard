import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { handleExecuteAITool } from '../src/handlers/ai-api.ts';
import { AIToolRegistry } from '../src/services/ai-tools.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { ensureDatabaseAndCatalog } from '../src/services/catalog-seed.ts';
import { OrderProcessor } from '../src/services/order-processor.ts';
import { OutboxService } from '../src/services/outbox.ts';
import { inferMenuActionFromMessages } from '../src/services/product-menu.ts';
import { parseWebhookAllEvents } from '../src/handlers/webhook.ts';

const customer = '919876543210';
const toolName = 'send_whatsapp_product_menu';
const menuQuestion = 'what are all the available products';
const enquiry = { intent: 'enquiry', items: [], issues: [] };
const conversation = (...texts) => texts.map((body, index) => ({
  id: `message-${index}`, direction: 'inbound', type: 'text', body
}));

function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of ['0001_initial_schema', '0002_ai_billing_and_vector_rag', '0003_order_automation', '0004_ai_providers']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  function prepare(sql, values = []) {
    // D1 accepts positional bindings for ?NNN; node:sqlite exposes them as named params.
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
  const env = {
    DB, AUTH_SECRET: 'test-only', AI_GATEWAY_API_KEY: 'test-key',
    YCLOUD_API_KEY: 'ycloud-key', YCLOUD_WHATSAPP_FROM: '+919100000000'
  };
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare(`INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'customer-demo', customer, customer, 'Demo customer', now, now + 3600, now, now
  );
  return { sqlite, env };
}

function seedInput(sqlite, id, body, type = 'text', raw = null, at = Math.floor(Date.now() / 1000)) {
  sqlite.prepare(`INSERT INTO messages
    (id, customer_wa_id, direction, type, body, raw_payload, created_at, status)
    VALUES (?, ?, 'inbound', ?, ?, ?, ?, 'received')`).run(id, customer, type, body, raw, at);
}

function ycloudReply(id, replyType, reply) {
  return {
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: { wamid: id, from: `+${customer}`, type: 'interactive', interactive: { type: replyType, [replyType]: reply } }
  };
}

function metaReply(id, replyType, reply) {
  return { entry: [{ changes: [{ value: {
    messages: [{ id, from: customer, type: 'interactive', interactive: { type: replyType, [replyType]: reply } }]
  } }] }] };
}

test('catalog backfills Siddha rows and leaves existing stock and price unchanged', async t => {
  const { sqlite, env } = setup(t);
  await ensureDatabaseAndCatalog(env.DB);
  sqlite.exec("DELETE FROM product_catalog WHERE sku LIKE 'SID-%'; UPDATE product_catalog SET unit_mrp = 277 WHERE sku = 'AYU-CLA-001'");
  const initialCount = sqlite.prepare('SELECT COUNT(*) AS n FROM product_catalog').get().n;
  assert.deepEqual(await ensureDatabaseAndCatalog(env.DB), { seeded: true, count: initialCount + 5 });
  assert.deepEqual(await ensureDatabaseAndCatalog(env.DB), { seeded: false, count: initialCount + 5 });
  assert.equal(sqlite.prepare("SELECT unit_mrp FROM product_catalog WHERE sku = 'AYU-CLA-001'").get().unit_mrp, 277);
  assert.equal(sqlite.prepare("SELECT hsn_code FROM product_catalog WHERE sku = 'SID-CLA-001'").get().hsn_code, '3004 90 13');
});

test('tool previews or enqueues a WhatsApp menu within its list and button limits', async t => {
  const { sqlite, env } = setup(t);
  const preview = await AIToolRegistry.execute(toolName, {}, env);
  assert.equal(preview.success, true, preview.error?.message);
  const [list, buttons] = preview.result.messages.map(message => message.interactive);
  assert.equal(list.type, 'list');
  assert.deepEqual(list.action.sections.map(section => section.title), ['Siddha Classics', 'Ayurveda Classics']);
  assert.equal(list.action.button.length <= 20, true);
  const rows = list.action.sections.flatMap(section => {
    assert.ok(section.title.length <= 24);
    return section.rows;
  });
  assert.equal(rows.length, 10);
  assert.equal(new Set(rows.map(row => row.id)).size, 10);
  assert.ok(rows.every(row => row.title.length <= 24 && row.description.length <= 72 && row.description.includes('₹')));
  for (const title of ['Kabasura Kudineer', 'Nilavembu Kudineer', 'Amukkara Chooranam', 'Thippili Rasayanam', 'Nellikai Legiyam', 'Triphala Churna', 'Brahmi Vati', 'Chyawanprash Awaleha']) {
    assert.ok(rows.some(row => row.title === title), title);
  }
  assert.match(list.body.text, /type any product name.*if it’s available/);
  assert.equal(buttons.type, 'button');
  assert.deepEqual(buttons.action.buttons.map(button => button.reply.title), ['Siddha Classics', 'Ayurveda Classics', 'Request a Product']);
  assert.ok(buttons.action.buttons.every(button => button.reply.title.length <= 20));
  assert.deepEqual(preview.result.outboxIds, []);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
  const app = new Hono();
  app.post('/api/ai/tools/execute', handleExecuteAITool);
  const response = await app.request('/api/ai/tools/execute', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: toolName, arguments: { customer_wa_id: `+${customer}`, enqueue: true } })
  }, env);
  assert.equal(response.status, 200);
  const queued = await response.json();
  assert.equal(queued.result.outboxIds.length, 2);
  assert.equal(queued.result.messages[0].to, customer);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE message_type = 'interactive'").get().n, 2);
  assert.equal((await AIToolRegistry.execute(toolName, { enqueue: true }, env)).success, false);
});

test('focused tool modes prompt for names and show only products available in the demo catalog', async t => {
  const { sqlite, env } = setup(t);
  const invoke = async args => {
    const result = await AIToolRegistry.execute(toolName, args, env);
    assert.equal(result.success, true, result.error?.message);
    return result.result.messages[0].interactive;
  };
  for (const [mode, title, total] of [['siddha', 'Siddha Classics', 5], ['ayurveda', 'Ayurveda Classics', 10]]) {
    const list = await invoke({ mode });
    assert.equal(list.action.sections.length, 1);
    assert.equal(list.action.sections[0].title, title);
    assert.equal(list.action.sections[0].rows.length, total);
  }
  assert.match((await invoke({ mode: 'custom_request' })).body.text, /Type the product name/);
  const available = await invoke({ mode: 'requested_product', product_name: 'Kabasura Kudineer' });
  assert.match(available.body.text, /Kabasura Kudineer Chooranam\n₹160 \/ 100g \(demo price\)/);
  assert.match(available.body.text, /reply with the product name and quantity/);
  assert.ok(available.action.buttons.some(button => button.reply.title === 'Browse Products'));
  sqlite.exec("UPDATE product_catalog SET stock_quantity = 0 WHERE sku = 'SID-CLA-001'");
  for (const product_name of ['Kabasura Kudineer', 'Unknown Product', '%']) {
    const unavailable = await invoke({ mode: 'requested_product', product_name });
    assert.match(unavailable.body.text, /isn’t available in our demo catalog/);
  }
  assert.equal((await AIToolRegistry.execute(toolName, { mode: 'requested_product' }, env)).success, false);
});

for (const type of ['gemini', 'openai']) {
  test(`${type} native function calls return real product menus and preserve JSON extraction`, async t => {
    const { sqlite, env } = setup(t);
    const provider = {
      id: type, type, model: 'mock-model', enabled: true, environmentKey: true,
      baseUrl: type === 'gemini' ? 'https://generativelanguage.googleapis.com' : 'https://api.openai.com'
    };
    sqlite.prepare('INSERT INTO ai_provider_settings (id, revision, providers_json) VALUES (1, 1, ?)').run(JSON.stringify([provider]));
    let calls = 0;
    const geminiCall = { functionCall: { name: toolName, args: { mode: 'full', enqueue: true, customer_wa_id: customer } }, thoughtSignature: 'signature' };
    const openAICall = { id: 'call_menu', type: 'function', function: { name: toolName, arguments: '{"mode":"full"}' } };
    const response = result => type === 'gemini'
      ? { candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }] }
      : { choices: [{ message: { content: JSON.stringify(result) } }] };
    const order = { intent: 'order', items: [{ rawName: 'Triphala', quantity: 2, sourceMessageIds: ['ask'] }], issues: [] };
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      assert.equal(init.redirect, 'error');
      const request = JSON.parse(init.body);
      calls++;
      if (calls === 1) {
        const declaration = type === 'gemini' ? request.tools[0].functionDeclarations[0] : request.tools[0].function;
        assert.equal(declaration.name, toolName);
        assert.equal(declaration.parameters.properties.enqueue, undefined);
        return Response.json(type === 'gemini'
          ? { candidates: [{ content: { role: 'model', parts: [geminiCall] } }] }
          : { choices: [{ message: { role: 'assistant', tool_calls: [openAICall] } }] });
      }
      if (calls === 2) {
        let result;
        if (type === 'gemini') {
          assert.deepEqual(request.contents.at(-2).parts, [geminiCall]);
          const reply = request.contents.at(-1).parts[0].functionResponse;
          assert.equal(reply.name, toolName);
          result = reply.response;
        } else {
          assert.deepEqual(request.messages.at(-2).tool_calls, [openAICall]);
          assert.equal(request.messages.at(-1).tool_call_id, 'call_menu');
          result = JSON.parse(request.messages.at(-1).content);
        }
        assert.equal(result.messages[0].type, 'list');
        return Response.json(response(enquiry));
      }
      return Response.json(response(order));
    });
    const input = body => ({ customerWaId: customer, messages: [{ id: 'ask', direction: 'inbound', type: 'text', body }] });
    const extracted = await AIGatewayService.extract(env, input(menuQuestion));
    assert.equal(extracted.menuMessages.length, 2);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0, 'model execution must not enqueue');
    assert.deepEqual(await AIGatewayService.extract(env, input('Order two Triphala')), order);
    assert.equal(calls, 3);
  });
}

test('parses YCloud and Meta list and button replies as text, with original ids and descriptions', () => {
  for (const envelope of [ycloudReply, metaReply]) {
    for (const type of ['button_reply', 'list_reply']) {
      const reply = { id: 'vydy:menu:siddha', title: 'Siddha Classics', ...(type === 'list_reply' ? { description: 'Classics' } : {}) };
      const raw = envelope(`message-${type}`, type, reply);
      const { messages } = parseWebhookAllEvents(raw);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].textBody, reply.title);
      assert.equal(messages[0].messageType, 'interactive');
      assert.equal(messages[0].media, null);
      assert.deepEqual(JSON.parse(messages[0].rawPayload), raw);
    }
  }
});

test('explicit menu questions get a menu when no model provider is available', async t => {
  const { env } = setup(t);
  delete env.AI_GATEWAY_API_KEY;
  const result = await AIGatewayService.extract(env, {
    customerWaId: customer,
    messages: [{ id: 'ask', direction: 'inbound', type: 'text', body: 'What products are available?' }]
  });
  assert.equal(result.intent, 'enquiry');
  assert.equal(result.requiresManualReview, undefined);
  assert.deepEqual(result.menuMessages.map(message => message.type), ['list', 'button']);
});

test('infers conversational browsing, tradition and named availability across messages', () => {
  for (const text of [
    'What else do you have? Now', 'What else do you have?', 'anything else?',
    'what do you sell?', 'What do you stock right now?', 'What is in stock?', 'options?',
    'anything for immunity?', 'Do you have anything for cough?', 'Please send me the menu'
  ]) {
    assert.deepEqual(inferMenuActionFromMessages(conversation(text)), { mode: 'full' }, text);
  }
  assert.deepEqual(inferMenuActionFromMessages(conversation('What else do you have?', 'Now')), { mode: 'full' });
  assert.deepEqual(inferMenuActionFromMessages(conversation('anything else?', 'do you have Ashwagandha?')),
    { mode: 'requested_product', product_name: 'Ashwagandha' });
  assert.deepEqual(inferMenuActionFromMessages(conversation('do you have Ashwagandha in stock?')),
    { mode: 'requested_product', product_name: 'Ashwagandha' });
  assert.deepEqual(inferMenuActionFromMessages(conversation('Siddha options')), { mode: 'siddha' });
  assert.deepEqual(inferMenuActionFromMessages(conversation('do you have Ayurvedic products?')), { mode: 'ayurveda' });
  for (const order of ['Now I need Rathakkuraivu, Narai half litre', '2 bottles Triphala Churna', 'Please send 2 bottles of Triphala']) {
    assert.equal(inferMenuActionFromMessages(conversation('What else do you have?', order)), undefined, order);
  }
  assert.equal(inferMenuActionFromMessages(conversation('What else do you have and please add Triphala')), undefined);
  assert.equal(inferMenuActionFromMessages(conversation('Hello there')), undefined);
});

test('Workers AI JSON uses menuAction when present and infers it from enquiries when omitted', async t => {
  const { env } = setup(t);
  delete env.AI_GATEWAY_API_KEY;
  let modelResult = { ...enquiry, menuAction: { mode: 'siddha' } };
  env.AI = { run: async (model, request) => {
    assert.equal(model, '@cf/google/gemma-4-26b-a4b-it');
    assert.match(request.messages[0].content, /"menuAction": \{"mode": "full"/);
    return { response: JSON.stringify(modelResult) };
  } };
  const extract = (...texts) => AIGatewayService.extract(env, { customerWaId: customer, messages: conversation(...texts) });
  assert.equal((await extract('Show me what is in the Siddha collection')).menuAction.mode, 'siddha');
  modelResult = { ...enquiry, menuAction: { mode: 'product' } };
  assert.equal((await extract('Hello')).menuAction.mode, 'full');
  modelResult = enquiry;
  assert.deepEqual((await extract('What else do you have?', 'Now')).menuMessages.map(item => item.type), ['list', 'button']);
  assert.match((await extract('do you have Ashwagandha?')).menuMessages[0].body.text, /Ashwagandhadi Lehyam/);
  const order = { intent: 'order', items: [
    { rawName: 'Rathakkuraivu', quantity: 1, sourceMessageIds: ['message-1'] },
    { rawName: 'Narai', quantity: 1, packSize: { value: 500, unit: 'ml' }, sourceMessageIds: ['message-1'] }
  ], issues: [] };
  modelResult = order;
  assert.deepEqual(await extract('Anything else?', 'Now I need Rathakkuraivu, Narai half litre'), order);
  modelResult = { ...order, items: [{ rawName: 'Triphala Churna', quantity: 2, unit: 'bottle', sourceMessageIds: ['message-0'] }] };
  assert.deepEqual(await extract('2 bottles Triphala Churna'), modelResult);
});

test('Gemini keeps a successful menu tool result when the follow-up is prose', async t => {
  const { env } = setup(t);
  let calls = 0;
  let workersCalls = 0;
  env.AI = { run: async () => {
    workersCalls++;
    return { response: JSON.stringify(enquiry) };
  } };
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++;
    if (calls === 1) {
      return Response.json({ candidates: [{ content: { parts: [{
        functionCall: { name: toolName, args: { mode: 'product' } }
      }] } }] });
    }
    const reply = JSON.parse(init.body).contents.at(-1).parts[0].functionResponse;
    assert.equal(reply.response.messages[0].type, 'list');
    return Response.json({ candidates: [{ content: { parts: [{ text: 'Here is the Vydy menu.' }] } }] });
  });
  const result = await AIGatewayService.extract(env, {
    customerWaId: customer, messages: conversation('Can I browse your range?')
  });
  assert.equal(calls, 2);
  assert.equal(workersCalls, 0);
  assert.equal(result.intent, 'enquiry');
  assert.deepEqual(result.menuAction, { mode: 'full' });
  assert.deepEqual(result.menuMessages.map(item => item.type), ['list', 'button']);
});

test('order processing queues shortcuts for general enquiries and infers menus for plain enquiry or other results', async t => {
  const { sqlite, env } = setup(t);
  let extraction = enquiry;
  t.mock.method(AIGatewayService, 'extract', async () => extraction);
  const process = async (id, body) => {
    seedInput(sqlite, id, body);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  assert.equal((await process('general', 'Can someone help me?')).status, 'enquiry_handled');
  const row = sqlite.prepare("SELECT * FROM outbox WHERE dedupe_key = 'out_enquiry_general'").get();
  assert.equal(row.message_type, 'interactive');
  const { interactive } = JSON.parse(row.payload_json);
  assert.equal(interactive.type, 'button');
  assert.match(interactive.body.text, /type any product name/);
  assert.deepEqual(interactive.action.buttons.map(button => button.reply.title),
    ['Siddha Classics', 'Ayurveda Classics', 'Request a Product']);
  assert.equal((await process('discovery', 'What else do you have? Now')).status, 'menu_handled');
  extraction = { ...enquiry, intent: 'other' };
  assert.equal((await process('other', 'what do you sell?')).status, 'menu_handled');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE message_type = 'interactive'").get().n, 5);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('menu question, taps and typed availability run through extraction, outbox and dispatch', async t => {
  const { sqlite, env } = setup(t);
  env.MOCK_OUTBOUND = 'true';
  let modelCalls = 0;
  env.AI = { run: async () => {
    modelCalls++;
    return { response: JSON.stringify({ ...enquiry, menuAction: { mode: 'full' } }) };
  } };
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 503 }));
  const process = (batch, id) => OrderProcessor.processBatch(env.DB, env, batch, customer, [id]);
  const entries = batch => sqlite.prepare('SELECT * FROM outbox WHERE dedupe_key LIKE ? ORDER BY dedupe_key').all(`${batch}_menu_%`);
  const initial = Math.floor(Date.now() / 1000) - 10;
  seedInput(sqlite, 'question', menuQuestion, 'text', null, initial);
  assert.equal((await process('batch_first', 'question')).status, 'menu_handled');
  assert.equal((await process('batch_first', 'question')).status, 'menu_handled');
  assert.equal(modelCalls, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE event_type = 'customer.product_menu_queued'").get().n, 1);
  const firstEntries = entries('batch_first');
  assert.deepEqual(firstEntries.map(row => row.dedupe_key), ['batch_first_menu_0', 'batch_first_menu_1']);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2, 'no generic consultation reply');
  const beforeMock = network.mock.callCount();
  assert.equal((await OutboxService.processPending(env.DB, env)).sent, 2);
  assert.equal(network.mock.callCount(), beforeMock);
  const sent = sqlite.prepare("SELECT * FROM messages WHERE id = ?").get(`mock_out_${firstEntries[0].id}`);
  assert.match(sent.body, /demo prices/);
  assert.equal(JSON.parse(sent.raw_payload).mock, true);

  const list = JSON.parse(firstEntries[0].payload_json).interactive;
  const navigation = JSON.parse(firstEntries[1].payload_json).interactive.action.buttons;
  for (const [batch, factory, replyType, reply] of [
    ['focused', ycloudReply, 'button_reply', navigation[0].reply],
    ['details', metaReply, 'list_reply', list.action.sections[0].rows[0]],
    ['custom', ycloudReply, 'button_reply', navigation[2].reply]
  ]) {
    const { messages: [message] } = parseWebhookAllEvents(factory(batch, replyType, reply));
    seedInput(sqlite, message.wamid, message.textBody, message.messageType, message.rawPayload, initial + 1);
    assert.equal((await process(batch, message.wamid)).status, 'menu_handled');
    assert.equal(entries(batch).length, 1);
  }
  assert.equal(modelCalls, 1, 'known tap IDs route without relying on model inference');
  assert.equal(JSON.parse(entries('focused')[0].payload_json).interactive.action.sections[0].title, 'Siddha Classics');
  assert.match(JSON.parse(entries('details')[0].payload_json).interactive.body.text, /Kabasura Kudineer Chooranam/);

  env.MOCK_OUTBOUND = 'false';
  let posted;
  network.mock.mockImplementation(async (url, init) => {
    assert.equal(url, 'https://api.ycloud.com/v2/whatsapp/messages/sendDirectly');
    posted = JSON.parse(init.body);
    return Response.json({ whatsappMessage: { id: 'ycloud-custom-message' } });
  });
  const custom = entries('custom')[0];
  assert.equal((await OutboxService.processById(env.DB, env, custom.id)).outcome, 'sent');
  assert.deepEqual(posted, {
    from: env.YCLOUD_WHATSAPP_FROM, to: `+${customer}`, type: 'interactive',
    externalId: custom.id, interactive: JSON.parse(custom.payload_json).interactive
  });
  const live = sqlite.prepare("SELECT * FROM messages WHERE id = 'ycloud-custom-message'").get();
  assert.equal(live.body, posted.interactive.body.text);
  assert.deepEqual(JSON.parse(live.raw_payload), posted);

  env.AI.run = async () => ({ response: JSON.stringify(enquiry) });
  network.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  seedInput(sqlite, 'typed', 'Thippili Rasayanam', 'text', null, initial + 12);
  assert.equal((await process('typed', 'typed')).status, 'menu_handled');
  assert.match(JSON.parse(entries('typed')[0].payload_json).interactive.body.text, /Thippili Rasayanam\n₹220/);
});
