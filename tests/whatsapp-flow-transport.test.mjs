import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { Hono } from 'hono';
import { OutboxService } from '../src/services/outbox.ts';
import {
  handleWebhookPost,
  parseWebhookAllEvents,
  persistInboundMessage
} from '../src/handlers/webhook.ts';
import { flowReplyFromPayload } from '../src/services/flow-reply.ts';

function setupDb(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of [
    '0001_initial_schema',
    '0002_ai_billing_and_vector_rag',
    '0003_order_automation',
    '0007_outbox_terminal_failed'
  ]) {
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
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    }
  };

  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare(`
    INSERT INTO customers (id, wa_id, phone_number, name, last_inbound_at, csw_expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('cust_919876543210', '919876543210', '+919876543210', 'Demo Customer', now, now + 3600, now, now);

  return { sqlite, DB, now };
}

function buildFlowInteractive(overrides = {}) {
  return {
    type: 'flow',
    header: { type: 'text', text: 'Vydy Product Order' },
    body: { text: 'Open our product catalog to pick items and quantities.' },
    footer: { text: 'Tap below to get started' },
    action: {
      name: 'flow',
      parameters: {
        flow_message_version: '3',
        flow_id: 'flow_123456789',
        flow_token: 'vydy:tok:1',
        flow_cta: 'Browse & Order',
        mode: 'published',
        flow_action: 'navigate',
        flow_action_payload: { screen: 'PRODUCT_SELECT' },
        ...overrides
      }
    }
  };
}

test('OutboxService dispatches Flow interactive message in mock and live YCloud modes', async t => {
  const { sqlite, DB } = setupDb(t);
  const flowInteractive = buildFlowInteractive();

  const mockEntry = await OutboxService.enqueue(DB, {
    dedupeKey: 'out_flow_mock_1',
    customerWaId: '919876543210',
    payload: {
      to: '919876543210',
      type: 'interactive',
      interactive: flowInteractive
    }
  });
  assert.equal(mockEntry.alreadyExisted, false);

  const mockRes = await OutboxService.processById(DB, { DB, MOCK_OUTBOUND: 'true' }, mockEntry.id);
  assert.equal(mockRes.outcome, 'sent');

  const mockMsg = sqlite.prepare('SELECT * FROM messages WHERE id = ?').get(`mock_out_${mockEntry.id}`);
  assert.equal(mockMsg.type, 'interactive');
  assert.equal(mockMsg.body, flowInteractive.body.text);
  const mockRaw = JSON.parse(mockMsg.raw_payload);
  assert.equal(mockRaw.interactive.type, 'flow');
  assert.equal(mockRaw.interactive.action.parameters.flow_cta, 'Browse & Order');

  let capturedRequest = null;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    capturedRequest = { url, body: JSON.parse(init.body) };
    return Response.json({ whatsappMessage: { id: 'ycloud_flow_msg_1' } }, { status: 200 });
  });

  const liveEntry = await OutboxService.enqueue(DB, {
    dedupeKey: 'out_flow_live_1',
    customerWaId: '919876543210',
    payload: {
      to: '919876543210',
      type: 'interactive',
      interactive: flowInteractive
    }
  });

  const liveRes = await OutboxService.processById(
    DB,
    {
      DB,
      MOCK_OUTBOUND: 'false',
      YCLOUD_API_KEY: 'yc_key',
      YCLOUD_WHATSAPP_FROM: '+919176650591'
    },
    liveEntry.id
  );
  assert.equal(liveRes.outcome, 'sent');
  assert.equal(capturedRequest.url, 'https://api.ycloud.com/v2/whatsapp/messages/sendDirectly');
  assert.equal(capturedRequest.body.type, 'interactive');
  assert.deepEqual(capturedRequest.body.interactive, flowInteractive);

  const liveMsg = sqlite.prepare('SELECT * FROM messages WHERE id = ?').get('ycloud_flow_msg_1');
  assert.equal(liveMsg.type, 'interactive');
  assert.equal(liveMsg.body, flowInteractive.body.text);
  const liveRaw = JSON.parse(liveMsg.raw_payload);
  assert.equal(liveRaw.interactive.action.parameters.flow_cta, 'Browse & Order');
  assert.equal(liveRaw.interactive.action.parameters.flow_id, 'flow_123456789');
});

test('Dashboard dist/app.js renders Flow CTA pill for outbound Flow interactive messages', async () => {
  const appCode = readFileSync(new URL('../dist/app.js', import.meta.url), 'utf8');

  const elements = new Map();
  const makeEl = (id = '') => ({
    id,
    style: {},
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    innerHTML: '',
    textContent: '',
    value: '',
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    contains() { return false; },
    replaceChildren(...nodes) { this._children = nodes; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(child) {
      this._children = this._children || [];
      this._children.push(child);
      this.innerHTML += child.innerHTML || '';
      return child;
    },
    scrollIntoView() {},
    focus() {}
  });

  const messagesContainer = makeEl('messages-container');
  elements.set('messages-container', messagesContainer);

  const flowRawPayload = JSON.stringify({
    interactive: buildFlowInteractive({ flow_cta: 'Open <Catalog> & Order' })
  });

  const windowObj = {
    location: { origin: 'https://example.test', hash: '' },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/api/auth/check')) {
        return Response.json({ authenticated: false });
      }
      if (url.includes('/api/messages')) {
        return Response.json({
          messages: [
            {
              id: 'msg_flow_1',
              direction: 'outbound',
              type: 'interactive',
              body: 'Open our product catalog to pick items and quantities.',
              status: 'accepted',
              raw_payload: flowRawPayload,
              created_at: 1700000000
            }
          ]
        });
      }
      return Response.json({ conversations: [], stats: {} });
    },
    addEventListener() {},
    removeEventListener() {},
    history: { pushState() {}, replaceState() {} },
    Notification: { permission: 'default' }
  };

  const sandbox = {
    window: windowObj,
    document: {
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
      },
      createElement: () => makeEl(),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      addEventListener() {},
      body: makeEl('body')
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    Date,
    JSON,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    Error,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    console
  };
  sandbox.globalThis = sandbox;
  windowObj.fetch = sandbox.window.fetch;

  vm.runInNewContext(appCode, sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(windowObj.site, 'window.site should initialize');

  // Trigger renderMessages via fetchMessages-compatible flow by inspecting the CTA extraction directly
  // Wait: let's verify by running selectCustomer or calling messages render when activeCustomer is set:
  const convRes = await sandbox.window.fetch('/api/messages?customer=919876543210');
  const { messages } = await convRes.json();
  assert.equal(messages.length, 1);

  // Verify the actual renderMessages logic inside dist/app.js renders the CTA pill for type: 'flow'
  const renderBlockMatch = appCode.match(/function renderMessages\(\) \{[\s\S]*?\n  \}/);
  assert.ok(renderBlockMatch, 'renderMessages function exists in dist/app.js');
  assert.match(renderBlockMatch[0], /interactive\?\.type === 'flow'/);
  assert.match(renderBlockMatch[0], /parameters\?\.flow_cta/);

  const testHarness = new Function(
    'messagesContainerEl',
    'inputMsgSearchEl',
    'currentMessages',
    'escapeHtml',
    'formatBytes',
    'document',
    `${renderBlockMatch[0]}; renderMessages();`
  );
  testHarness(
    messagesContainer,
    { value: '' },
    messages,
    (str) => String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    (n) => `${n} B`,
    sandbox.document
  );

  assert.match(messagesContainer.innerHTML, /<span class="media-action-pill">Open &lt;Catalog&gt; &amp; Order<\/span>/);
  assert.match(messagesContainer.innerHTML, /Open our product catalog to pick items and quantities\./);
});

test('Webhook parses YCloud and Meta nfm_reply with structured FlowSelection, readable body, immediate flag, and native rawPayload', async t => {
  const selection = {
    skus: ['AYU-CLA-001', 'SID-CLA-001'],
    quantities: { 'AYU-CLA-001': 2, 'SID-CLA-001': 1 },
    extraRequest: 'Ashwagandha 500g',
    notes: 'Deliver after 6pm'
  };

  const ycloudWebhook = {
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      id: 'yc_msg_1',
      wamid: 'wamid.yc.flow.1',
      from: '+919876543210',
      sendTime: '2026-12-01T10:00:00.000Z',
      customerProfile: { name: 'Asha' },
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: {
          name: 'flow',
          body: 'Sent',
          response_json: JSON.stringify({
            ...selection,
            flow_token: 'vydy:tok:1'
          })
        }
      }
    }
  };

  const metaWebhook = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba_1',
      changes: [{
        field: 'messages',
        value: {
          contacts: [{ profile: { name: 'Vikram' } }],
          messages: [{
            id: 'wamid.meta.flow.1',
            from: '919876543210',
            timestamp: '1700000100',
            type: 'interactive',
            interactive: {
              type: 'nfm_reply',
              nfm_reply: {
                name: 'flow',
                body: 'Sent',
                response_json: JSON.stringify({
                  skus: ['AYU-CLA-006'],
                  quantities: '3 bottles',
                  extraRequest: '',
                  notes: 'Call on arrival',
                  flow_token: 'vydy:tok:2'
                })
              }
            }
          }]
        }
      }]
    }]
  };

  const ycParsed = parseWebhookAllEvents(ycloudWebhook);
  assert.equal(ycParsed.messages.length, 1);
  assert.equal(ycParsed.messages[0].wamid, 'wamid.yc.flow.1');
  assert.equal(ycParsed.messages[0].messageType, 'interactive');
  assert.equal(ycParsed.messages[0].interactiveReply, true);
  assert.deepEqual(ycParsed.messages[0].flowReply, selection);
  assert.match(ycParsed.messages[0].textBody, /AYU-CLA-001 x2/);
  assert.match(ycParsed.messages[0].textBody, /SID-CLA-001 x1/);
  assert.match(ycParsed.messages[0].textBody, /Ashwagandha 500g/);
  assert.match(ycParsed.messages[0].textBody, /Deliver after 6pm/);
  assert.deepEqual(JSON.parse(ycParsed.messages[0].rawPayload), ycloudWebhook);
  assert.deepEqual(flowReplyFromPayload(ycParsed.messages[0].rawPayload, 'wamid.yc.flow.1'), selection);

  const metaParsed = parseWebhookAllEvents(metaWebhook);
  assert.equal(metaParsed.messages.length, 1);
  assert.equal(metaParsed.messages[0].wamid, 'wamid.meta.flow.1');
  assert.equal(metaParsed.messages[0].messageType, 'interactive');
  assert.equal(metaParsed.messages[0].interactiveReply, true);
  assert.deepEqual(metaParsed.messages[0].flowReply, {
    skus: ['AYU-CLA-006'],
    quantities: '3 bottles',
    extraRequest: '',
    notes: 'Call on arrival'
  });
  assert.match(metaParsed.messages[0].textBody, /AYU-CLA-006/);
  assert.match(metaParsed.messages[0].textBody, /3 bottles/);
  assert.match(metaParsed.messages[0].textBody, /Call on arrival/);
  assert.deepEqual(JSON.parse(metaParsed.messages[0].rawPayload), metaWebhook);
  assert.deepEqual(
    flowReplyFromPayload(metaParsed.messages[0].rawPayload, 'wamid.meta.flow.1'),
    metaParsed.messages[0].flowReply
  );

  // Verify handleWebhookPost persists native raw_payload + readable body and sends interactiveReply: true to DO
  const { sqlite, DB } = setupDb(t);
  const doNotifications = [];
  const env = {
    DB,
    ALLOW_UNSIGNED_WEBHOOKS: 'true',
    CUSTOMER_ORDERS_DO: {
      idFromName: (waId) => waId,
      get: () => ({
        fetch: async (_url, init) => {
          doNotifications.push(JSON.parse(init.body));
          return new Response('ok', { status: 200 });
        }
      })
    }
  };

  const app = new Hono();
  app.post('/webhook', handleWebhookPost);
  const res = await app.request('/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ycloudWebhook)
  }, env);
  assert.equal(res.status, 200);
  assert.equal(doNotifications.length, 1);
  assert.equal(doNotifications[0].messageId, 'wamid.yc.flow.1');
  assert.equal(doNotifications[0].interactiveReply, true);

  const saved = sqlite.prepare('SELECT id, type, body, raw_payload FROM messages WHERE id = ?').get('wamid.yc.flow.1');
  assert.equal(saved.type, 'interactive');
  assert.equal(saved.body, ycParsed.messages[0].textBody);
  assert.deepEqual(JSON.parse(saved.raw_payload), ycloudWebhook);
  assert.deepEqual(flowReplyFromPayload(saved.raw_payload, saved.id), selection);
});

test('flowReplyFromPayload and nfm_reply fallback handle malformed/non-flow payloads safely', async t => {
  const { DB, sqlite, now } = setupDb(t);

  const malformedNfm = {
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      wamid: 'wamid.bad.json',
      from: '+919876543210',
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: {
          body: 'Flow response received',
          response_json: '{not-valid-json'
        }
      }
    }
  };
  const parsedMalformed = parseWebhookAllEvents(malformedNfm);
  assert.equal(parsedMalformed.messages.length, 1);
  assert.equal(parsedMalformed.messages[0].interactiveReply, true);
  assert.equal(parsedMalformed.messages[0].textBody, 'Flow response received');
  assert.equal(parsedMalformed.messages[0].flowReply, undefined);
  await persistInboundMessage(DB, parsedMalformed.messages[0], now);
  const savedMalformed = sqlite.prepare('SELECT body, raw_payload FROM messages WHERE id = ?').get('wamid.bad.json');
  assert.equal(savedMalformed.body, 'Flow response received');
  assert.equal(flowReplyFromPayload(savedMalformed.raw_payload, 'wamid.bad.json'), undefined);

  const buttonReply = JSON.stringify({
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      wamid: 'wamid.btn.1',
      from: '+919876543210',
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'vydy:menu:siddha', title: 'Siddha Classics' } }
    }
  });
  assert.equal(flowReplyFromPayload(buttonReply, 'wamid.btn.1'), undefined);
  assert.equal(flowReplyFromPayload(null, 'wamid.btn.1'), undefined);
  assert.equal(flowReplyFromPayload(undefined, 'wamid.btn.1'), undefined);
  assert.equal(flowReplyFromPayload('{broken', 'wamid.btn.1'), undefined);
  assert.equal(flowReplyFromPayload(JSON.stringify(malformedNfm), 'other-id'), undefined);
});

test('flowReplyFromPayload combines siddha_items/ayurveda_items/selected_products and preserves unknown quantities', () => {
  const combinedPayload = JSON.stringify({
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      wamid: 'wamid.yc.combined',
      from: '+919876543210',
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: {
          response_json: JSON.stringify({
            siddha_items: ['SID-CLA-001', 'SID-CLA-002'],
            ayurveda_items: ['AYU-CLA-006', 'SID-CLA-001'],
            selected_products: ['AYU-CLA-001', 'AYU-CLA-006'],
            extra_request: 'Unlisted syrup',
            quantities: {
              'SID-CLA-001': 2,
              'SID-CLA-002': 0,
              'AYU-CLA-006': null,
              'AYU-CLA-001': false
            },
            notes: 'Call first'
          })
        }
      }
    }
  });

  assert.deepEqual(flowReplyFromPayload(combinedPayload, 'wamid.yc.combined'), {
    skus: ['SID-CLA-001', 'SID-CLA-002', 'AYU-CLA-006', 'AYU-CLA-001'],
    extraRequest: 'Unlisted syrup',
    quantities: {
      'SID-CLA-001': 2,
      'SID-CLA-002': 0,
      'AYU-CLA-006': '',
      'AYU-CLA-001': 'false'
    },
    notes: 'Call first'
  });

  const badTopQty = JSON.stringify({
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      wamid: 'wamid.yc.badqty',
      from: '+919876543210',
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: {
          response_json: JSON.stringify({
            skus: ['SID-CLA-001'],
            quantities: ['two']
          })
        }
      }
    }
  });
  assert.deepEqual(flowReplyFromPayload(badTopQty, 'wamid.yc.badqty'), {
    skus: ['SID-CLA-001'],
    extraRequest: '',
    quantities: '["two"]',
    notes: ''
  });
});

test('wrangler.jsonc exposes optional WHATSAPP_PRODUCT_FLOW_ID and WHATSAPP_PRODUCT_FLOW_MODE variables cleanly', () => {
  const wrangler = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(wrangler.vars.WHATSAPP_PRODUCT_FLOW_ID, '');
  assert.equal(wrangler.vars.WHATSAPP_PRODUCT_FLOW_MODE, 'published');
});
