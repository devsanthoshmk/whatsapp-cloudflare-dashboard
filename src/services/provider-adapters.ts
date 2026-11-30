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
    execute: (args: unknown) => Promise<Record<string, unknown>>;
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
    const base = validateProviderUrl(provider.baseUrl || '', env);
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
    const runTool = async (name: unknown, args: unknown) => {
      if (!tool || name !== tool.definition.name) return { error: 'Unknown tool.' };
      return await tool.execute(args);
    };
    for (let round = 0; round < 4; round++) {
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal, redirect: 'error' });
      if (!response.ok) throw new ProviderFailure(`HTTP_${response.status}`);
      const data: any = await response.json();
      if (native) {
        const candidate = data?.candidates?.[0];
        if (candidate?.finishReason === 'MAX_TOKENS') throw new ProviderFailure('OUTPUT_TRUNCATED');
        const parts = candidate?.content?.parts;
        if (!Array.isArray(parts)) throw new ProviderFailure('INVALID_OUTPUT');
        const calls = parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
        if (tool && calls.length) {
          const replies = [];
          for (const call of calls.slice(0, 10)) {
            const result = await runTool(call.name, call.args);
            replies.push({ functionResponse: { name: call.name, ...(call.id ? { id: call.id } : {}), response: result } });
          }
          if (calls.length > replies.length) throw new ProviderFailure('TOOL_CALL_LIMIT');
          contents.push({ ...candidate.content, role: 'model' }, { role: 'user', parts: replies });
          continue;
        }
        const output = parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('\n');
        if (!output) throw new ProviderFailure('INVALID_OUTPUT');
        return output;
      }
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'length') throw new ProviderFailure('OUTPUT_TRUNCATED');
      const message = choice?.message;
      if (tool && Array.isArray(message?.tool_calls) && message.tool_calls.length) {
        if (message.tool_calls.length > 10) throw new ProviderFailure('TOOL_CALL_LIMIT');
        messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls });
        for (const call of message.tool_calls) {
          let args: unknown;
          try { args = JSON.parse(call.function?.arguments); } catch { /* handled by the tool's validation */ }
          const result = await runTool(call.function?.name, args);
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
        continue;
      }
      if (typeof message?.content !== 'string') throw new ProviderFailure('INVALID_OUTPUT');
      return message.content;
    }
    throw new ProviderFailure('TOOL_CALL_LIMIT');
  };
  try {
    return await Promise.race([attempt(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new ProviderFailure('TIMEOUT')); }, Math.max(1, timeoutMs)); })]);
  } catch (error) { if (error instanceof ProviderFailure) throw error; throw new ProviderFailure('TRANSPORT_OR_INVALID_RESPONSE'); }
  finally { if (timer) clearTimeout(timer); }
}
