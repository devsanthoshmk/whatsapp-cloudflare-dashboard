import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.ts';
import {
  FLOW_DATA_API_VERSION,
  FLOW_INITIAL_SCREEN,
  FLOW_SUCCESS_SCREEN,
  buildFlowNavigatePayload,
  loadActiveCatalogFlowOptions
} from '../src/handlers/flow.ts';
import { hmacSha256Hex } from '../src/handlers/webhook.ts';

function setupDb(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of ['0001_initial_schema', '0002_ai_billing_and_vector_rag']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }

  function prepare(sql, values = []) {
    const bindings = /\?\d/.test(sql)
      ? [Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value]))]
      : values;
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

  return { sqlite, env: { DB } };
}

async function postFlow(body, env, headers = {}) {
  const req = new Request('https://example.test/whatsapp/flow', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return worker.fetch(req, env);
}

test('docs/whatsapp-product-flow.json is valid Flow v5.0 with single terminal PRODUCT_SELECT screen', () => {
  const flowJson = JSON.parse(readFileSync(new URL('../docs/whatsapp-product-flow.json', import.meta.url), 'utf8'));

  assert.equal(flowJson.version, '5.0');
  assert.equal(flowJson.data_api_version, '3.0');
  assert.deepEqual(flowJson.routing_model, {
    PRODUCT_SELECT: []
  });
  assert.equal(flowJson.screens.length, 1);

  const [selectScreen] = flowJson.screens;
  assert.equal(selectScreen.id, 'PRODUCT_SELECT');
  assert.equal(selectScreen.terminal, true);
  assert.equal(selectScreen.success, true);
  assert.equal(selectScreen.refresh_on_back, true);
  assert.ok(selectScreen.data.siddha_options);
  assert.ok(selectScreen.data.ayurveda_options);

  const children = selectScreen.layout.children.find(component => component.type === 'Form').children;
  const siddhaGroup = children.find(c => c.name === 'siddha_items');
  const ayurvedaGroup = children.find(c => c.name === 'ayurveda_items');
  const extraInput = children.find(c => c.name === 'extra_request');
  const quantitiesInput = children.find(c => c.name === 'quantities');
  const notesField = children.find(c => c.name === 'notes');
  const footer = children.find(c => c.type === 'Footer');

  assert.equal(siddhaGroup.type, 'CheckboxGroup');
  assert.equal(siddhaGroup['data-source'], '${data.siddha_options}');
  assert.equal(siddhaGroup.required, false);
  assert.equal(ayurvedaGroup.type, 'CheckboxGroup');
  assert.equal(ayurvedaGroup['data-source'], '${data.ayurveda_options}');
  assert.equal(ayurvedaGroup.required, false);

  assert.equal(extraInput.type, 'TextInput');
  assert.equal(extraInput.required, false);
  assert.ok(extraInput.label.length <= 20);

  assert.equal(quantitiesInput.type, 'TextInput');
  assert.equal(quantitiesInput.required, false);
  assert.ok(quantitiesInput.label.length <= 20);

  assert.equal(notesField.type, 'TextArea');
  assert.equal(notesField.required, false);
  assert.ok(notesField.label.length <= 20);

  assert.equal(footer['on-click-action'].name, 'data_exchange');
  assert.ok(footer.label.length <= 35);
  assert.deepEqual(footer['on-click-action'].payload, {
    siddha_items: '${form.siddha_items}',
    ayurveda_items: '${form.ayurveda_items}',
    extra_request: '${form.extra_request}',
    quantities: '${form.quantities}',
    notes: '${form.notes}'
  });
});

test('POST /whatsapp/flow handles ping, INIT, BACK, and D1 active catalog filtering', async t => {
  const { sqlite, env } = setupDb(t);

  const pingRes = await postFlow({ version: '3.0', action: 'ping' }, env);
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), {
    version: FLOW_DATA_API_VERSION,
    data: { status: 'active' }
  });

  const initRes = await postFlow({ version: '3.0', action: 'INIT', flow_token: 'tok_init_1' }, env);
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.version, FLOW_DATA_API_VERSION);
  assert.equal(initJson.screen, FLOW_INITIAL_SCREEN);

  const { siddha_options, ayurveda_options } = initJson.data;
  assert.equal(siddha_options.length, 5);
  assert.equal(ayurveda_options.length, 16);
  assert.ok(siddha_options.every(o => o.id.startsWith('SID-') && typeof o.title === 'string' && o.title.length <= 30));
  assert.ok(ayurveda_options.every(o => o.id.startsWith('AYU-') && typeof o.title === 'string' && o.title.length <= 30));

  // Deactivate one Siddha item and zero stock on one Ayurveda item; BACK should reflect live D1 state
  sqlite.exec("UPDATE product_catalog SET is_active = 0 WHERE sku = 'SID-CLA-001'");
  sqlite.exec("UPDATE product_catalog SET stock_quantity = 0 WHERE sku = 'AYU-CLA-001'");

  const backRes = await postFlow({
    version: '3.0',
    action: 'BACK',
    screen: FLOW_INITIAL_SCREEN,
    flow_token: 'tok_init_1'
  }, env);
  assert.equal(backRes.status, 200);
  const backJson = await backRes.json();
  assert.equal(backJson.screen, FLOW_INITIAL_SCREEN);
  assert.equal(backJson.data.siddha_options.some(o => o.id === 'SID-CLA-001'), false);
  assert.equal(backJson.data.ayurveda_options.some(o => o.id === 'AYU-CLA-001'), false);
  assert.equal(backJson.data.siddha_options.length, 4);
  assert.equal(backJson.data.ayurveda_options.length, 15);

  // Outbound navigate helper matches live active D1 catalog contract
  const navPayload = await buildFlowNavigatePayload(env.DB);
  assert.deepEqual(navPayload, {
    screen: FLOW_INITIAL_SCREEN,
    data: await loadActiveCatalogFlowOptions(env.DB)
  });
  assert.deepEqual(navPayload.data, backJson.data);
});

test('POST /whatsapp/flow validates non-empty selection/custom text and returns SUCCESS directly from PRODUCT_SELECT', async t => {
  const { env } = setupDb(t);
  const flowToken = 'vydy_flow_tok_987654';

  // Empty submission (or only quantities/notes with no selection or extra_request) stays on PRODUCT_SELECT
  for (const emptyData of [
    {},
    { siddha_items: [], ayurveda_items: [], extra_request: '   ', quantities: '', notes: '' },
    { siddha_items: [], ayurveda_items: [], extra_request: '', quantities: '2 bottles', notes: 'urgent' }
  ]) {
    const emptyRes = await postFlow({
      version: '3.0',
      action: 'data_exchange',
      screen: FLOW_INITIAL_SCREEN,
      flow_token: flowToken,
      data: emptyData
    }, env);
    assert.equal(emptyRes.status, 200);
    const emptyJson = await emptyRes.json();
    assert.equal(emptyJson.version, FLOW_DATA_API_VERSION);
    assert.equal(emptyJson.screen, FLOW_INITIAL_SCREEN);
    assert.match(emptyJson.data.error_message, /select at least one/i);
    assert.equal(emptyJson.data.siddha_options.length, 5);
    assert.equal(emptyJson.data.ayurveda_options.length, 16);
  }

  // Valid PRODUCT_SELECT submission returns SUCCESS directly with extension_message_response.params and flow_token
  const submitRes = await postFlow({
    version: '3.0',
    action: 'data_exchange',
    screen: FLOW_INITIAL_SCREEN,
    flow_token: flowToken,
    data: {
      siddha_items: ['SID-CLA-001', 'SID-CLA-001'],
      ayurveda_items: ['AYU-CLA-001'],
      extra_request: '  Eladi Chooranam  ',
      quantities: 'Kabasura Kudineer Chooranam: 1, Triphala Churna: 2',
      notes: 'Deliver after 5pm'
    }
  }, env);
  assert.equal(submitRes.status, 200);
  const submitJson = await submitRes.json();
  assert.deepEqual(submitJson, {
    version: FLOW_DATA_API_VERSION,
    screen: FLOW_SUCCESS_SCREEN,
    data: {
      extension_message_response: {
        params: {
          flow_token: flowToken,
          siddha_items: ['SID-CLA-001'],
          ayurveda_items: ['AYU-CLA-001'],
          extra_request: 'Eladi Chooranam',
          quantities: 'Kabasura Kudineer Chooranam: 1, Triphala Churna: 2',
          notes: 'Deliver after 5pm'
        }
      }
    }
  });

  // Reject oversize input instead of silently dropping selected items.
  const oversize = Array.from({ length: 30 }, (_, i) => `SKU-${i + 1}`);
  const oversizeRes = await postFlow({
    action: 'data_exchange', screen: FLOW_INITIAL_SCREEN, data: { selected_products: oversize }
  }, env);
  const oversizeJson = await oversizeRes.json();
  assert.equal(oversizeJson.screen, FLOW_INITIAL_SCREEN);
  assert.equal(oversizeJson.data.has_error, true);

  // Custom text alone (extra_request) or selected_products is also accepted.
  const customRes = await postFlow({
    version: '3.0',
    action: 'data_exchange',
    screen: FLOW_INITIAL_SCREEN,
    flow_token: 'tok_custom',
    data: {
      selected_products: ['SKU-1'],
      extra_request: 'Custom herbal tea'
    }
  }, env);
  assert.equal(customRes.status, 200);
  const customJson = await customRes.json();
  assert.equal(customJson.screen, FLOW_SUCCESS_SCREEN);
  assert.equal(customJson.data.extension_message_response.params.flow_token, 'tok_custom');
  assert.deepEqual(customJson.data.extension_message_response.params.selected_products, ['SKU-1']);
  assert.equal(customJson.data.extension_message_response.params.extra_request, 'Custom herbal tea');
});

test('POST /whatsapp/flow rejects malformed JSON, encrypted payloads, unsupported actions, unknown screens, and bad signatures', async t => {
  const { env } = setupDb(t);

  assert.equal((await postFlow('{bad json', env)).status, 400);
  assert.equal((await postFlow({ encrypted_flow_data: 'abc', encrypted_aes_key: 'def', initial_vector: 'ghi' }, env)).status, 400);
  assert.equal((await postFlow({ version: '3.0', action: 'UNKNOWN' }, env)).status, 400);
  assert.equal((await postFlow({ version: '3.0', action: 'data_exchange', screen: 'ORDER_DETAILS', data: { extra_request: 'x' } }, env)).status, 400);

  const signedEnv = { ...env, META_APP_SECRET: 'flow_test_secret' };
  const payload = JSON.stringify({ version: '3.0', action: 'ping' });
  const badSig = await postFlow(payload, signedEnv, { 'X-Hub-Signature-256': 'sha256=deadbeef' });
  assert.equal(badSig.status, 401);

  const validSig = await hmacSha256Hex('flow_test_secret', payload);
  const goodSig = await postFlow(payload, signedEnv, { 'X-Hub-Signature-256': `sha256=${validSig}` });
  assert.equal(goodSig.status, 200);
  assert.deepEqual(await goodSig.json(), { version: '3.0', data: { status: 'active' } });
});
