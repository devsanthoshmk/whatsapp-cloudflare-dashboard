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
import { classifyConversationalBatch, inferMenuActionFromMessages, normalizeOrderText, orderQuantitiesInReply, PRODUCT_NAME_PROMPT, splitOrderNegationClauses } from '../src/services/product-menu.ts';
import { hasReliefCue, safeReplyText } from '../src/services/customer-reply.ts';
import { handleWebhookPost, parseWebhookAllEvents } from '../src/handlers/webhook.ts';

test('an omitted item remains unresolved on follow-up until confirmed or explicitly removed', async t => {
  const { sqlite, env } = setup(t);
  t.mock.method(AIGatewayService, 'extract', async (_env, input) => {
    const [source] = input.messages;
    const items = [{ rawName: 'Dolo', quantity: 2, estimatedUnitPricePaise: 10000, sourceMessageIds: [source.id] }];
    if (source.id === 'confirm-both') items.push({
      rawName: 'Aloe', quantity: 3, estimatedUnitPricePaise: 10000, sourceMessageIds: [source.id]
    });
    return { intent: 'order', items, issues: [] };
  });
  const run = (key, text) => {
    seedInput(sqlite, key, text);
    return OrderProcessor.processBatch(env.DB, env, key, customer, [key]);
  };
  const first = await run('initial', 'Send 2 Dolo and 3 Aloe');
  assert.equal(first.status, 'clarification_needed');
  assert.match(sqlite.prepare('SELECT notes FROM orders WHERE id = ?').get(first.orderId).notes, /"3 Aloe"/);
  const followUp = await run('dolo-only', 'Send 2 Dolo');
  assert.deepEqual(followUp, { ...first, outboxIds: [
    sqlite.prepare("SELECT id FROM outbox WHERE dedupe_key = 'out_clarification_dolo-only'").get().id
  ] });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'placed'").get().n, 0);
  assert.match(sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_clarification_dolo-only'").get().payload_json, /3 Aloe/);

  const confirmed = await run('confirm-both', 'Send 2 Dolo and 3 Aloe');
  assert.equal(confirmed.status, 'placed');
  assert.equal(confirmed.orderId, first.orderId);
  assert.deepEqual(sqlite.prepare('SELECT raw_input_name FROM order_items WHERE order_id = ? ORDER BY raw_input_name')
    .all(first.orderId).map(item => item.raw_input_name), ['Aloe', 'Dolo']);

  const second = await run('start-again', 'Send 2 Dolo and 3 Aloe');
  assert.equal(second.status, 'clarification_needed');
  const remove = await run('remove-aloe', 'Cancel Aloe');
  assert.equal(remove.status, 'clarification_needed');
  assert.doesNotMatch(sqlite.prepare('SELECT notes FROM orders WHERE id = ?').get(second.orderId).notes, /Aloe/);
  assert.equal((await run('confirm-dolo', 'Send 2 Dolo')).status, 'placed');
});

test('currency, clinician titles, product forms and cancellation lead-ins classify independently', () => {
  for (const [text, kind] of [
    ['150 rupees please', 'unclassified'],
    ['I paid 150 rupees', 'unclassified'],
    ['150 paise please', 'unclassified'],
    ['150.50 rupees please', 'unclassified'],
    ['2 please', 'unclassified'],
    ['2 thanks', 'unclassified'],
    ['2 ok', 'unclassified'],
    ['2 yes', 'unclassified'],
    ['2 triphala', 'purchase'],
    ['2 packs please', 'purchase'],
    ['Dr. said 2 tablets', 'symptom'],
    ['Dr. advised 2 tablets', 'symptom'],
    ['Cold and Cough Syrup', 'unclassified'],
    ['Cold and cough', 'symptom'],
    ['I have cold and cough, need syrup', 'symptom'],
    ['Suffering from cold and cough, need syrup', 'symptom'],
    ["Wait. Don't send Triphala", 'negated_order']
  ]) {
    assert.equal(classifyConversationalBatch(conversation(text)).kind, kind, text);
  }
  assert.equal(normalizeOrderText('Dr. said Rs. 100,00,000'), 'Dr said Rs 10000000');
  assert.deepEqual(orderQuantitiesInReply('150.50 rupees please'), []);
  for (const unit of ['mg', 'mcg', 'g', 'kg', 'ml', 'l', 'iu']) {
    assert.deepEqual(orderQuantitiesInReply(`500 ${unit}`), []);
    assert.deepEqual(orderQuantitiesInReply(`send 2 Dolo 500 ${unit}`), [{ value: 2 }]);
  }
  assert.deepEqual(orderQuantitiesInReply('send 2 bottles of Aloe 500 ml'), [{ value: 2, unit: 'bottles' }]);
  for (const lead of ['Do not', "don't", 'dont', 'never']) {
    assert.notEqual(classifyConversationalBatch(conversation(`${lead} cancel everything`)).kind, 'negated_order');
  }
  for (const text of ['Do not ever cancel everything', 'How do I cancel everything?', 'Cancel everything?',
    'I would rather not cancel everything', 'I might cancel everything later', 'Maybe cancel everything later']) {
    assert.notEqual(classifyConversationalBatch(conversation(text)).kind, 'negated_order', text);
  }
  assert.equal(classifyConversationalBatch(conversation('Could you cancel everything?')).kind, 'negated_order');
  for (const text of ['Cancel everything if Aloe is out of stock', 'Cancel everything unless Aloe is available',
    'Could you cancel everything if the price changes?', 'Could you cancel everything or just Aloe?',
    'Cancel everything or keep Aloe']) {
    assert.notEqual(classifyConversationalBatch(conversation(text)).kind, 'negated_order', text);
  }
  assert.deepEqual(orderQuantitiesInReply('Also send 3 Dolo'), [{ value: 3 }]);
  assert.deepEqual(orderQuantitiesInReply('Send another 3 Dolo'), [{ value: 3 }]);
  assert.deepEqual(orderQuantitiesInReply('Also send 3 pkts of Dolo'), [{ value: 3, unit: 'pkts' }]);
  assert.deepEqual(orderQuantitiesInReply('Send 2 tabs of Dolo'), [{ value: 2, unit: 'tabs' }]);
  for (const text of ['If Aloe is out of stock, cancel everything', 'If Aloe is out of stock then cancel everything',
    'Unless the price stays the same, could you cancel everything?', 'In case the price changes, cancel everything',
    'Assuming it is out of stock, cancel everything', 'Provided that Aloe is unavailable, cancel everything']) {
    assert.notEqual(classifyConversationalBatch(conversation(text)).kind, 'negated_order', text);
  }
  for (const verb of ['take', 'get', 'have', 'want', 'need', 'order', 'buy', 'send', 'give', 'add']) {
    assert.deepEqual(orderQuantitiesInReply(`I will ${verb} 2 Dolo 500 mg`), [{ value: 2 }], verb);
  }
});

test('an incomplete condition scopes blanket cancellation across one sentence break', () => {
  for (const text of ['If Aloe is out of stock. Cancel everything', 'If Aloe is out of stock\nCancel everything']) {
    assert.equal(splitOrderNegationClauses(conversation(text)).blanket, false, text);
  }
  for (const text of [
    'Cancel everything',
    'Could you cancel everything?',
    'If Aloe is out of stock, keep Dolo. Cancel everything',
    'If Aloe is out of stock. Let me know. Cancel everything'
  ]) {
    assert.equal(splitOrderNegationClauses(conversation(text)).blanket, true, text);
  }
});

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

test('catalog backfills missing rows once per binding, including concurrent callers', async t => {
  const { sqlite, env } = setup(t);
  await ensureDatabaseAndCatalog(env.DB);
  sqlite.exec("DELETE FROM product_catalog WHERE sku LIKE 'SID-%'; UPDATE product_catalog SET unit_mrp = 277 WHERE sku = 'AYU-CLA-001'");
  const initialCount = sqlite.prepare('SELECT COUNT(*) AS n FROM product_catalog').get().n;
  assert.deepEqual(await ensureDatabaseAndCatalog(env.DB), { seeded: false, count: initialCount + 5 });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM product_catalog WHERE sku LIKE 'SID-%'").get().n, 0);
  const freshBinding = { ...env.DB };
  const reads = t.mock.method(freshBinding, 'prepare');
  const writes = t.mock.method(freshBinding, 'batch');
  const results = await Promise.all([ensureDatabaseAndCatalog(freshBinding), ensureDatabaseAndCatalog(freshBinding)]);
  assert.deepEqual(results, [{ seeded: true, count: initialCount + 5 }, { seeded: false, count: initialCount + 5 }]);
  assert.equal(writes.mock.callCount(), 1);
  const statementCount = reads.mock.callCount();
  await ensureDatabaseAndCatalog(freshBinding);
  assert.equal(reads.mock.callCount(), statementCount);
  assert.equal(sqlite.prepare("SELECT unit_mrp FROM product_catalog WHERE sku = 'AYU-CLA-001'").get().unit_mrp, 277);
  assert.equal(sqlite.prepare("SELECT hsn_code FROM product_catalog WHERE sku = 'SID-CLA-001'").get().hsn_code, '3004 90 13');
});

test('tool previews or enqueues a single WhatsApp menu within its list and button limits and includes AYU-PRO', async t => {
  const { sqlite, env } = setup(t);
  const preview = await AIToolRegistry.execute(toolName, {}, env);
  assert.equal(preview.success, true, preview.error?.message);
  assert.equal(preview.result.messages.length, 1, 'full browse sends one crisp list message');
  const [list] = preview.result.messages.map(message => message.interactive);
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
  assert.ok(rows.some(row => row.id.startsWith('vydy:product:AYU-PRO-')), 'featured list must include AYU-PRO-*');
  assert.match(list.body.text, /featured Siddha & Ayurveda products/i);
  assert.doesNotMatch(list.body.text, /full range/i);
  assert.match(list.body.text, /type any product name.*if it’s available/);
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
  assert.equal(queued.result.outboxIds.length, 1);
  assert.equal(queued.result.messages[0].to, customer);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE message_type = 'interactive'").get().n, 1);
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
    if (mode === 'ayurveda') {
      assert.ok(list.action.sections[0].rows.some(r => r.id.startsWith('vydy:product:AYU-PRO-')), 'ayurveda list includes AYU-PRO-*');
    }
  }
  assert.match((await invoke({ mode: 'custom_request' })).body.text, /Type the product name/);
  const available = await invoke({ mode: 'requested_product', product_name: 'Kabasura Kudineer' });
  assert.match(available.body.text, /Kabasura Kudineer Chooranam\n₹160 \/ 100g \(demo price\)/);
  assert.match(available.body.text, /reply with the product name and quantity/);
  assert.deepEqual(available.action.buttons.map(b => b.reply), [
    { id: 'vydy:product:SID-CLA-001', title: 'Add to order' },
    { id: 'vydy:menu:full', title: 'Browse Products' },
    { id: 'vydy:menu:request', title: 'Request a Product' }
  ]);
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
    const replyText = 'Happy to show you around!';
    const geminiCall = { functionCall: { name: toolName, args: { mode: 'full', replyText, enqueue: true, customer_wa_id: customer } }, thoughtSignature: 'signature' };
    const openAICall = { id: 'call_menu', type: 'function', function: { name: toolName, arguments: JSON.stringify({ mode: 'full', replyText }) } };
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
      assert.equal(request.tools, undefined, 'only the separate purchase may cause a second request');
      return Response.json(response(order));
    });
    const input = body => ({ customerWaId: customer, messages: [{ id: 'ask', direction: 'inbound', type: 'text', body }] });
    const extracted = await AIGatewayService.extract(env, input('Could you let me look through the stock range?'));
    assert.equal(calls, 1);
    assert.equal(extracted.menuMessages.length, 1);
    assert.ok(extracted.menuMessages[0].body.text.startsWith(replyText));
    assert.equal(extracted.menuMessages[0].type, 'list');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0, 'model execution must not enqueue');
    assert.deepEqual(await AIGatewayService.extract(env, input('Order two Triphala')), order);
    assert.equal(calls, 2);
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
  assert.deepEqual(result.menuMessages.map(message => message.type), ['list']);
});

test('one Workers AI pass writes dynamic greetings, enquiries, and catalog card introductions', async t => {
  const { env, sqlite } = setup(t);
  let modelResult;
  const calls = [];
  env.AI = { run: async (_model, request) => {
    calls.push(request.messages[1].content[0].text);
    return { response: JSON.stringify(modelResult) };
  } };
  const process = async (key, text, result) => {
    modelResult = { ...enquiry, ...result };
    seedInput(sqlite, key, text);
    const previous = calls.length;
    const outcome = await OrderProcessor.processBatch(env.DB, env, key, customer, [key]);
    assert.equal(calls.length, previous + 1);
    return outcome.outboxIds.map(id => JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(id).payload_json));
  };
  const [greeting] = await process('dynamic-hi', 'Hello!', { intent: 'other', replyText: 'Good to hear from you! What can I help with today?' });
  assert.match(greeting.interactive.body.text, /^Good to hear from you!/);
  assert.match(calls.at(-1), /Customer name: "Demo customer"/);
  const [generic] = await process('dynamic-question', 'Could someone help me with a question?', { replyText: 'Of course. Let me know what you need help with.' });
  assert.match(generic.interactive.body.text, /^Of course\./);
  assert.match(calls.at(-1), /PREVIOUS CONTEXT/);

  const [featured] = await process('dynamic-menu', 'What products are available?', { replyText: 'Happy to show you around!', menuAction: { mode: 'full' } });
  assert.match(featured.interactive.body.text, /^Happy to show you around!/);
  assert.equal(featured.interactive.type, 'list');
  assert.ok(featured.interactive.action.sections[0].rows[0].id.startsWith('vydy:product:'));
  assert.match(calls.at(-1), /Catalog matches or featured products:.*Kabasura Kudineer/);
  const [available] = await process('dynamic-stock', 'Do you have Thippili Rasayanam?', { replyText: 'Let’s check that for you.' });
  assert.match(available.interactive.body.text, /^Let’s check that for you\.[\s\S]*Thippili Rasayanam\n₹220/);
  const [missing] = await process('dynamic-missing', 'Is Super Moon Shampoo available?', { replyText: 'Happy to look into that for you.' });
  assert.match(missing.interactive.body.text, /^Happy to look into that for you\.[\s\S]*isn’t available/);
  const [unsafe] = await process('dynamic-unsafe-stock', 'Is Super Moon Shampoo in stock?', { replyText: 'We have it in stock for ₹5.' });
  assert.match(unsafe.interactive.body.text, /isn’t available/);
  assert.doesNotMatch(unsafe.interactive.body.text, /₹5|we have it/i);
  const [unasked] = await process('dynamic-unasked', 'Could someone explain how this works?', { productQuery: 'Triphala Churna' });
  assert.doesNotMatch(unasked.interactive.body.text, /Triphala Churna|₹/);
  const beforeAck = calls.length;
  seedInput(sqlite, 'dynamic-ack', 'Thanks');
  const silent = await OrderProcessor.processBatch(env.DB, env, 'dynamic-ack', customer, ['dynamic-ack']);
  assert.equal(silent.outboxIds, undefined);
  assert.equal(calls.length, beforeAck);
});

test('rule and model symptom detections keep empathy, require referral, and reject treatment claims', async t => {
  const { env, sqlite } = setup(t);
  let turn = 0;
  env.AI = { run: async () => {
    turn++;
    return { response: JSON.stringify({
      intent: 'order', items: [{ rawName: 'Triphala', quantity: 2 }], symptomDetected: turn === 2,
      replyText: "I'm sorry you’re feeling unwell. Take Triphala in the morning. Please speak with a qualified clinician about your symptoms."
    }) };
  } };
  for (const [id, text] of [['rule', 'Fever'], ['model', 'I feel off and could use some guidance']]) {
    seedInput(sqlite, id, text);
    const outcome = await OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
    const card = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(outcome.outboxIds[0]).payload_json).interactive;
    assert.match(card.body.text, /sorry.*qualified clinician/);
    assert.doesNotMatch(card.body.text, /Triphala|morning/);
  }
  assert.equal(turn, 2);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM orders').get().n, 0);
});

test('dynamic drafts retain server-owned slots through clarification, partial removal and cancellation', async t => {
  const { env, sqlite } = setup(t);
  let modelResult;
  const prompts = [];
  env.AI = { run: async (_model, request) => {
    prompts.push(request.messages[1].content[0].text);
    return { response: JSON.stringify(modelResult) };
  } };
  const process = async (id, text, generatedReply, items = [], replyClosing) => {
    modelResult = { intent: 'order', items, issues: [], replyText: generatedReply, replyClosing };
    seedInput(sqlite, id, text);
    const before = prompts.length;
    const result = await OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
    assert.equal(prompts.length, before + 1);
    const payload = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(result.outboxIds[0]).payload_json);
    return { result, body: payload.text ?? payload.interactive.body.text };
  };
  const dolo = id => ({ rawName: 'Dolo', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: [id] });
  const draft = await process('dynamic-draft', 'Send 2 Dolo and 3 Aloe', 'Could you help me double-check something?', [dolo('dynamic-draft')]);
  assert.equal(draft.result.status, 'clarification_needed');
  assert.match(draft.body, /^Could you help me double-check something\?[\s\S]*Aloe/);
  const event = sqlite.prepare("SELECT details_json FROM admin_events WHERE cursor_id = 'evt_batch_terminal_dynamic-draft'").get();
  assert.ok(JSON.parse(event.details_json).missingSlots.some(slot => slot.question.includes('Aloe') && slot.field));
  const repeat = await process('dynamic-repeat', 'Send 2 Dolo', 'Your order went through and is all set.', [dolo('dynamic-repeat')]);
  assert.equal(repeat.result.status, 'clarification_needed');
  assert.equal(repeat.result.orderId, draft.result.orderId);
  assert.match(repeat.body, /Aloe/);
  assert.doesNotMatch(repeat.body, /went through|all set/);
  assert.match(prompts.at(-1), /Missing draft fields:.*Aloe/);
  const partial = await process('dynamic-partial', 'Cancel Aloe', 'I understand the change you want.');
  assert.match(partial.body, /^I understand the change you want\.[\s\S]*Removed.*Aloe/);
  assert.equal(partial.result.status, 'clarification_needed');
  const cancel = await process('dynamic-cancel', 'Cancel all', 'Thanks for letting me know.');
  assert.equal(cancel.result.status, 'cancelled');
  assert.match(cancel.body, /^Thanks for letting me know\.[\s\S]*No order was placed/);
  const placed = await process('dynamic-placed', 'Send 2 Dolo', 'Thanks for asking us to help.', [dolo('dynamic-placed')], 'We appreciate your message.');
  assert.equal(placed.result.status, 'placed');
  assert.match(placed.body, /^Thanks for asking us to help\.[\s\S]*DEMO ORDER CONFIRMED[\s\S]*https:\/\/.*\/bill\/[\s\S]*We appreciate your message\.$/);
});

test('all providers failing produces a safe review reply without a placement claim', async t => {
  const { env, sqlite } = setup(t);
  env.AI_GATEWAY_BASE_URL = 'https://offline.trycloudflare.com';
  const external = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }));
  const fallback = t.mock.fn(async () => { throw new Error('Workers AI offline'); });
  env.AI = { run: fallback };
  seedInput(sqlite, 'all-offline', 'Please send 2 Triphala Churna');
  const result = await OrderProcessor.processBatch(env.DB, env, 'all-offline', customer, ['all-offline']);
  assert.equal(external.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 1);
  assert.equal(result.status, 'review_required');
  const reply = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(result.outboxIds[0]).payload_json).text;
  assert.match(reply, /manual review/);
  assert.doesNotMatch(reply, /confirmed|placed/i);
});

test('invoice tools create drafts and correct legacy cached confirmation labels', async t => {
  const { env, sqlite } = setup(t);
  const draft = await AIToolRegistry.execute('create_invoice_draft', {
    customer_wa_id: customer, items: [{ name: 'Triphala Churna', quantity: 1 }]
  }, env);
  assert.equal(draft.success, true);
  assert.equal(draft.result.status, 'draft');
  assert.match(draft.result.formatted_wa_message, /DEMO INVOICE DRAFT/);
  sqlite.prepare('UPDATE billing_records SET formatted_wa_message = ? WHERE invoice_number = ?').run(
    'DEMO ORDER CONFIRMED\n*Status:* Placed (Demo — No payment required)', draft.result.invoice_number
  );
  const formatted = await AIToolRegistry.execute('format_whatsapp_invoice_message', { invoice_id: draft.result.invoice_number }, env);
  assert.match(formatted.result.whatsapp_message, /DEMO INVOICE DRAFT/);
  assert.doesNotMatch(formatted.result.whatsapp_message, /CONFIRMED|\*Status:\* Placed/);
});

test('audit guardrails block contradictory fulfilment, money words, and unsolicited medical advice', async t => {
  const { env, sqlite } = setup(t);
  let modelResult;
  env.AI = { run: async () => ({ response: JSON.stringify(modelResult) }) };
  const run = async (key, text, result) => {
    modelResult = result;
    seedInput(sqlite, key, text);
    const outcome = await OrderProcessor.processBatch(env.DB, env, key, customer, [key]);
    const payload = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(outcome.outboxIds[0]).payload_json);
    return { outcome, text: payload.text ?? payload.interactive.body.text };
  };
  const dolo = key => ({ rawName: 'Dolo', quantity: 2, estimatedUnitPricePaise: 12000, sourceMessageIds: [key] });
  const orderWay = await run('guard-way', 'Send 2 Dolo and 3 Aloe', {
    intent: 'order', items: [dolo('guard-way')], replyText: 'Your order is on its way'
  });
  assert.equal(orderWay.outcome.status, 'clarification_needed');
  assert.doesNotMatch(orderWay.text, /on its way/i);
  assert.match(orderWay.text, /Aloe/);

  const bucks = await run('guard-bucks', 'Send 2 Dolo', {
    intent: 'order', items: [dolo('guard-bucks')], replyText: 'It is yours for five hundred bucks.'
  });
  assert.equal(bucks.outcome.status, 'clarification_needed');
  assert.doesNotMatch(bucks.text, /five hundred|bucks/i);
  assert.match(bucks.text, /Aloe/);

  const medicalAdvice = await run('guard-aspirin', 'Please check my request', {
    intent: 'enquiry', items: [], symptomDetected: false, replyText: 'Swallow aspirin to ease the pain.'
  });
  assert.equal(medicalAdvice.outcome.status, 'enquiry_handled');
  assert.doesNotMatch(medicalAdvice.text, /swallow|aspirin|ease the pain/i);
  assert.match(medicalAdvice.text, /qualified clinician/i);

  const reliefCue = await run('guard-relief', 'What should I take to ease a migraine?', {
    intent: 'enquiry', items: [], symptomDetected: false, replyText: 'Let me check options for you.'
  });
  assert.doesNotMatch(reliefCue.text, /options/i);
  assert.match(reliefCue.text, /qualified clinician/i);

  assert.equal(hasReliefCue('What should I take to ease a migraine?'), true);
  assert.equal(hasReliefCue('Suggest something for migraine relief'), true);
  assert.equal(safeReplyText('Preparing your package now.', 'clarification'), undefined);
  assert.equal(safeReplyText('Everything is in place.', 'clarification'), undefined);
  assert.match(safeReplyText('Drink ginger tea to stop nausea.', 'enquiry'), /qualified clinician/i);

  env.MEDIA_BUCKET = {
    async get() {
      return { size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
    }
  };
  sqlite.prepare(`INSERT INTO messages
    (id, customer_wa_id, direction, type, body, media_r2_key, media_mime, created_at, status)
    VALUES ('guard-media-relief', ?, 'inbound', 'image', 'What should I take to ease a migraine?', 'media/migraine.png', 'image/png', ?, 'received')`).run(
    customer, Math.floor(Date.now() / 1000)
  );
  modelResult = {
    intent: 'enquiry', items: [], symptomDetected: false,
    replyText: 'Drink warm ginger tea to ease your migraine.'
  };
  const mediaOutcome = await OrderProcessor.processBatch(env.DB, env, 'guard-media-relief', customer, ['guard-media-relief']);
  const mediaText = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(mediaOutcome.outboxIds[0]).payload_json).interactive.body.text;
  assert.doesNotMatch(mediaText, /ginger tea/i);
  assert.match(mediaText, /qualified clinician/i);

  const suggestRelief = await run('guard-suggest-relief', 'Suggest something for migraine relief', {
    intent: 'enquiry', items: [], symptomDetected: false, menuAction: { mode: 'full' },
    replyText: 'Drink peppermint tea to relieve migraine.'
  });
  assert.doesNotMatch(suggestRelief.text, /peppermint tea/i);
  assert.match(suggestRelief.text, /qualified clinician/i);
});

test('infers conversational browsing, tradition and named availability across messages', () => {
  for (const text of [
    'What else do you have? Now', 'What else do you have?', 'anything else?',
    'what do you sell?', 'What do you stock right now?', 'What is in stock?', 'options?',
    'anything for immunity?', 'Please send me the menu'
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

const browseTap = {
  id: 'tap', type: 'interactive', body: 'Browse Products',
  raw_payload: JSON.stringify(ycloudReply('tap', 'button_reply', { id: 'vydy:menu:full', title: 'Browse Products' }))
};

test('whole-batch classification prioritizes purchases, named enquiries and affirmed symptoms', () => {
  const classify = (...texts) => classifyConversationalBatch(conversation(...texts));
  for (const [text, product_name] of [
    ['Do you stock Cold and Cough Syrup?', 'Cold and Cough Syrup'],
    ["What's the price of Herbal Pain Relief Balm for Headache?", 'Herbal Pain Relief Balm for Headache']
  ]) {
    assert.deepEqual(classify(text), { kind: 'menu', action: { mode: 'requested_product', product_name } });
  }
  for (const text of ['I need something for fever', 'Do you have anything for cough?', 'Fever',
    'I have fever for 2 days', 'Fever 102 F', 'Fever 102 deg', 'no fever, but I have a cough', 'no fever and I have a cough']) {
    assert.deepEqual(classify(text), { kind: 'symptom' }, text);
  }
  assert.equal(classify('no fever or cough').kind, 'unclassified');
  assert.equal(classify('I have no fever, cough or headache').kind, 'unclassified', 'negated comma-list must NOT be symptomatic');
  assert.equal(classify('Dolo 650').kind, 'unclassified');
  assert.equal(classify('anything for immunity?').kind, 'menu');
  assert.equal(classify('Hey', 'Fever').kind, 'symptom');
  assert.equal(classify('Hey', 'that information is incorrect').kind, 'unclassified');
  assert.equal(classify('Hello!', 'thanks').kind, 'greeting');
  assert.equal(classify('okay', 'got it').kind, 'acknowledgement');
  for (const text of ['Kabasura Kudineer 2 bottles', 'Want Dolo 650', 'half litre Narai', '1 strip Dolo']) {
    assert.equal(classifyConversationalBatch([browseTap, ...conversation(text)]).kind, 'purchase', text);
  }
  assert.deepEqual(classifyConversationalBatch([browseTap]), { kind: 'menu', action: { mode: 'full' }, tap: true });
  assert.equal(classifyConversationalBatch([browseTap, ...conversation('I have a question')]).kind, 'unclassified');
  const recent = [{ direction: 'outbound', body: PRODUCT_NAME_PROMPT }];
  assert.equal(classifyConversationalBatch(conversation('Fever'), recent).kind, 'symptom');
  assert.equal(classifyConversationalBatch(conversation('Hey'), recent).kind, 'greeting');
  assert.equal(classifyConversationalBatch(conversation('Okay'), recent).kind, 'acknowledgement');
  assert.equal(classifyConversationalBatch(conversation('Dolo 650'), recent).kind, 'menu');
  assert.equal(classifyConversationalBatch(conversation('Dolo 650'), recent, true).kind, 'unclassified');
});

test('greeting, symptom and tap batches keep safe fallbacks when inference fails and do not duplicate on replay', async t => {
  const { sqlite, env } = setup(t);
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Provider offline'); });
  const model = t.mock.method(AIGatewayService, 'extract', async () => { throw new Error('Provider offline'); });
  const run = (key, ...ids) => OrderProcessor.processBatch(env.DB, env, key, customer, ids);
  const messages = key => sqlite.prepare('SELECT payload_json FROM outbox WHERE dedupe_key IN (?, ?) ORDER BY rowid')
    .all(`${key}_menu_0`, `${key}_menu_1`).map(row => JSON.parse(row.payload_json).interactive);
  seedInput(sqlite, 'hi1', 'Hey');
  seedInput(sqlite, 'fever1', 'Fever');
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await run('combined', 'hi1', 'fever1')).status, 'menu_handled');
  assert.equal(messages('combined').length, 1);
  assert.match(messages('combined')[0].body.text, /^Please speak with a qualified clinician/);
  seedInput(sqlite, 'hi2', 'Hey');
  seedInput(sqlite, 'fever2', 'Fever');
  seedInput(sqlite, browseTap.id, browseTap.body, browseTap.type, browseTap.raw_payload);
  await run('greeting', 'hi2');
  await run('symptom', 'fever2');
  await run('tap', browseTap.id);
  assert.equal(messages('greeting').length, 1);
  assert.match(messages('greeting')[0].body.text, /^Hello! Welcome to Vydy/);
  assert.equal(messages('symptom').length, 1);
  for (const key of ['greeting', 'symptom']) {
    assert.deepEqual(messages(key)[0].action.buttons.map(button => button.reply), [
      { id: 'vydy:menu:full', title: 'Browse Products' },
      { id: 'vydy:menu:siddha', title: 'Siddha Classics' },
      { id: 'vydy:menu:request', title: 'Request a Product' }
    ]);
  }
  assert.deepEqual(messages('tap').map(message => message.type), ['list']);
  assert.equal(model.mock.callCount(), 3, 'deterministic tap must skip AI extraction completely');
  assert.equal(network.mock.callCount(), 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM orders').get().n, 0);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM outbox WHERE dedupe_key LIKE 'out_review%'").get().n, 0);
});

test('gateway discards menus on empty orders, after native tool calls, and with disabled policy', async t => {
  const { sqlite, env } = setup(t);
  env.AI_GATEWAY_BASE_URL = 'https://menu-test.trycloudflare.com';
  const native = parts => Response.json({ candidates: [{ content: { parts } }] });
  const emptyOrder = { intent: 'order', items: [], issues: [], menuAction: { mode: 'full' } };
  const order = { intent: 'order', items: [{ rawName: 'Kabasura Kudineer', sourceMessageIds: ['mixed'] }], issues: [] };
  let step = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    step++;
    if (step === 1) return native([{ text: JSON.stringify(emptyOrder) }]);
    if (step === 2) return native([
      { functionCall: { name: toolName, args: { mode: 'full' } } }, { text: JSON.stringify(order) }
    ]);
    assert.equal(body.tools, undefined);
    assert.doesNotMatch(body.systemInstruction.parts[0].text, /send_whatsapp_product_menu|"menuAction":/);
    return native([{ text: JSON.stringify(step === 3 ? { ...enquiry, menuAction: { mode: 'nonsense' } } : emptyOrder) }]);
  });
  const extract = (messages, menuPolicy) => AIGatewayService.extract(env, { customerWaId: customer, messages, menuPolicy });
  const { menuAction, ...expected } = emptyOrder;
  assert.deepEqual(await extract(conversation('Not sure which item')), expected);
  assert.deepEqual(await extract(conversation('Can I see your range?')), order);
  assert.equal((await extract([browseTap], 'disabled')).menuAction, undefined);
  seedInput(sqlite, 'tap', browseTap.body, 'interactive', browseTap.raw_payload);
  seedInput(sqlite, 'mixed', 'Kabasura Kudineer 2 bottles');
  const result = await OrderProcessor.processBatch(env.DB, env, 'mixed', customer, ['tap', 'mixed']);
  assert.equal(result.status, 'other_handled');
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM orders').get().n, 0);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM outbox WHERE dedupe_key = 'mixed_menu_0'").get().n, 0);
  const guidance = sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_other_mixed'").get();
  assert.match(JSON.parse(guidance.payload_json).interactive.body.text, /^To place an order/);
  assert.equal(step, 4);
});

test('current replies fit before draft and oversized history; historical media is explicitly unavailable', async t => {
  const { env } = setup(t);
  const current = { ...conversation('2 packs please')[0], id: 'answer', created_at: 3 };
  const media = { id: 'draft-photo', direction: 'inbound', type: 'image', body: 'IMG_2345.jpg', created_at: 1 };
  const { userParts } = await AIGatewayService.buildRequest(env, {
    customerWaId: customer, messages: [current, current],
    draftContext: { question: 'How many packs?', verifiedItems: [{ name: 'Triphala', quantity: 1 }], sources: [media, media] },
    recentContext: [current, media, { id: 'history', direction: 'inbound', body: 'x'.repeat(30000), created_at: 2 }]
  });
  const text = userParts[0].text;
  assert.ok(text.length <= 15000);
  assert.equal(text.match(/2 packs please/g).length, 1);
  assert.equal(text.match(/draft-photo/g).length, 1);
  assert.match(text, /Unresolved question: How many packs\?/);
  assert.match(text, /Verified draft items: \[{"name":"Triphala"/);
  assert.match(text, /Prior attachment was not re-attached/);
  assert.doesNotMatch(text, /IMG_2345\.jpg/);
});

test('Workers AI JSON uses menuAction when present and infers it from enquiries when omitted', async t => {
  const { env } = setup(t);
  delete env.AI_GATEWAY_API_KEY;
  let modelResult = { ...enquiry, menuAction: { mode: 'siddha' } };
  let calls = 0;
  env.AI = { run: async (model, request) => {
    calls++;
    assert.equal(model, '@cf/google/gemma-4-26b-a4b-it');
    if (modelResult.intent === 'order') assert.doesNotMatch(request.messages[0].content, /send_whatsapp_product_menu/);
    else assert.match(request.messages[0].content, /"menuAction": \{"mode": "full"/);
    return { response: JSON.stringify(modelResult) };
  } };
  const extract = (...texts) => AIGatewayService.extract(env, { customerWaId: customer, messages: conversation(...texts) });
  assert.equal((await extract('Show me what is in the Siddha collection')).menuAction.mode, 'siddha');
  modelResult = { ...enquiry, menuAction: { mode: 'product' } };
  assert.equal((await extract('Could I see your range?')).menuAction.mode, 'full');
  modelResult = enquiry;
  assert.deepEqual((await extract('What else do you have?', 'Now')).menuMessages.map(item => item.type), ['list']);
  assert.match((await extract('do you have Ashwagandha?')).menuMessages[0].body.text, /Ashwagandhadi Lehyam/);
  assert.equal(calls, 4, 'each enquiry gets one generation');
  const order = { intent: 'order', items: [
    { rawName: 'Rathakkuraivu', quantity: 1, sourceMessageIds: ['message-1'] },
    { rawName: 'Narai', quantity: 1, packSize: { value: 500, unit: 'ml' }, sourceMessageIds: ['message-1'] }
  ], issues: [] };
  modelResult = order;
  assert.deepEqual(await extract('Anything else?', 'Now I need Rathakkuraivu, Narai half litre'), order);
  modelResult = { ...order, items: [{ rawName: 'Triphala Churna', quantity: 2, unit: 'bottle', sourceMessageIds: ['message-0'] }] };
  assert.deepEqual(await extract('2 bottles Triphala Churna'), modelResult);
});

test('Gemini uses prose in the same menu tool response without a follow-up', async t => {
  const { env } = setup(t);
  env.AI_GATEWAY_BASE_URL = 'https://menu-test.trycloudflare.com';
  let calls = 0;
  let workersCalls = 0;
  env.AI = { run: async () => {
    workersCalls++;
    return { response: JSON.stringify(enquiry) };
  } };
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).contents.length, 1);
    return Response.json({ candidates: [{ content: { parts: [
      { functionCall: { name: toolName, args: { mode: 'product' } } },
      { text: 'Here is the Vydy menu.' }
    ] } }] });
  });
  const result = await AIGatewayService.extract(env, {
    customerWaId: customer, messages: conversation('Can I browse your range?')
  });
  assert.equal(calls, 1);
  assert.equal(workersCalls, 0);
  assert.equal(result.intent, 'enquiry');
  assert.deepEqual(result.menuAction, { mode: 'full' });
  assert.deepEqual(result.menuMessages.map(item => item.type), ['list']);
  assert.match(result.menuMessages[0].body.text, /^Here is the Vydy menu\./);
});

test('order processing queues shortcuts for general enquiries and resolves clear menus with one inference', async t => {
  const { sqlite, env } = setup(t);
  let extraction = enquiry;
  const model = t.mock.method(AIGatewayService, 'extract', async () => extraction);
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
  assert.equal((await process('unclear', 'Following up on my previous message.')).status, 'other_handled');
  const other = sqlite.prepare("SELECT payload_json FROM outbox WHERE dedupe_key = 'out_other_unclear'").get();
  assert.match(JSON.parse(other.payload_json).interactive.body.text, /^To place an order/);
  assert.equal(model.mock.callCount(), 4);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM outbox WHERE message_type = 'interactive'").get().n, 4);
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
  assert.deepEqual(firstEntries.map(row => row.dedupe_key), ['batch_first_menu_0']);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1, 'no generic consultation reply');
  const beforeMock = network.mock.callCount();
  assert.equal((await OutboxService.processPending(env.DB, env)).sent, 1);
  assert.equal(network.mock.callCount(), beforeMock);
  const dispatchOrder = sqlite.prepare("SELECT raw_payload FROM messages WHERE direction = 'outbound' ORDER BY rowid").all();
  assert.deepEqual(dispatchOrder.map(row => JSON.parse(row.raw_payload).interactive.type), ['list']);
  const sent = sqlite.prepare("SELECT * FROM messages WHERE id = ?").get(`mock_out_${firstEntries[0].id}`);
  assert.match(sent.body, /demo prices/);
  assert.equal(JSON.parse(sent.raw_payload).mock, true);

  for (const [batch, factory, replyType, reply] of [
    ['focused', ycloudReply, 'button_reply', { id: 'vydy:menu:siddha', title: 'Siddha Classics' }],
    ['custom', ycloudReply, 'button_reply', { id: 'vydy:menu:request', title: 'Request a Product' }]
  ]) {
    const { messages: [message] } = parseWebhookAllEvents(factory(batch, replyType, reply));
    seedInput(sqlite, message.wamid, message.textBody, message.messageType, message.rawPayload, initial + 1);
    assert.equal((await process(batch, message.wamid)).status, 'menu_handled');
    assert.equal(entries(batch).length, 1);
    if (batch !== 'custom') await OutboxService.processCustomerIds(env.DB, env, customer, [entries(batch)[0].id]);
  }
  assert.equal(modelCalls, 1, 'known menu tap IDs route server-side with zero LLM calls');
  assert.equal(JSON.parse(entries('focused')[0].payload_json).interactive.action.sections[0].title, 'Siddha Classics');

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

test('selection taps accumulate across menus, allow typed quantities, and confirm one combined bill', async t => {
  const { sqlite, env } = setup(t);
  const model = t.mock.method(AIGatewayService, 'extract', async () => { throw Error('unexpected model call'); });
  const input = async (id, replyId, type = 'button_reply') => {
    const message = parseWebhookAllEvents(metaReply(id, type, { id: replyId, title: 'Customer action' })).messages[0];
    assert.equal(message.interactiveReply, true);
    seedInput(sqlite, id, message.textBody, message.messageType, message.rawPayload);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const payload = outcome => JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(outcome.outboxIds.at(-1)).payload_json);
  const snapshotCart = orderId => sqlite.prepare('SELECT sku, quantity FROM order_items WHERE order_id = ? ORDER BY sku').all(orderId).map(item => [item.sku, item.quantity]);
  const first = await input('cart-first', 'vydy:product:SID-CLA-001', 'list_reply');
  assert.equal(first.status, 'clarification_needed');
  const { interactive } = payload(first);
  assert.match(interactive.body.text, /Kabasura Kudineer Chooranam[\s\S]*Current selection/);
  assert.deepEqual(interactive.action.buttons.map(button => button.reply.id), ['vydy:menu:cart_add', 'vydy:cart:confirm', 'vydy:cart:clear']);
  for (const [index, action] of ['cart_add', 'full', 'siddha', 'ayurveda'].entries()) {
    assert.equal((await input(`cart-menu-${index}`, `vydy:menu:${action}`)).status, 'menu_handled');
    assert.deepEqual(snapshotCart(first.orderId), [['SID-CLA-001', 1]]);
  }
  const second = await input('cart-second', 'vydy:product:AYU-CLA-006', 'list_reply');
  assert.equal(second.orderId, first.orderId);
  assert.match(payload(second).interactive.body.text, /Kabasura Kudineer Chooranam[\s\S]*Chyawanprash Awaleha|Chyawanprash Awaleha[\s\S]*Kabasura Kudineer Chooranam/);
  const again = await input('cart-second-again', 'vydy:product:AYU-CLA-006', 'list_reply');
  assert.equal(again.orderId, first.orderId);
  assert.deepEqual(await OrderProcessor.processBatch(env.DB, env, 'cart-second-again', customer, ['cart-second-again']), again);
  assert.deepEqual(snapshotCart(first.orderId), [['AYU-CLA-006', 2], ['SID-CLA-001', 1]]);
  seedInput(sqlite, 'cart-bad-unit', 'Add 2 tablets of Chyawanprash Awaleha');
  assert.equal((await OrderProcessor.processBatch(env.DB, env, 'cart-bad-unit', customer, ['cart-bad-unit'])).status, 'menu_handled');
  assert.deepEqual(snapshotCart(first.orderId), [['AYU-CLA-006', 2], ['SID-CLA-001', 1]]);
  seedInput(sqlite, 'cart-typed', 'Chyawanprash Awaleha: 3');
  assert.equal((await OrderProcessor.processBatch(env.DB, env, 'cart-typed', customer, ['cart-typed'])).status, 'clarification_needed');
  const placed = await input('cart-confirm', 'vydy:cart:confirm');
  assert.equal(placed.status, 'placed');
  assert.equal(placed.orderId, first.orderId);
  assert.deepEqual(snapshotCart(first.orderId), [['AYU-CLA-006', 3], ['SID-CLA-001', 1]]);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
  assert.match(payload(placed).text, /\/bill\//);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM private_bills').get().n, 1);
  const unconfirmed = await input('cart-new', 'vydy:product:SID-CLA-001', 'list_reply');
  seedInput(sqlite, 'cart-typed-addition', 'Add 2 Thippili Rasayanam');
  assert.equal((await OrderProcessor.processBatch(env.DB, env, 'cart-typed-addition', customer, ['cart-typed-addition'])).status, 'clarification_needed');
  assert.deepEqual(snapshotCart(unconfirmed.orderId), [['SID-CLA-001', 1], ['SID-CLA-004', 2]]);
  assert.equal((await input('cart-clear', 'vydy:cart:clear')).status, 'cancelled');
  assert.deepEqual(snapshotCart(unconfirmed.orderId), []);
  assert.equal((await input('cart-empty', 'vydy:cart:confirm')).status, 'menu_handled');
  assert.equal(model.mock.callCount(), 0);
});

test('a selection cart update cannot overwrite an admin-claimed draft', async t => {
  const { sqlite, env } = setup(t);
  const add = id => {
    const raw = metaReply(id, 'list_reply', { id: 'vydy:product:SID-CLA-001', title: 'Catalog product' });
    seedInput(sqlite, id, 'Catalog product', 'interactive', JSON.stringify(raw));
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const draft = await add('cart-race-first');
  const batch = env.DB.batch.bind(env.DB);
  t.mock.method(env.DB, 'batch', statements => {
    sqlite.prepare("UPDATE orders SET status = 'processing', updated_at = updated_at + 1 WHERE id = ? AND status = 'clarification_needed'").run(draft.orderId);
    return batch(statements);
  });
  const lost = await add('cart-race-second');
  assert.equal(lost.status, 'processing');
  assert.equal(lost.outboxIds, undefined);
  assert.equal(sqlite.prepare('SELECT quantity FROM order_items WHERE order_id = ?').get(draft.orderId).quantity, 1);
});

test('stale selection buttons and confirmation batched with a new tap do not place an order', async t => {
  const { sqlite, env } = setup(t);
  const seed = (id, replyId, context) => {
    const raw = metaReply(id, 'button_reply', { id: replyId, title: 'Selection action' });
    raw.entry[0].changes[0].value.messages[0].context = context ? { id: context } : undefined;
    seedInput(sqlite, id, 'Selection action', 'interactive', JSON.stringify(raw));
  };
  const run = (batch, ...ids) => OrderProcessor.processBatch(env.DB, env, batch, customer, ids.length ? ids : [batch]);
  seed('cart-stale-first', 'vydy:product:SID-CLA-001');
  const first = await run('cart-stale-first');
  sqlite.prepare("UPDATE outbox SET provider_message_id = 'wamid.first' WHERE id = ?").run(first.outboxIds.at(-1));
  seed('cart-queued-add', 'vydy:product:AYU-CLA-006');
  seed('cart-queued-confirm', 'vydy:cart:confirm');
  assert.equal((await run('cart-queued', 'cart-queued-add', 'cart-queued-confirm')).status, 'clarification_needed');
  seed('cart-stale-confirm', 'vydy:cart:confirm', 'wamid.first');
  const stale = await run('cart-stale-confirm');
  assert.equal(stale.status, 'menu_handled');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'placed'").get().n, 0);
  sqlite.prepare("UPDATE outbox SET provider_message_id = 'wamid.latest' WHERE id = ?").run(stale.outboxIds.at(-1));
  seed('cart-valid-confirm', 'vydy:cart:confirm', 'wamid.latest');
  assert.equal((await run('cart-valid-confirm')).status, 'placed');
});

test('WhatsApp Flow SKU submission places one combined catalog-priced order or holds a custom request', async t => {
  const { sqlite, env } = setup(t);
  const model = t.mock.method(AIGatewayService, 'extract', async () => { throw Error('unexpected model call'); });
  const submit = async (id, raw) => {
    const message = parseWebhookAllEvents(ycloudReply(id, 'nfm_reply', { response_json: JSON.stringify(raw) })).messages[0];
    assert.equal(message.interactiveReply, true);
    seedInput(sqlite, id, message.textBody, message.messageType, message.rawPayload);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const result = await submit('flow-order', {
    siddha_items: ['SID-CLA-001'], ayurveda_items: ['AYU-CLA-006'],
    quantities: 'Chyawanprash Awaleha: 3'
  });
  assert.equal(result.status, 'placed');
  const items = sqlite.prepare('SELECT sku, quantity, price_source FROM order_items WHERE order_id = ? ORDER BY sku').all(result.orderId);
  assert.deepEqual(items.map(row => [row.sku, row.quantity, row.price_source]), [
    ['AYU-CLA-006', 3, 'catalog'], ['SID-CLA-001', 1, 'catalog']
  ]);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM private_bills').get().n, 1);
  const pending = await submit('flow-custom', { selected_products: ['SID-CLA-001'], extra_request: 'Unlisted syrup' });
  assert.equal(pending.status, 'clarification_needed');
  assert.equal(sqlite.prepare('SELECT sku FROM order_items WHERE order_id = ?').get(pending.orderId).sku, 'SID-CLA-001');
  assert.equal(model.mock.callCount(), 0);
});

test('Flow orders exclude an open list cart and never verify a supplied invalid quantity', async t => {
  const { sqlite, env } = setup(t);
  const run = async (id, type, reply) => {
    const [message] = parseWebhookAllEvents(ycloudReply(id, type, reply)).messages;
    seedInput(sqlite, id, message.textBody, message.messageType, message.rawPayload);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const submit = (id, fields) => run(id, 'nfm_reply', { response_json: JSON.stringify(fields) });
  const cart = await run('flow-other-cart', 'list_reply', { id: 'vydy:product:SID-CLA-001', title: 'Siddha product' });
  const order = await submit('flow-scope', { ayurveda_items: ['AYU-CLA-006'] });
  assert.equal(order.status, 'placed');
  assert.notEqual(order.orderId, cart.orderId);
  const selected = id => sqlite.prepare('SELECT sku FROM order_items WHERE order_id = ?').all(id).map(row => row.sku);
  assert.deepEqual(selected(order.orderId), ['AYU-CLA-006']);
  assert.deepEqual(selected(cart.orderId), ['SID-CLA-001']);
  await run('flow-clear-cart', 'button_reply', { id: 'vydy:cart:clear', title: 'Clear selection' });
  const invalid = await submit('flow-invalid-quantity', {
    siddha_items: ['SID-CLA-001'], ayurveda_items: ['AYU-CLA-006'],
    quantities: { 'SID-CLA-001': '3 tablets' }
  });
  assert.equal(invalid.status, 'clarification_needed');
  assert.deepEqual(selected(invalid.orderId), ['AYU-CLA-006']);
});

test('unitless purchase: "2 triphala" after show menu and Browse Products tap triggers extraction', async t => {
  const { sqlite, env } = setup(t);
  const model = t.mock.method(AIGatewayService, 'extract', async (_env, input) => {
    assert.equal(input.menuPolicy, 'disabled', 'menuPolicy must be disabled for purchases');
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['unitless-msg'] }],
      issues: []
    };
  });
  seedInput(sqlite, 'menu-q', 'show menu');
  seedInput(sqlite, 'unitless-msg', '2 triphala');
  const result = await OrderProcessor.processBatch(env.DB, env, 'unitless_menu', customer, ['menu-q', 'unitless-msg']);
  assert.equal(result.status, 'placed');
  assert.equal(model.mock.callCount(), 1);

  model.mock.mockImplementation(async (_env, input) => {
    assert.equal(input.menuPolicy, 'disabled', 'menuPolicy must be disabled for Browse tap + purchase');
    return {
      intent: 'order',
      items: [{ rawName: 'Triphala Churna', quantity: 2, sourceMessageIds: ['unitless-tap'] }],
      issues: []
    };
  });
  const browseTap2 = {
    id: 'tap2',
    type: 'interactive',
    body: 'Browse Products',
    raw_payload: JSON.stringify(ycloudReply('tap2', 'button_reply', { id: 'vydy:menu:full', title: 'Browse Products' }))
  };
  seedInput(sqlite, browseTap2.id, browseTap2.body, browseTap2.type, browseTap2.raw_payload);
  seedInput(sqlite, 'unitless-tap', '2 triphala');
  const result2 = await OrderProcessor.processBatch(env.DB, env, 'unitless_tap', customer, [browseTap2.id, 'unitless-tap']);
  assert.equal(result2.status, 'placed');
  assert.equal(model.mock.callCount(), 2);
});

test('ordered product commands ground only dedicated clauses, including mixed media batches', async t => {
  const { sqlite, env } = setup(t);
  env.MEDIA_BUCKET = { get: async () => ({ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }) };
  let items = [];
  t.mock.method(AIGatewayService, 'extract', async () => ({ intent: 'order', items, issues: [] }));
  const run = async (id, body, names, mediaBody) => {
    seedInput(sqlite, id, body);
    if (mediaBody !== undefined) {
      seedInput(sqlite, `${id}-photo`, mediaBody, 'image');
      sqlite.prepare("UPDATE messages SET media_r2_key = 'photo', media_mime = 'image/jpeg' WHERE id = ?").run(`${id}-photo`);
    }
    items = names.map(([rawName, estimatedUnitPricePaise, source = id]) => ({
      rawName, quantity: 2, estimatedUnitPricePaise, sourceMessageIds: [source]
    }));
    const result = await OrderProcessor.processBatch(env.DB, env, id, customer, mediaBody === undefined ? [id] : [id, `${id}-photo`]);
    const billed = result.status === 'placed' ? sqlite.prepare('SELECT raw_input_name, unit_price_paise FROM order_items WHERE order_id = ? ORDER BY rowid')
      .all(result.orderId).map(row => [row.raw_input_name, row.unit_price_paise]) : [];
    if (result.status === 'clarification_needed') sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(result.orderId);
    return [result.status, billed];
  };
  assert.deepEqual(await run('late-no', "Please send 2 Triphala. Actually, don't send Triphala", [['Triphala', 5000]]), ['other_handled', []]);
  assert.deepEqual(await run('late-yes', "Don't send Triphala. Send 2 Triphala", [['Triphala', 5000]]), ['placed', [['Triphala', 5000]]]);
  assert.deepEqual(await run('variant', "Don't send Herbal Sleep Balm. Send Herbal Sleep Balm Advanced",
    [['Herbal Sleep Balm', 5000], ['Herbal Sleep Balm Advanced', 9000]]), ['placed', [['Herbal Sleep Balm Advanced', 9000]]]);
  assert.deepEqual(await run('cross', 'Send 2 Blue Notebook. Send 2 Red Pen', [['Blue Pen', 5000], ['Red Pen', 9000]]),
    ['clarification_needed', []]);
  assert.deepEqual(await run('stock', 'Do you stock Triphala? Send 2 Dolo', [['Triphala', 5000], ['Dolo', 9000]]),
    ['placed', [['Dolo', 9000]]]);
  assert.deepEqual(await run('strength', 'Send Dolo 500 mcg', [['Dolo', 5000], ['Dolo 500 mg', 5000], ['Red Pen', 9000, 'strength-photo']], ''),
    ['clarification_needed', []]);
  assert.deepEqual(await run('duplicate-price', 'Herbal Elixir Rs. 1,500', [['Herbal Elixir', 150000], ['Herbal Elixir', 5000]]),
    ['placed', [['Herbal Elixir', 150000]]]);
  assert.deepEqual(await run('caption', '', [['Herbal Elixir', 5000, 'caption-photo']], 'Herbal Elixir Rs. 1,500'),
    ['clarification_needed', []]);
  assert.deepEqual(await run('blanket', 'Do not send anything in the image', [['Red Pen', 9000, 'blanket-photo']], ''),
    ['other_handled', []]);
});

test('negated order keeps a paired stock enquiry and dose reports never become purchases', () => {
  const classify = text => classifyConversationalBatch(conversation(text));
  assert.deepEqual(classify("Don't send 2 Triphala, do you stock Triphala Churna?"),
    { kind: 'menu', action: { mode: 'requested_product', product_name: 'Triphala Churna' } });
  for (const text of ['She takes 2 Dolo tablets for fever', 'Her dose: 2 tablets for fever']) {
    assert.equal(classify(text).kind, 'symptom');
  }
  for (const text of ['takes 2 Dolo tablets', 'Dose: 2 tablets']) assert.notEqual(classify(text).kind, 'purchase');
});

test('draft removal is durable; an unscoped quantity or mismatched standalone price cannot place a draft', async t => {
  const { sqlite, env } = setup(t);
  const now = Math.floor(Date.now() / 1000);
  const order = sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, notes, created_at, updated_at)
    VALUES (?, ?, ?, 'clarification_needed', ?, ?, ?)`);
  const item = sqlite.prepare(`INSERT INTO order_items
    (id, order_id, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise, price_source, gst_rate, created_at)
    VALUES (?, ?, ?, ?, 1, 150000, 0, 150000, 'demo_estimate', 0, ?)`);
  const seedDraft = (id, notes, names) => {
    order.run(id, customer, `original-${id}`, notes, now, now);
    names.forEach((name, index) => item.run(`${id}-${index}`, id, name, name, now));
  };
  let extracted = [];
  const model = t.mock.method(AIGatewayService, 'extract', async () => ({ intent: 'order', items: extracted, issues: [] }));
  const run = async (id, text, names, price) => {
    seedInput(sqlite, id, text);
    extracted = names.map(rawName => ({ rawName, quantity: 2, estimatedUnitPricePaise: price, sourceMessageIds: [id] }));
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  seedDraft('quantity-draft', 'Please clarify the quantity for "Triphala"; Please clarify the quantity for "Ashwagandha"', ['Triphala', 'Ashwagandha']);
  assert.equal((await run('bare-two', '2', ['Triphala', 'Ashwagandha'], 150000)).status, 'clarification_needed');
  assert.deepEqual(sqlite.prepare("SELECT quantity FROM order_items WHERE order_id = 'quantity-draft' ORDER BY rowid").all().map(row => row.quantity), [1, 1]);
  const calls = model.mock.callCount();
  assert.equal((await run('remove-triphala', "Don't send Triphala", [], 0)).status, 'clarification_needed');
  assert.equal(model.mock.callCount(), calls + 1);
  assert.deepEqual(sqlite.prepare("SELECT raw_input_name FROM order_items WHERE order_id = 'quantity-draft'").all().map(row => row.raw_input_name), ['Ashwagandha']);
  assert.ok(sqlite.prepare("SELECT cursor_id FROM admin_events WHERE cursor_id LIKE 'evt_draft_resolve_quantity-draft%'").get());
  const placed = await run('remaining-two', '2', ['Ashwagandha'], 150000);
  assert.equal(placed.status, 'placed');
  assert.deepEqual(sqlite.prepare("SELECT raw_input_name FROM order_items WHERE order_id = 'quantity-draft'").all().map(row => row.raw_input_name), ['Ashwagandha']);

  seedDraft('price-draft', 'Please clarify the price for "Herbal Elixir"', ['Herbal Elixir']);
  for (const [id, text] of [['rupee-price', '₹1,500'], ['rs-price', 'Rs. 1,500']]) {
    assert.equal((await run(id, text, ['Herbal Elixir'], 5000)).status, 'clarification_needed');
    assert.equal(sqlite.prepare("SELECT unit_price_paise FROM order_items WHERE order_id = 'price-draft'").get().unit_price_paise, 150000);
  }
  assert.equal((await run('remove-last', "Don't send Herbal Elixir", [], 0)).status, 'cancelled');
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM order_items WHERE order_id = 'price-draft'").get().n, 0);
});

test('markerless replay matches the full source set and expected order status (rejects superset and partial)', async t => {
  const { sqlite, env } = setup(t);
  const now = Math.floor(Date.now() / 1000);
  seedInput(sqlite, 'replay-a', 'first');
  seedInput(sqlite, 'replay-b', 'second');
  seedInput(sqlite, 'replay-c', 'third');
  const insert = sqlite.prepare(`INSERT INTO orders (id, customer_wa_id, batch_key, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const link = sqlite.prepare('INSERT INTO order_messages (order_id, message_id, created_at) VALUES (?, ?, ?)');
  for (const [id, status, offset, ids] of [
    ['superset', 'clarification_needed', 3, ['replay-a', 'replay-b', 'replay-c']],
    ['partial', 'clarification_needed', 1, ['replay-a']],
    ['wrong-status', 'placed', 2, ['replay-a', 'replay-b']]
  ]) {
    insert.run(id, customer, `original-${id}`, status, now + offset, now + offset);
    ids.forEach(message => link.run(id, message, now));
  }
  await OutboxService.enqueue(env.DB, { dedupeKey: 'out_clarification_replay', customerWaId: customer,
    payload: { to: customer, type: 'text', text: 'Clarify' } });
  // Superset, partial, and wrong-status must NOT hijack ['replay-a', 'replay-b']
  assert.deepEqual(await OrderProcessor.processBatch(env.DB, env, 'replay', customer, ['replay-a', 'replay-b']),
    { success: true, status: 'clarification_needed' });
  // Exact source set matches
  insert.run('correct', customer, 'original-correct', 'clarification_needed', now, now);
  ['replay-a', 'replay-b'].forEach(message => link.run('correct', message, now));
  assert.deepEqual(await OrderProcessor.processBatch(env.DB, env, 'replay', customer, ['replay-a', 'replay-b']),
    { success: true, orderId: 'correct', status: 'clarification_needed' });
  insert.run('exact', customer, 'replay', 'clarification_needed', now, now);
  const replay = () => OrderProcessor.processBatch(env.DB, env, 'replay', customer, ['replay-a', 'replay-b']);
  assert.equal((await replay()).orderId, 'correct', 'batch key alone is insufficient');
  for (const id of ['replay-a', 'replay-b', 'replay-c']) link.run('exact', id, now);
  assert.equal((await replay()).orderId, 'correct', 'batch key with a superset is insufficient');
  sqlite.prepare("DELETE FROM order_messages WHERE order_id = 'exact' AND message_id = 'replay-c'").run();
  sqlite.prepare("UPDATE orders SET status = 'placed' WHERE id = 'exact'").run();
  assert.equal((await replay()).orderId, 'correct', 'batch key with a different status is insufficient');
  sqlite.prepare("UPDATE orders SET status = 'clarification_needed' WHERE id = 'exact'").run();
  assert.deepEqual(await OrderProcessor.processBatch(env.DB, env, 'replay', customer, ['replay-a', 'replay-b']),
    { success: true, orderId: 'exact', status: 'clarification_needed' });
});

test('case-insensitive unitless purchases, past-intake exclusion, advice enquiries, and symptom negation reset', () => {
  const classify = (...texts) => classifyConversationalBatch(conversation(...texts));
  for (const text of ['2 triphala', '2 Triphala', 'Two Dolo', 'two dolo']) {
    assert.equal(classify(text).kind, 'purchase', text);
  }
  for (const text of [
    'I have fever; I took 2 tablets',
    'I took 2 tablets for fever',
    'I had 2 tablets for headache',
    'I take 2 tablets daily for fever',
    'Can you send 2 options for fever?',
    'I have fever for 2 days',
    'I want advice for fever',
    'I want some advice for fever',
    'I need a remedy for cough',
    'No fever, still coughing',
    'No fever, coughing since yesterday',
    'no fever, sneezing all day',
    'no fever, having headache',
    'Do you stock Triphala and I have fever'
  ]) {
    assert.equal(classify(text).kind, 'symptom', text);
  }
  for (const text of ['taking 2 capsules daily', 'using 2 drops', '2 suggestions', '2 choices', '2 remedies', '2 recommendations']) {
    assert.notEqual(classify(text).kind, 'purchase', text);
  }
  assert.deepEqual(classify('Do you stock Cold and Cough Syrup?'), {
    kind: 'menu',
    action: { mode: 'requested_product', product_name: 'Cold and Cough Syrup' }
  });
  const recentPrompt = [{ direction: 'outbound', body: PRODUCT_NAME_PROMPT }];
  for (const text of ['show menu', 'menu', 'browse products']) {
    assert.deepEqual(classifyConversationalBatch(conversation(text), recentPrompt), { kind: 'menu', action: { mode: 'full' } }, text);
  }
  assert.equal(classifyConversationalBatch(conversation('Can you send 2 options for fever?'), recentPrompt).kind, 'symptom');
  assert.equal(classify('Do you stock Triphala and my child has fever').kind, 'symptom');
  assert.equal(classify("Do you stock Triphala and I've had a fever?").kind, 'symptom');
  assert.equal(classify('She has fever and is on 2 tablets').kind, 'symptom');
  assert.equal(classify("She's on 2 tablets for fever").kind, 'symptom');
  assert.equal(classify('Her dose is 2 tablets for fever').kind, 'symptom');
  assert.equal(classify('prescribed 2 tablets for fever').kind, 'symptom');
  assert.equal(classify('No fever, cough or headache today').kind, 'unclassified');
  assert.equal(classify('No fever, cough or vomiting today').kind, 'unclassified');
  for (const text of ["Don't send 2 Triphala", 'Don’t send 2 Triphala', "Don't send 2 Triphala and 3 Dolo", "Don't send 2 Triphala or 3 Dolo", 'Do not order 2 Triphala', 'Cancel 2 Triphala']) {
    assert.equal(classify(text).kind, 'negated_order', text);
    assert.equal(classifyConversationalBatch(conversation(text), recentPrompt).kind, 'negated_order', `after prompt: ${text}`);
  }
  assert.equal(classify("Don't send 2 Triphala, send 3 Dolo").kind, 'purchase');
  assert.equal(classify("Don't send 2 Triphala, could you send 3 Dolo?").kind, 'purchase');
  assert.deepEqual(classifyConversationalBatch([browseTap, ...conversation('Hi')]), {
    kind: 'menu',
    action: { mode: 'full' },
    tap: true
  });
  assert.equal(classify('I have no fever, cough or headache').kind, 'unclassified');
  assert.equal(classify('no fever, still no cough').kind, 'unclassified');
});

test('"Cold and Cough Syrup" after PRODUCT_NAME_PROMPT resolves as requested_product', () => {
  const recent = [{ direction: 'outbound', body: PRODUCT_NAME_PROMPT }];
  const result = classifyConversationalBatch(conversation('Cold and Cough Syrup'), recent);
  assert.equal(result.kind, 'menu', 'product-form keyword must override symptom test');
  assert.deepEqual(result.action, { mode: 'requested_product', product_name: 'Cold and Cough Syrup' });
  for (const name of ['Herbal Pain Balm', 'Neem Oil', 'Triphala Churna', 'Ashwagandha Tablets', 'Tulsi Drops']) {
    const result = classifyConversationalBatch(conversation(name), recent);
    assert.equal(result.kind, 'menu', `${name} must resolve as requested_product`);
  }
});

test('"Do you stock Triphala?" + "I have fever" includes clinician safety notice', () => {
  const result = classifyConversationalBatch(conversation('Do you stock Triphala?', 'I have fever'));
  assert.equal(result.kind, 'symptom', 'coalesced enquiry+symptom must trigger symptom card for clinician safety');
});

test('negation scope: comma-separated symptoms in negated clause are all negated', () => {
  const classify = (...texts) => classifyConversationalBatch(conversation(...texts));
  assert.equal(classify('I have no fever, cough or headache').kind, 'unclassified');
  assert.equal(classify('no fever or cough').kind, 'unclassified');
  assert.equal(classify('no fever, but I have a cough').kind, 'symptom');
  assert.equal(classify('no fever and I have a cough').kind, 'symptom');
});

test('same-second messages preserve caller-supplied chronological order in buildRequest', async t => {
  const { env } = setup(t);
  const ts = Math.floor(Date.now() / 1000);
  const messages = [
    { id: 'z_msg', direction: 'inbound', type: 'text', body: 'First message', created_at: ts },
    { id: 'a_msg', direction: 'inbound', type: 'text', body: 'Second message', created_at: ts }
  ];
  const { userParts } = await AIGatewayService.buildRequest(env, { customerWaId: customer, messages });
  const text = userParts[0].text;
  const firstIdx = text.indexOf('First message');
  const secondIdx = text.indexOf('Second message');
  assert.ok(firstIdx >= 0 && secondIdx >= 0, 'both messages must be present in the prompt');
  assert.ok(firstIdx < secondIdx, 'First message must appear before Second message in the prompt (not sorted by id)');
});

test('Indian lakh/crore comma normalization, product-scoped cancel/remove, blanket media negation, and doctor/prescription intake', () => {
  assert.equal(normalizeOrderText('Rs. 1,50,000'), 'Rs 150000');
  assert.equal(normalizeOrderText('₹1,50,000'), '₹150000');
  assert.equal(normalizeOrderText('₹1,00,00,000.50'), '₹10000000.50');
  assert.equal(normalizeOrderText('Send 2 Blue Notebook, Red Pen'), 'Send 2 Blue Notebook, Red Pen');
  assert.equal(normalizeOrderText('Order 1,2,3'), 'Order 1,2,3');

  const classify = (...texts) => classifyConversationalBatch(conversation(...texts));
  for (const text of [
    'Cancel Triphala',
    'Remove Triphala',
    'Cancel it',
    'Remove it',
    'Cancel both',
    'Cancel them',
    "Don't send them",
    "Wait don't send Triphala",
    "Do not send what's in the image",
    "don't send the attachment",
    "don't send what's in the photo",
    "don't send what's in the picture"
  ]) {
    assert.equal(classify(text).kind, 'negated_order', text);
  }
  for (const text of [
    'Doctor told me to take 2 tablets',
    'prescribed me to take 2 tablets'
  ]) {
    assert.equal(classify(text).kind, 'symptom', text);
  }
});

test('zero-LLM deterministic tap fast path handles menu, product row, confirm and clear taps without AI', async t => {
  const { sqlite, env } = setup(t);
  const model = t.mock.method(AIGatewayService, 'extract', async () => {
    throw new Error('extract must not be called for deterministic taps');
  });
  const tap = async (id, replyId, type = 'button_reply') => {
    const message = parseWebhookAllEvents(ycloudReply(id, type, { id: replyId, title: 'Tap' })).messages[0];
    seedInput(sqlite, id, message.textBody, message.messageType, message.rawPayload);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  assert.equal((await tap('tap-full', 'vydy:menu:full')).status, 'menu_handled');
  assert.equal((await tap('tap-sid', 'vydy:menu:siddha')).status, 'menu_handled');
  assert.equal((await tap('tap-ayu', 'vydy:menu:ayurveda')).status, 'menu_handled');
  assert.equal((await tap('tap-req', 'vydy:menu:request')).status, 'menu_handled');
  const added = await tap('tap-pro', 'vydy:product:AYU-PRO-001', 'list_reply');
  assert.equal(added.status, 'clarification_needed');
  assert.equal((await tap('tap-confirm', 'vydy:cart:confirm')).status, 'placed');
  const added2 = await tap('tap-pro2', 'vydy:product:AYU-PRO-004', 'list_reply');
  assert.equal(added2.status, 'clarification_needed');
  assert.equal((await tap('tap-clear', 'vydy:cart:clear')).status, 'cancelled');
  assert.equal(model.mock.callCount(), 0);
});

test('safeReplyText preserves conversational words (available, have, offer, carry, sell, stock, feel free) while blocking prices and advice', () => {
  for (const reply of [
    'Hello! Feel free to browse what we offer, or ask which products are available.',
    'Happy to check what we have or carry in stock for you!',
    'Let me know which items we sell that you are looking for.'
  ]) {
    assert.equal(safeReplyText(reply, 'greeting'), reply);
    assert.equal(safeReplyText(reply, 'enquiry'), reply);
  }
  for (const blocked of [
    'It is yours for five hundred bucks.',
    'Total is two hundred rupees with free shipping.',
    'Get a free bottle with your order.',
    'Costs ₹150 per bottle.',
    'Your order is confirmed and on its way.'
  ]) {
    assert.equal(safeReplyText(blocked, 'enquiry'), undefined, blocked);
  }
  assert.match(safeReplyText('Swallow aspirin to ease the pain.', 'enquiry'), /qualified clinician/i);
});

test('PRODUCT_NAME_PROMPT accepts &, (), ., /; partial and form-suffix catalog lookup keeps Add to order and AI requested_product', async t => {
  const { env } = setup(t);
  const recentPrompt = [{ direction: 'outbound', body: PRODUCT_NAME_PROMPT }];
  for (const name of [
    'Sandalwood & Turmeric Ubtan Paste',
    'Brahmi Vati (60 tabs)',
    'Ksheerabala 101 / Tailam',
    'Vaidya No.1 / Tailam'
  ]) {
    const res = classifyConversationalBatch(conversation(name), recentPrompt);
    assert.deepEqual(res, { kind: 'menu', action: { mode: 'requested_product', product_name: name } }, name);
  }

  for (const [query, expectedSku, expectedName] of [
    ['Triphala powder', 'AYU-CLA-001', 'Triphala Churna'],
    ['Brahmi', 'AYU-CLA-003', 'Brahmi Vati'],
    ['Brahmi Vati (60 tabs)', 'AYU-CLA-003', 'Brahmi Vati'],
    ['Sandalwood & Turmeric Ubtan Paste', 'AYU-PRO-004', 'Sandalwood & Turmeric Ubtan Paste']
  ]) {
    const tool = await AIToolRegistry.execute(toolName, { mode: 'requested_product', product_name: query }, env);
    assert.equal(tool.success, true);
    const card = tool.result.messages[0].interactive;
    assert.ok(card.body.text.includes(expectedName), `${query} -> ${expectedName}`);
    assert.deepEqual(card.action.buttons.map(b => b.reply), [
      { id: `vydy:product:${expectedSku}`, title: 'Add to order' },
      { id: 'vydy:menu:full', title: 'Browse Products' },
      { id: 'vydy:menu:request', title: 'Request a Product' }
    ]);
  }

  delete env.AI_GATEWAY_API_KEY;
  env.AI = {
    run: async () => ({
      response: JSON.stringify({
        intent: 'enquiry',
        items: [],
        issues: [],
        replyText: 'Let me check what we have available for that product.',
        menuAction: { mode: 'requested_product', product_name: 'Brahmi Vati' }
      })
    })
  };
  const extracted = await AIGatewayService.extract(env, {
    customerWaId: customer,
    messages: conversation('Can you check if Brahmi is stocked?')
  });
  assert.equal(extracted.menuAction?.mode, 'requested_product');
  assert.equal(extracted.menuAction?.product_name, 'Brahmi Vati');
  assert.match(extracted.menuMessages[0].body.text, /^Let me check what we have available[\s\S]*Brahmi Vati\n₹350/);
  assert.equal(extracted.menuMessages[0].action.buttons[0].reply.id, 'vydy:product:AYU-CLA-003');
});

test('selectionCart supports natural count units, concise acks, combined remove+add, and non-catalog AI fallback', async t => {
  const { sqlite, env } = setup(t);
  let extractCalls = 0;
  t.mock.method(AIGatewayService, 'extract', async (_env, input) => {
    extractCalls++;
    const body = input.messages.map(m => m.body).join(' ');
    if (body.includes('Unlisted Syrup')) {
      return {
        intent: 'order',
        items: [{ rawName: 'Unlisted Syrup', quantity: 2, estimatedUnitPricePaise: 15000, sourceMessageIds: [input.messages[0].id] }],
        issues: []
      };
    }
    if (body.includes('Dolo 650')) {
      return {
        intent: 'order',
        items: [{ rawName: 'Dolo 650', quantity: 2, estimatedUnitPricePaise: 3000, sourceMessageIds: [input.messages[0].id] }],
        issues: []
      };
    }
    return { intent: 'other', items: [], issues: [] };
  });

  const tapAdd = async (id, sku) => {
    const raw = metaReply(id, 'list_reply', { id: `vydy:product:${sku}`, title: 'Add item' });
    seedInput(sqlite, id, 'Add item', 'interactive', JSON.stringify(raw));
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const sendText = (id, body) => {
    seedInput(sqlite, id, body);
    return OrderProcessor.processBatch(env.DB, env, id, customer, [id]);
  };
  const cartRows = orderId => sqlite.prepare('SELECT sku, raw_input_name, quantity FROM order_items WHERE order_id = ? ORDER BY rowid').all(orderId)
    .map(r => [r.sku ?? r.raw_input_name, r.quantity]);

  const cart = await tapAdd('sc-start', 'SID-CLA-001');
  assert.equal(cart.status, 'clarification_needed');

  // Natural count units & partial/form-suffix matching (zero LLM)
  const bottles = await sendText('sc-bottles', 'Add 2 bottles of Triphala powder');
  assert.equal(bottles.status, 'clarification_needed');
  const tabs = await sendText('sc-tabs', 'Add 2 tabs of Brahmi');
  assert.equal(tabs.status, 'clarification_needed');
  assert.equal(extractCalls, 0);
  assert.deepEqual(cartRows(cart.orderId), [
    ['SID-CLA-001', 1],
    ['AYU-CLA-001', 2],
    ['AYU-CLA-003', 2]
  ]);

  // Concise polite acknowledgment without spamming the full list
  const ack = await sendText('sc-ack', 'thanks');
  assert.equal(ack.status, 'menu_handled');
  assert.equal(extractCalls, 0);
  const ackPayload = JSON.parse(sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(ack.outboxIds[0]).payload_json);
  assert.ok(ackPayload.interactive.body.text.length < 120);
  assert.doesNotMatch(ackPayload.interactive.body.text, /Current selection/);

  // Combined remove + catalog add (zero LLM)
  const swap = await sendText('sc-swap', 'remove Kabasura and add 2 boxes of Chyawanprash');
  assert.equal(swap.status, 'clarification_needed');
  assert.equal(extractCalls, 0);
  assert.deepEqual(cartRows(cart.orderId), [
    ['AYU-CLA-001', 2],
    ['AYU-CLA-003', 2],
    ['AYU-CLA-006', 2]
  ]);

  // Non-catalog addition mixed with catalog addition falls back cleanly to AI
  const mixedNonCatalog = await sendText('sc-mixed-nc', 'Add 1 Chyawanprash Awaleha and 2 Unlisted Syrup');
  assert.equal(mixedNonCatalog.status, 'clarification_needed');
  assert.equal(extractCalls, 1);
  assert.deepEqual(cartRows(cart.orderId), [
    ['AYU-CLA-001', 2],
    ['AYU-CLA-003', 2],
    ['AYU-CLA-006', 3],
    ['Unlisted Syrup', 2]
  ]);

  // Combined remove + non-catalog add
  const swapNonCatalog = await sendText('sc-swap-nc', 'remove Triphala and add 2 Dolo 650');
  assert.equal(swapNonCatalog.status, 'clarification_needed');
  assert.equal(extractCalls, 2);
  assert.deepEqual(cartRows(cart.orderId), [
    ['AYU-CLA-003', 2],
    ['AYU-CLA-006', 3],
    ['Unlisted Syrup', 2],
    ['Dolo 650', 2]
  ]);

  // Confirm Order places one combined bill with both catalog and non-catalog items (zero LLM)
  const confirmMsg = parseWebhookAllEvents(metaReply('sc-confirm', 'button_reply', { id: 'vydy:cart:confirm', title: 'Confirm Order' })).messages[0];
  seedInput(sqlite, 'sc-confirm', confirmMsg.textBody, confirmMsg.messageType, confirmMsg.rawPayload);
  const placed = await OrderProcessor.processBatch(env.DB, env, 'sc-confirm', customer, ['sc-confirm']);
  assert.equal(placed.status, 'placed');
  assert.equal(placed.orderId, cart.orderId);
  assert.equal(extractCalls, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM private_bills').get().n, 1);
});

test('YCloud outbox dispatch saves wamid and status webhook updates messages.status via externalId, s.id, or wamid', async t => {
  const { sqlite, env } = setup(t);
  env.ALLOW_UNSIGNED_WEBHOOKS = 'true';
  const enq = await OutboxService.enqueue(env.DB, {
    dedupeKey: 'yc-status-test',
    customerWaId: customer,
    payload: { to: customer, type: 'text', text: 'Hello from Vydy' }
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'yc_msg_101',
    wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQkJC',
    status: 'accepted'
  }));
  const dispatch = await OutboxService.processById(env.DB, env, enq.id);
  assert.equal(dispatch.outcome, 'sent');
  assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'yc_msg_101'").get().status, 'accepted');
  const savedOutbox = sqlite.prepare('SELECT payload_json FROM outbox WHERE id = ?').get(enq.id);
  assert.equal(JSON.parse(savedOutbox.payload_json).providerWamid, 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQkJC');

  const app = new Hono();
  app.post('/webhook', handleWebhookPost);

  // 1. YCloud webhook arrives with wamid + externalId -> updates messages.status to 'delivered'
  const deliveredRes = await app.request('/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'whatsapp.message.updated',
      whatsappMessage: {
        id: 'yc_msg_101',
        wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQkJC',
        externalId: enq.id,
        status: 'delivered'
      }
    })
  }, env);
  assert.equal(deliveredRes.status, 200);
  assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'yc_msg_101'").get().status, 'delivered');

  // 2. Subsequent webhook arrives WITHOUT externalId, using wamid -> updates messages.status to 'read'
  const readRes = await app.request('/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'whatsapp.message.updated',
      whatsappMessage: {
        wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQkJC',
        status: 'read'
      }
    })
  }, env);
  assert.equal(readRes.status, 200);
  assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'yc_msg_101'").get().status, 'read');
});
