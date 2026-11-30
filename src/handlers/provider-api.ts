import type { Context } from 'hono';
import type { Env } from '../types.ts';
import { loadProviders, publicProviders, saveProviders, ProviderSettingsError } from '../services/provider-settings.ts';
import { AIGatewayService } from '../services/ai-gateway.ts';
export async function getAIProviders(c: Context<{ Bindings: Env }>) { return c.json(publicProviders(await loadProviders(c.env), c.env)); }
export async function putAIProviders(c: Context<{ Bindings: Env }>) {
  try {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).byteLength > 65536) return c.json({ error: 'Provider settings exceed 64KB limit.' }, 413);
    return c.json(await saveProviders(c.env, JSON.parse(text)));
  }
  catch (error) { if (error instanceof ProviderSettingsError) return c.json({ error: error.message }, error.status as 400 | 409); return c.json({ error: 'Unable to save provider settings securely.' }, 400); }
}
export async function testAIProvider(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id');
  if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return c.json({ error: 'Invalid provider ID.' }, 400);
  try { return c.json(await AIGatewayService.testProvider(c.env, id)); }
  catch { return c.json({ error: 'Provider test unavailable. Save the provider first.' }, 400); }
}
