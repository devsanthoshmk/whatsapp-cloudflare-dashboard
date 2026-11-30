import test from 'node:test';
import assert from 'node:assert/strict';
import { LoginLimiter, isAllowedOrigin, isAdminOperation, equalServiceToken } from '../src/services/api-security.ts';

test('Origin validation uses exact origins, never substring exceptions', () => {
  const url = 'https://store.workers.dev/api/orders';
  assert.equal(isAllowedOrigin('https://store.workers.dev', url), true);
  for (const origin of ['https://evil.workers.dev', 'https://localhost.evil.test', 'https://evil.test/?workers.dev', 'null', 'https://store.workers.dev.evil.test']) {
    assert.equal(isAllowedOrigin(origin, url), false, origin);
  }
  assert.equal(isAllowedOrigin('https://billing.example', url, 'https://billing.example'), true);
});

test('Login limiter increments, limits attempts, and resets after five minutes', () => {
  const limiter = new LoginLimiter();
  for (let i = 0; i < 10; i++) assert.equal(limiter.take('ip', 1000), true);
  assert.equal(limiter.take('ip', 1001), false);
  assert.equal(limiter.take('different-ip', 1001), true);
  assert.equal(limiter.take('ip', 301000), true);
});

test('Sensitive operations require admin role, ordinary order reads do not', () => {
  assert.equal(isAdminOperation('/api/orders/a/retry', 'POST'), true);
  assert.equal(isAdminOperation('/api/automation/pause', 'POST'), true);
  assert.equal(isAdminOperation('/api/ai/tools/execute', 'POST'), true);
  assert.equal(isAdminOperation('/api/ai/providers', 'GET'), true);
  assert.equal(isAdminOperation('/api/ai/providers', 'PUT'), true);
  assert.equal(isAdminOperation('/api/ai/providers/fallback/test', 'POST'), true);
  assert.equal(isAdminOperation('/api/waitlist', 'GET'), true);
  assert.equal(isAdminOperation('/api/orders', 'GET'), false);
});

test('Dedicated tool credential rejects missing, short, and incorrect tokens', async () => {
  const token='test-only-scoped-service-token-of-more-than-32-characters';
  assert.equal(await equalServiceToken(token, token), true);
  assert.equal(await equalServiceToken('wrong', token), false);
  assert.equal(await equalServiceToken('password', 'password'), false);
  assert.equal(await equalServiceToken(token), false);
});
