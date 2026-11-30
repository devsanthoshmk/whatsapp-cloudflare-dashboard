import { z } from 'zod';
import type { Env } from '../types.ts';
import { encryptProviderKey, decryptProviderKey } from './provider-crypto.ts';

export const ProviderInput = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), label: z.string().trim().min(1).max(100),
  type: z.enum(['gemini', 'openai', 'workers_ai']), model: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9_@./:-]+$/),
  baseUrl: z.string().max(2048).nullable(), enabled: z.boolean(),
  apiKey: z.string().trim().min(1).max(8192).optional(), clearApiKey: z.boolean().optional()
}).strict();
export type Provider = Omit<z.infer<typeof ProviderInput>, 'apiKey' | 'clearApiKey'> & {
  encryptedKey?: string; environmentKey?: boolean;
  lastTest?: { at: string; status: 'healthy' | 'failed' | 'unsupported'; code: string | null; message: string } | null;
};
export class ProviderSettingsError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export function validateProviderUrl(value: string, env: Env): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ProviderSettingsError('Invalid provider URL'); }
  const host = url.hostname.toLowerCase();
  const allowed = (env.AI_PROVIDER_ALLOWED_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const publicHost = host.includes('.') && !host.endsWith('.local') && !host.endsWith('.localhost') && !host.endsWith('.internal') && !/^\d+(\.\d+){3}$/.test(host) && !host.includes(':') && !host.includes('[');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.port && url.port !== '443') || !publicHost || !(host === 'api.openai.com' || host === 'generativelanguage.googleapis.com' || /^[a-z0-9-]+\.trycloudflare\.com$/.test(host) || allowed.includes(host))) {
    throw new ProviderSettingsError('Provider URL must be HTTPS on api.openai.com, generativelanguage.googleapis.com, *.trycloudflare.com, or an administrator-configured AI_PROVIDER_ALLOWED_HOSTS public hostname; credentials, ports, query strings and fragments are prohibited.');
  }
  return url.toString().replace(/\/+$/, '');
}
export function providerCapabilities(p: Provider) { return { images: p.type !== 'workers_ai' || p.model === '@cf/google/gemma-4-26b-a4b-it', pdf: p.type === 'gemini' }; }
export async function loadProviders(env: Env): Promise<{ revision: number; providers: Provider[] }> {
  const row = await env.DB.prepare('SELECT revision, providers_json FROM ai_provider_settings WHERE id = 1').first<{ revision: number; providers_json: string }>();
  if (row) return { revision: row.revision, providers: JSON.parse(row.providers_json) };
  return { revision: 0, providers: [
    { id: 'primary', label: 'Primary Gemini', type: 'gemini', model: env.AI_GATEWAY_MODEL || 'gemini-3.8-flash-low', baseUrl: env.AI_GATEWAY_BASE_URL || 'https://prostores-employed-plumbing-pants.trycloudflare.com', enabled: true, environmentKey: true },
    { id: 'fallback', label: 'Workers AI Gemma fallback', type: 'workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', baseUrl: null, enabled: true }
  ] };
}
export function publicProviders(settings: { revision: number; providers: Provider[] }, env: Env) {
  return { revision: settings.revision, providers: settings.providers.map(p => ({ id: p.id, label: p.label, type: p.type, model: p.model, baseUrl: p.baseUrl, enabled: p.enabled, hasApiKey: !!p.encryptedKey || !!(p.environmentKey && env.AI_GATEWAY_API_KEY), keySource: p.encryptedKey ? 'stored' : p.environmentKey && env.AI_GATEWAY_API_KEY ? 'environment' : 'none', capabilities: providerCapabilities(p), lastTest: p.lastTest || null })) };
}
export async function providerKey(p: Provider, env: Env): Promise<string | undefined> {
  return p.encryptedKey ? decryptProviderKey(p.encryptedKey, env.AUTH_SECRET || '') : p.environmentKey ? env.AI_GATEWAY_API_KEY : undefined;
}
export async function getActivePublicSummary(env: Env) {
  const settings = await loadProviders(env);
  const view = publicProviders(settings, env);
  const enabled = view.providers.filter(p => p.enabled);
  const active = enabled[0];
  return {
    revision: settings.revision,
    providerId: active?.id || null,
    gatewayBaseUrl: active?.baseUrl || null,
    model: active?.model || null,
    configured: enabled.some(p => p.type === 'workers_ai' ? !!env.AI : p.hasApiKey),
    visionSupported: enabled.some(p => p.capabilities.images),
    nativePdfSupported: enabled.some(p => p.capabilities.pdf),
    // Health is explicit-test evidence only, not a claim about automatic failover.
    lastTest: active?.lastTest || null
  };
}
export async function saveProviders(env: Env, body: unknown) {
  const parsed = z.object({ revision: z.number().int().nonnegative(), providers: z.array(ProviderInput).min(1).max(8) }).strict().safeParse(body);
  if (!parsed.success) throw new ProviderSettingsError('Invalid provider settings (blank API keys are not accepted; omit to retain or use clearApiKey).');
  const data = parsed.data;
  if (!data.providers.some(p => p.enabled)) throw new ProviderSettingsError('Keep at least one provider enabled to avoid disabling order extraction.');
  if (new Set(data.providers.map(p => p.id)).size !== data.providers.length) throw new ProviderSettingsError('Provider IDs must be unique');
  const current = await loadProviders(env);
  if (data.revision !== current.revision) throw new ProviderSettingsError('Settings changed; reload before saving.', 409);
  const providers: Provider[] = [];
  for (const input of data.providers) {
    if (input.apiKey && input.clearApiKey) throw new ProviderSettingsError('Cannot set and clear a key together');
    if (input.type === 'workers_ai' && input.model !== '@cf/google/gemma-4-26b-a4b-it') throw new ProviderSettingsError('Only @cf/google/gemma-4-26b-a4b-it is approved for Workers AI.');
    if (input.type === 'workers_ai' && (input.baseUrl !== null || input.apiKey)) throw new ProviderSettingsError('Workers AI uses its binding, not a URL or API key');
    const baseUrl = input.type === 'workers_ai' ? null : validateProviderUrl(input.baseUrl || '', env);
    const old = current.providers.find(p => p.id === input.id);
    const { apiKey, clearApiKey, ...fields } = input;
    const boundaryChanged = old && (old.type !== input.type || (old.baseUrl ? new URL(old.baseUrl).origin : null) !== (baseUrl ? new URL(baseUrl).origin : null));
    if (input.type !== 'workers_ai' && boundaryChanged && !apiKey && !clearApiKey) {
      throw new ProviderSettingsError('Re-enter API key to authorize sending it to the new provider address.');
    }
    providers.push({
      ...fields, baseUrl,
      encryptedKey: input.type === 'workers_ai' || clearApiKey ? undefined : apiKey ? await encryptProviderKey(apiKey, env.AUTH_SECRET || '') : old?.encryptedKey,
      environmentKey: input.type !== 'workers_ai' && !apiKey && !clearApiKey && !!old?.environmentKey,
      lastTest: null
    });
  }
  if (!providers.some(p => p.enabled && (p.type === 'workers_ai' ? !!env.AI : !!p.encryptedKey || !!(p.environmentKey && env.AI_GATEWAY_API_KEY)))) {
    throw new ProviderSettingsError('Keep at least one enabled provider with an API key or an available Workers AI binding.');
  }
  const result = await env.DB.prepare('INSERT INTO ai_provider_settings (id, revision, providers_json) VALUES (1, 1, ?) ON CONFLICT(id) DO UPDATE SET revision = revision + 1, providers_json = excluded.providers_json WHERE revision = ?').bind(JSON.stringify(providers), data.revision).run();
  if (!result.meta.changes) throw new ProviderSettingsError('Settings changed; reload before saving.', 409);
  return publicProviders({ revision: data.revision + 1, providers }, env);
}
export async function recordProviderTest(env: Env, revision: number, providerId: string, test: NonNullable<Provider['lastTest']>) {
  await env.DB.prepare(`UPDATE ai_provider_settings SET providers_json = json_set(providers_json, '$[' || (SELECT key FROM json_each(providers_json) WHERE json_extract(value, '$.id') = ?) || '].lastTest', json(?)) WHERE id = 1 AND revision = ?`).bind(providerId, JSON.stringify(test), revision).run();
}
