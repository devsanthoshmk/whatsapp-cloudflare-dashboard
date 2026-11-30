import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyWebhookSignature,
  timingSafeEqual,
  hmacSha256Hex,
  parseWebhookAllEvents
} from '../src/handlers/webhook.ts';

test('timingSafeEqual: Correct constant-time comparison', () => {
  assert.equal(timingSafeEqual('abcd', 'abcd'), true);
  assert.equal(timingSafeEqual('abcd', 'abce'), false);
  assert.equal(timingSafeEqual('abcd', 'abc'), false);
});

test('Webhook Verification: Valid YCloud signature passes', async () => {
  const secret = 'test_ycloud_secret_key';
  const now = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({ type: 'whatsapp.inbound_message.received' });
  const signedString = `${now}.${rawBody}`;
  const sig = await hmacSha256Hex(secret, signedString);

  const headers = new Headers({
    'YCloud-Signature': `t=${now},s=${sig}`
  });

  const env = {
    YCLOUD_WEBHOOK_SECRET: secret
  };

  const result = await verifyWebhookSignature(rawBody, headers, env);
  assert.equal(result.valid, true);
});

test('Webhook Verification: Expired YCloud signature fails', async () => {
  const secret = 'test_ycloud_secret_key';
  const oldTimestamp = Math.floor(Date.now() / 1000) - 400; // 400s old > 300s tolerance
  const rawBody = JSON.stringify({ type: 'whatsapp.inbound_message.received' });
  const signedString = `${oldTimestamp}.${rawBody}`;
  const sig = await hmacSha256Hex(secret, signedString);

  const headers = new Headers({
    'YCloud-Signature': `t=${oldTimestamp},s=${sig}`
  });

  const env = {
    YCLOUD_WEBHOOK_SECRET: secret
  };

  const result = await verifyWebhookSignature(rawBody, headers, env);
  assert.equal(result.valid, false);
  assert.ok(result.reason.includes('expired'));
});

test('Webhook Verification: Meta Cloud API signature verification', async () => {
  const metaSecret = 'meta_app_secret_123';
  const rawBody = JSON.stringify({ entry: [] });
  const sig = await hmacSha256Hex(metaSecret, rawBody);

  const headers = new Headers({
    'X-Hub-Signature-256': `sha256=${sig}`
  });

  const env = {
    META_APP_SECRET: metaSecret
  };

  const result = await verifyWebhookSignature(rawBody, headers, env);
  assert.equal(result.valid, true);
});

test('parseWebhookAllEvents: Extracts multiple messages and statuses from Meta batch payload', () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba_1',
        changes: [
          {
            field: 'messages',
            value: {
              contacts: [{ profile: { name: 'Customer One' } }],
              messages: [
                { id: 'wamid.1', from: '919876543210', timestamp: '1700000001', type: 'text', text: { body: 'Order Triphala' } },
                { id: 'wamid.2', from: '919876543210', timestamp: '1700000002', type: 'text', text: { body: 'And Ashwagandha 2 bottles' } }
              ],
              statuses: [
                { id: 'wamid.sent_earlier', status: 'delivered' }
              ]
            }
          }
        ]
      }
    ]
  };

  const parsed = parseWebhookAllEvents(payload);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].wamid, 'wamid.1');
  assert.equal(parsed.messages[0].textBody, 'Order Triphala');
  assert.equal(parsed.messages[1].wamid, 'wamid.2');
  assert.equal(parsed.messages[1].textBody, 'And Ashwagandha 2 bottles');
  assert.equal(parsed.statuses.length, 1);
  assert.equal(parsed.statuses[0].wamid, 'wamid.sent_earlier');
  assert.equal(parsed.statuses[0].status, 'delivered');
});
