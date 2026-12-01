import type { AIToolDefinition, Env } from '../types.ts';
import { providerKey, validateProviderUrl, type Provider } from './provider-settings.ts';

export class ProviderFailure extends Error {
  code: string;
  constructor(code: string, message = 'Provider request failed.') { super(message); this.code = code; }
}
export interface ProviderRequest {
  systemPrompt: string;
  userParts: any[];
  tool?: {
    definition: AIToolDefinition;
    complete: (args: unknown, text: string) => string;
  };
}

function chatMessages(request: ProviderRequest) {
  return [
    { role: 'system', content: request.systemPrompt },
    { role: 'user', content: request.userParts.map(part => part.text ? { type: 'text', text: part.text } : { type: 'image_url', image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` } }) }
  ];
}

/** One bounded attempt only: callers own fallback, never nested retries. */
export async function invokeProvider(env: Env, provider: Provider, request: ProviderRequest, timeoutMs: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const attempt = async () => {
    if (provider.type === 'workers_ai') {
      if (!env.AI) throw new ProviderFailure('BINDING_UNAVAILABLE');
      if (provider.model !== '@cf/google/gemma-4-26b-a4b-it') throw new ProviderFailure('UNSUPPORTED_MODEL');
      const data = await env.AI.run(provider.model, {
        messages: chatMessages(request), response_format: { type: 'json_object' },
        max_completion_tokens: 4096, chat_template_kwargs: { enable_thinking: false }, temperature: 0.1
      }, { signal: controller.signal });
      if (data?.choices?.[0]?.finish_reason === 'length') throw new ProviderFailure('OUTPUT_TRUNCATED');
      const output = data?.choices?.[0]?.message?.content ?? data?.response;
      if (typeof output !== 'string') throw new ProviderFailure('INVALID_OUTPUT');
      return output;
    }
    let apiKey: string | undefined;
    try { apiKey = await providerKey(provider, env); } catch { throw new ProviderFailure('KEY_UNAVAILABLE'); }
    if (!apiKey) throw new ProviderFailure('KEY_UNAVAILABLE');
    if (!provider.baseUrl?.trim()) throw new ProviderFailure('URL_UNAVAILABLE');
    const base = validateProviderUrl(provider.baseUrl, env);
    const native = provider.type === 'gemini';
    const endpoint = native ? `${base.replace(/\/v1beta$/, '')}/v1beta/models/${encodeURIComponent(provider.model)}:generateContent` : `${base.replace(/\/v1$/, '')}/v1/chat/completions`;
    const contents: any[] = [{ role: 'user', parts: request.userParts }];
    const messages: any[] = chatMessages(request);
    const tool = request.tool;
    const payload = native ? {
      systemInstruction: { parts: [{ text: request.systemPrompt }] }, contents,
      generationConfig: { maxOutputTokens: 8192, temperature: 0.1, thinkingConfig: { thinkingBudget: 0 },
        // Some Gemini models cannot combine function calling with JSON response mode.
        ...(!tool ? { responseMimeType: 'application/json' } : {}) },
      ...(tool ? { tools: [{ functionDeclarations: [tool.definition] }] } : {})
    } : {
      model: provider.model, messages, response_format: { type: 'json_object' }, max_tokens: 4096, temperature: 0.1,
      ...(tool ? { tools: [{ type: 'function', function: tool.definition }] } : {})
    };
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (new URL(base).hostname === 'generativelanguage.googleapis.com' && native) headers['x-goog-api-key'] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
    const completeTool = (name: unknown, args: unknown, text: string) => {
      if (!tool || name !== tool.definition.name) throw new ProviderFailure('INVALID_OUTPUT');
      return tool.complete(args, text);
    };
    const body = JSON.stringify(payload);
    let response: Response;
    try {
      response = await fetch(endpoint, { method: 'POST', headers, body, signal: controller.signal, redirect: 'error' });
    } catch {
      throw new ProviderFailure(controller.signal.aborted ? 'TIMEOUT' : 'CONNECT_ERROR');
    }
    if (!response.ok) throw new ProviderFailure(`HTTP_${response.status}`);
    let data: any;
    try { data = await response.json(); }
    catch { throw new ProviderFailure(controller.signal.aborted ? 'TIMEOUT' : 'INVALID_RESPONSE'); }
    if (native) {
      const candidate = data?.candidates?.[0];
      if (candidate?.finishReason === 'MAX_TOKENS') throw new ProviderFailure('OUTPUT_TRUNCATED');
      const parts = candidate?.content?.parts;
      if (!Array.isArray(parts)) throw new ProviderFailure('INVALID_OUTPUT');
      const output = parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('\n');
      const calls = parts.flatMap(part => !part.thought && part.functionCall ? [part.functionCall] : []);
      if (calls.length > 1) throw new ProviderFailure('TOOL_CALL_LIMIT');
      if (calls.length === 1) return completeTool(calls[0].name, calls[0].args, output);
      if (!output) throw new ProviderFailure('INVALID_OUTPUT');
      return output;
    }
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === 'length') throw new ProviderFailure('OUTPUT_TRUNCATED');
    const message = choice?.message;
    const calls = message?.tool_calls;
    if (Array.isArray(calls) && calls.length) {
      if (calls.length > 1) throw new ProviderFailure('TOOL_CALL_LIMIT');
      const call = calls[0].function;
      let args: unknown;
      try { args = JSON.parse(call?.arguments); } catch { throw new ProviderFailure('INVALID_OUTPUT'); }
      return completeTool(call?.name, args, typeof message.content === 'string' ? message.content : '');
    }
    if (typeof message?.content !== 'string') throw new ProviderFailure('INVALID_OUTPUT');
    return message.content;
  };
  try {
    return await Promise.race([attempt(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new ProviderFailure('TIMEOUT')); }, Math.max(1, timeoutMs)); })]);
  } catch (error) { if (error instanceof ProviderFailure) throw error; throw new ProviderFailure('INVALID_RESPONSE'); }
  finally { if (timer) clearTimeout(timer); }
}
