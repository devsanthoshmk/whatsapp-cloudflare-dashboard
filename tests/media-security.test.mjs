import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyWebhookSignature,
  hmacSha256Hex,
  parseWebhookAllEvents,
} from '../src/handlers/webhook.ts';

// ---------------------------------------------------------------------------
// SSRF / host-allowlist tests
// ---------------------------------------------------------------------------

test('Webhook: signature fail-closed when no secrets and no ALLOW_UNSIGNED_WEBHOOKS', async () => {
  const headers = new Headers(); // no signature header
  const env = {}; // no secrets configured
  const result = await verifyWebhookSignature('{}', headers, env);
  assert.equal(result.valid, false, 'should reject unsigned request when env flag absent');
  assert.ok(result.reason && result.reason.length > 0, 'should include a reason');
});

test('Webhook: ALLOW_UNSIGNED_WEBHOOKS=true permits unsigned (local dev)', async () => {
  const headers = new Headers(); // no signature header
  const env = { ALLOW_UNSIGNED_WEBHOOKS: 'true' };
  const result = await verifyWebhookSignature('{}', headers, env);
  assert.equal(result.valid, true, 'should permit when flag is true and no secrets');
});

// ---------------------------------------------------------------------------
// Meta media ID parsing — mediaId must be preserved, url null for id-only objects
// ---------------------------------------------------------------------------

test('parseWebhookAllEvents: Meta image with id only preserves mediaId, url null', () => {
  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name: 'Test Customer' } }],
          messages: [{
            id: 'wamid.meta.img1',
            from: '919876543210',
            timestamp: '1700000001',
            type: 'image',
            image: {
              id: 'meta_media_id_abc123',
              mime_type: 'image/jpeg',
              sha256: 'abc',
            }
          }]
        }
      }]
    }]
  };

  const { messages } = parseWebhookAllEvents(payload);
  assert.equal(messages.length, 1);
  const m = messages[0];
  assert.equal(m.messageType, 'image');
  assert.ok(m.media, 'media should be present');
  assert.ok(m.media, 'media object must be present');
  assert.equal(m.media.mediaId, 'meta_media_id_abc123', 'mediaId must be captured');
  assert.equal(m.media.url, null, 'url must be null for id-only Meta media');
  assert.equal(m.media.mimeType, 'image/jpeg');
});

test('parseWebhookAllEvents: Meta document with id preserves mediaId', () => {
  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name: 'Doc Sender' } }],
          messages: [{
            id: 'wamid.meta.doc1',
            from: '919876543210',
            timestamp: '1700000002',
            type: 'document',
            document: {
              id: 'meta_doc_id_xyz789',
              mime_type: 'application/pdf',
              filename: 'prescription.pdf',
            }
          }]
        }
      }]
    }]
  };

  const { messages } = parseWebhookAllEvents(payload);
  assert.equal(messages.length, 1);
  const m = messages[0];
  assert.ok(m.media, 'media object must be present');
  assert.equal(m.media.mediaId, 'meta_doc_id_xyz789');
  assert.equal(m.media.url, null);
  assert.equal(m.media.filename, 'prescription.pdf');
});

test('parseWebhookAllEvents: Meta link message captures url, mediaId null', () => {
  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [],
          messages: [{
            id: 'wamid.meta.link1',
            from: '919000000001',
            timestamp: '1700000003',
            type: 'image',
            image: {
              link: 'https://lookaside.fbsbx.com/some/path/image.jpg',
              mime_type: 'image/jpeg',
            }
          }]
        }
      }]
    }]
  };

  const { messages } = parseWebhookAllEvents(payload);
  assert.equal(messages.length, 1);
  const m = messages[0];
  assert.ok(m.media, 'media object must be present');
  assert.equal(m.media.url, 'https://lookaside.fbsbx.com/some/path/image.jpg');
  assert.equal(m.media.mediaId, null, 'link-type message has no mediaId');
});

test('parseWebhookAllEvents: YCloud media has url, mediaId null', () => {
  const payload = {
    type: 'whatsapp.inbound_message.received',
    whatsappInboundMessage: {
      wamid: 'ycloud_wamid_1',
      from: '919111111111',
      type: 'image',
      sendTime: '2024-01-01T00:00:00Z',
      image: {
        link: 'https://api.ycloud.com/v2/media/abc123/download',
        mime_type: 'image/jpeg',
      }
    }
  };

  const { messages } = parseWebhookAllEvents(payload);
  assert.equal(messages.length, 1);
  const m = messages[0];
  assert.ok(m.media, 'media object must be present');
  assert.equal(m.media.mediaId, null, 'YCloud never uses mediaId');
  assert.ok(m.media.url, 'YCloud must have a direct URL');
});

// ---------------------------------------------------------------------------
// R2 key uniqueness — wamid in key prevents simultaneous-attachment collision
// ---------------------------------------------------------------------------

test('parseWebhookAllEvents: two simultaneous messages from same customer get distinct wamids', () => {
  const ts = '1700000001';
  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name: 'Multi' } }],
          messages: [
            {
              id: 'wamid.a',
              from: '919876543210',
              timestamp: ts,
              type: 'image',
              image: { id: 'media_id_a', mime_type: 'image/jpeg' }
            },
            {
              id: 'wamid.b',
              from: '919876543210',
              timestamp: ts,
              type: 'document',
              document: { id: 'media_id_b', mime_type: 'application/pdf', filename: 'rx.pdf' }
            }
          ]
        }
      }]
    }]
  };

  const { messages } = parseWebhookAllEvents(payload);
  assert.equal(messages.length, 2);
  // wamids are distinct — R2 keys built as media/{waId}/{ts}_{wamid}_{filename} won't collide
  assert.notEqual(messages[0].wamid, messages[1].wamid);
  assert.equal(messages[0].wamid, 'wamid.a');
  assert.equal(messages[1].wamid, 'wamid.b');
});
