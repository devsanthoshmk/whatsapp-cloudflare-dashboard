import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { loadProviders, publicProviders, saveProviders, providerKey, recordProviderTest, validateProviderUrl } from '../src/services/provider-settings.ts';
import { encryptProviderKey, decryptProviderKey } from '../src/services/provider-crypto.ts';
import { AIGatewayService } from '../src/services/ai-gateway.ts';
import { isAdminOperation } from '../src/services/api-security.ts';
import { invokeProvider } from '../src/services/provider-adapters.ts';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0004_ai_providers.sql', import.meta.url), 'utf8'));
  const prepared = (sql, args = []) => ({ bind: (...values) => prepared(sql, values), first: async () => sqlite.prepare(sql).get(...args) || null, run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }) });
  return { sqlite, env: { DB: { prepare: prepared }, AUTH_SECRET: 'test encryption purpose secret', AI_GATEWAY_API_KEY: 'env-key', AI: { run: async () => { throw new Error('Mock binding not configured for inference'); } } } };
}
const writable = p => ({ id: p.id, label: p.label, type: p.type, model: p.model, baseUrl: p.baseUrl, enabled: p.enabled });
const input = { customerWaId: 'synthetic', messages: [{ id: 'm1', direction: 'inbound', body: 'I need one half litre Narai bottle' }] };
const order = { intent: 'order', items: [{ rawName: 'Narai', quantity: 1, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle', estimatedUnitPricePaise: 30000, sourceMessageIds: ['m1'] }], issues: [] };

test('AES-GCM encryption is randomized, authenticated, purpose-key protected', async () => {
  const a = await encryptProviderKey('private-key', 'secret');
  const b = await encryptProviderKey('private-key', 'secret');
  assert.notEqual(a, b); assert.ok(!a.includes('private-key'));
  assert.equal(await decryptProviderKey(a, 'secret'), 'private-key');
  await assert.rejects(decryptProviderKey(a, 'wrong'));
  const tampered = JSON.parse(a); tampered.ciphertext = 'AAAA';
  await assert.rejects(decryptProviderKey(JSON.stringify(tampered), 'secret'));
});

test('settings redact keys, retain omitted keys, clear explicitly and delete removed secrets', async () => {
  const { env, sqlite } = setup();
  const initial = await loadProviders(env);
  assert.equal(initial.revision, 0);
  assert.equal(publicProviders(initial, env).providers[0].keySource, 'environment');
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM ai_provider_settings').get().n, 0);
  const providers = initial.providers.map(writable);
  providers[0].apiKey = 'stored-super-secret';
  const saved = await saveProviders(env, { revision: 0, providers });
  assert.equal(saved.revision, 1); assert.equal(saved.providers[0].keySource, 'stored');
  assert.ok(!JSON.stringify(saved).includes('stored-super-secret'));
  assert.ok(!sqlite.prepare('SELECT providers_json FROM ai_provider_settings').get().providers_json.includes('stored-super-secret'));
  await saveProviders(env, { revision: 1, providers: saved.providers.map(writable) });
  assert.equal(await providerKey((await loadProviders(env)).providers[0], env), 'stored-super-secret');
  await assert.rejects(saveProviders(env, { revision: 1, providers: saved.providers.map(writable) }), e => e.status === 409);
  await assert.rejects(saveProviders(env, { revision: 2, providers: [{ ...providers[0], apiKey: ' ' }] }), e => e.status === 400);
  await saveProviders(env, { revision: 2, providers: [{ ...writable(saved.providers[0]), clearApiKey: true }, writable(saved.providers[1])] });
  assert.equal(publicProviders(await loadProviders(env), env).providers[0].keySource, 'none');
  await saveProviders(env, { revision: 3, providers: [writable(saved.providers[1])] });
  assert.equal((await loadProviders(env)).providers.length, 1);
  assert.ok(!sqlite.prepare('SELECT providers_json FROM ai_provider_settings').get().providers_json.includes('encryptedKey'));
  sqlite.close();
});

test('CAS is atomic, tests do not overwrite newer settings, empty/disabled/duplicate configurations rejected', async () => {
  const { env, sqlite } = setup();
  const providers = (await loadProviders(env)).providers.map(writable);
  const results = await Promise.allSettled([saveProviders(env, { revision: 0, providers }), saveProviders(env, { revision: 0, providers })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const status = { at: new Date().toISOString(), status: 'healthy', code: null, message: 'OK' };
  await recordProviderTest(env, 1, 'primary', status);
  assert.deepEqual((await loadProviders(env)).providers[0].lastTest, status);
  await saveProviders(env, { revision: 1, providers });
  await recordProviderTest(env, 1, 'primary', status);
  assert.equal((await loadProviders(env)).providers[0].lastTest, null);
  for (const invalid of [[], providers.map(p => ({ ...p, enabled: false })), [providers[0], providers[0]], [{ ...providers[1], model: '@cf/paid/model' }]]) await assert.rejects(saveProviders(env, { revision: 2, providers: invalid }), e => e.status === 400);
  sqlite.close();
});

test('SSRF endpoint policy and administrative classification are fail-closed', () => {
  const env = { AI_PROVIDER_ALLOWED_HOSTS: 'gateway.example.com,127.0.0.1,foo.local' };
  for (const url of ['http://api.openai.com', 'https://api.openai.com@evil.com', 'https://api.openai.com?key=abc', 'https://api.openai.com#secret', 'https://api.openai.com:444', 'https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://foo.local', 'https://evil.com', 'https://safe.trycloudflare.com.evil.com']) assert.throws(() => validateProviderUrl(url, env), url);
  for (const url of ['https://api.openai.com', 'https://generativelanguage.googleapis.com', 'https://safe.trycloudflare.com', 'https://gateway.example.com']) assert.ok(validateProviderUrl(url, env));
  for (const method of ['GET', 'PUT', 'POST']) assert.equal(isAdminOperation('/api/ai/providers', method), true);
});

test('primary transport failure falls back to Gemma with pack pricing intact and shared prompt', async () => {
  const { env, sqlite } = setup(); const original = globalThis.fetch;
  let calls = 0;
  env.AI = { run: async (model, payload) => {
    calls++; assert.equal(model, '@cf/google/gemma-4-26b-a4b-it');
    assert.equal(payload.chat_template_kwargs.enable_thinking, false);
    assert.equal(payload.response_format.type, 'json_object');
    assert.ok(payload.messages[0].content.includes('BILLABLE COUNT'));
    return { choices: [{ message: { content: JSON.stringify(order) } }] };
  } };
  try {
    globalThis.fetch = async (_url, init) => { assert.equal(init.redirect, 'error'); return new Response('', { status: 503 }); };
    const result = await AIGatewayService.extract(env, input);
    assert.equal(calls, 1); assert.deepEqual(result.items[0], order.items[0]);
    assert.equal(result.items[0].quantity * result.items[0].estimatedUnitPricePaise, 30000);
    for (const response of [{ candidates: [{ content: { parts: [{ text: 'bad json' }] } }] }, { candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'order', items: [{ rawName: 'Narai', quantity: 0.5 }] }) }] } }] }]) {
      globalThis.fetch = async () => Response.json(response);
      assert.equal((await AIGatewayService.extract(env, input)).intent, 'order');
    }
    assert.equal(calls, 3);
  } finally { globalThis.fetch = original; sqlite.close(); }
});

test('valid enquiry stops fallback; native thought text ignored and fences stripped', async () => {
  const { env, sqlite } = setup(); const original = globalThis.fetch;
  env.AI = { run: async () => { assert.fail('must not fallback on valid enquiry'); } };
  try {
    globalThis.fetch = async () => Response.json({ candidates: [{ content: { parts: [{ thought: true, text: 'not json secret thought' }, { text: '```json\n{"intent":"enquiry","items":[],"issues":[]}\n```' }] } }] });
    const result = await AIGatewayService.extract(env, input);
    assert.equal(result.intent, 'enquiry'); assert.equal(result.requiresManualReview, undefined);
  } finally { globalThis.fetch = original; sqlite.close(); }
});

test('PDF unsupported by sole Workers AI provider routes review without running fake OCR', async () => {
  const { env, sqlite } = setup();
  const fallback = (await loadProviders(env)).providers[1];
  await saveProviders(env, { revision: 0, providers: [writable(fallback)] });
  env.AI = { run: async () => assert.fail('PDF must not reach image adapter') };
  const result = await AIGatewayService.extract(env, { ...input, mediaBuffers: [{ messageId: 'm1', mime: 'application/pdf', buffer: new ArrayBuffer(4) }] });
  assert.equal(result.requiresManualReview, true); assert.match(result.reviewReason, /PDF/);
  sqlite.close();
});

test('decrypt failure falls through safely and explicit test requires valid inference JSON', async () => {
  const { env, sqlite } = setup();
  const providers = (await loadProviders(env)).providers.map(writable);
  await saveProviders(env, { revision: 0, providers: [{ ...providers[0], apiKey: 'never expose this' }, providers[1]] });
  env.AUTH_SECRET = 'rotated';
  env.AI = { run: async () => ({ response: JSON.stringify(order) }) };
  assert.equal((await AIGatewayService.extract(env, input)).intent, 'order');
  const result = await AIGatewayService.testProvider(env, 'primary');
  assert.equal(result.status, 'failed'); assert.equal(result.code, 'KEY_UNAVAILABLE');
  assert.ok(!JSON.stringify(result).includes('never expose'));
  env.AI = { run: async () => ({ response: 'models endpoint is up' }) };
  assert.equal((await AIGatewayService.testProvider(env, 'fallback')).status, 'failed');
  env.AI = { run: async () => ({ response: '{"intent":"other","items":[],"issues":[]}' }) };
  assert.equal((await AIGatewayService.testProvider(env, 'fallback')).status, 'healthy');
  assert.equal((await loadProviders(env)).revision, 1);
  sqlite.close();
});

test('Gemma images use documented data-URI messages and deadlines bound binding hangs', async () => {
  const { env, sqlite } = setup();
  const provider = (await loadProviders(env)).providers[1];
  env.AI = { run: async (_model, payload) => {
    assert.deepEqual(payload.messages[1].content, [{ type: 'text', text: 'Attachment m1' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }]);
    assert.equal(payload.max_completion_tokens, 4096);
    return { response: '{"intent":"other","items":[]}' };
  } };
  const request = { systemPrompt: 'Extract', userParts: [{ text: 'Attachment m1' }, { inlineData: { mimeType: 'image/png', data: 'AQID' } }] };
  assert.match(await invokeProvider(env, provider, request, 100), /other/);
  env.AI = { run: () => new Promise(() => {}) };
  await assert.rejects(invokeProvider(env, provider, request, 5), error => error.code === 'TIMEOUT');
  sqlite.close();
});

test('explicit test persists virtual defaults without revision bump and capability reads never infer', async () => {
  const { env, sqlite } = setup();
  let calls = 0;
  env.AI = { run: async () => { calls++; return { response: '{"intent":"other","items":[]}' }; } };
  await AIGatewayService.capabilities(env);
  assert.equal(calls, 0);
  const result = await AIGatewayService.testProvider(env, 'fallback');
  assert.equal(result.status, 'healthy');
  const settings = await loadProviders(env);
  assert.equal(settings.revision, 0);
  assert.equal(settings.providers[1].lastTest.status, 'healthy');
  await AIGatewayService.capabilities(env);
  assert.equal(calls, 1);
  sqlite.close();
});

test('credential boundary changes require explicit authorization; same-origin paths retain keys', async () => {
  const { env, sqlite } = setup();
  const providers = (await loadProviders(env)).providers.map(writable);
  const changedHost = { ...providers[0], baseUrl: 'https://different.trycloudflare.com' };
  await assert.rejects(saveProviders(env, { revision: 0, providers: [changedHost, providers[1]] }), error => error.status === 400 && /Re-enter API key/.test(error.message));
  const sameOrigin = { ...providers[0], baseUrl: `${providers[0].baseUrl}/proxy` };
  await saveProviders(env, { revision: 0, providers: [sameOrigin, providers[1]] });
  assert.equal(await providerKey((await loadProviders(env)).providers[0], env), 'env-key');
  await assert.rejects(saveProviders(env, { revision: 1, providers: [{ ...sameOrigin, type: 'openai' }, providers[1]] }), error => error.status === 400);
  await saveProviders(env, { revision: 1, providers: [{ ...changedHost, apiKey: 'explicit-new-destination-key' }, providers[1]] });
  assert.equal(await providerKey((await loadProviders(env)).providers[0], env), 'explicit-new-destination-key');
  const worker = { ...providers[1], id: 'primary' };
  await saveProviders(env, { revision: 2, providers: [worker] });
  const stored = (await loadProviders(env)).providers[0];
  assert.equal(stored.encryptedKey, undefined); assert.equal(stored.environmentKey, false);
  assert.equal(await providerKey(stored, env), undefined);
  await assert.rejects(saveProviders(env, { revision: 3, providers: [providers[0]] }), error => error.status === 400 && /Re-enter API key/.test(error.message));
  await saveProviders(env, { revision: 3, providers: [{ ...providers[0], apiKey: 'new-key-after-workers' }] });
  assert.equal(await providerKey((await loadProviders(env)).providers[0], env), 'new-key-after-workers');
  sqlite.close();
});

test('explicit clear permits destination change without forwarding or resurrecting credentials', async () => {
  const { env, sqlite } = setup();
  const providers = (await loadProviders(env)).providers.map(writable);
  await saveProviders(env, { revision: 0, providers: [{ ...providers[0], baseUrl: 'https://different.trycloudflare.com', clearApiKey: true }, providers[1]] });
  const primary = (await loadProviders(env)).providers[0];
  assert.equal(await providerKey(primary, env), undefined);
  assert.equal(publicProviders(await loadProviders(env), env).providers[0].keySource, 'none');
  sqlite.close();
});

test('Gemma complete-looking JSON with length finish reason is rejected, allowing next fallback', async () => {
  const { env, sqlite } = setup();
  const fallback = writable((await loadProviders(env)).providers[1]);
  await saveProviders(env, { revision: 0, providers: [fallback, { ...fallback, id: 'second-worker' }] });
  let calls = 0;
  env.AI = { run: async () => {
    calls++;
    return calls === 1 ? { choices: [{ finish_reason: 'length', message: { content: JSON.stringify({ intent: 'enquiry', items: [] }) } }] } : { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(order) } }] };
  } };
  assert.equal((await AIGatewayService.extract(env, input)).intent, 'order');
  assert.equal(calls, 2);
  sqlite.close();
});
