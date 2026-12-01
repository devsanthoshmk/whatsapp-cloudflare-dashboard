export interface FlowSelection {
  skus: string[];
  extraRequest: string;
  quantities: string | Record<string, number | string>;
  notes: string;
  invalid?: boolean;
}

function findMessageInPayload(payload: any, messageId: string): any | undefined {
  if (!payload || typeof payload !== 'object' || !messageId) return undefined;

  const yc = payload.whatsappInboundMessage;
  if (yc && typeof yc === 'object' && (yc.wamid === messageId || yc.id === messageId)) {
    return yc;
  }

  if (Array.isArray(payload.entry)) {
    for (const entry of payload.entry) {
      if (!Array.isArray(entry?.changes)) continue;
      for (const change of entry.changes) {
        const messages = change?.value?.messages;
        if (!Array.isArray(messages)) continue;
        const found = messages.find((msg: any) => msg && (msg.wamid === messageId || msg.id === messageId));
        if (found) return found;
      }
    }
  }

  if (payload.type === 'interactive' && (payload.wamid === messageId || payload.id === messageId)) {
    return payload;
  }

  return undefined;
}

function normalizeSkus(data: Record<string, unknown>): { skus: string[]; invalid: boolean } {
  const candidates = [
    data.skus,
    data.sku,
    data.siddha_items,
    data.ayurveda_items,
    data.selected_products,
    data.selected_skus,
    data.products
  ];
  const seen = new Set<string>();
  const skus: string[] = [];
  let invalid = false;
  for (const field of candidates) {
    if (field != null && typeof field !== 'string' && !Array.isArray(field)) invalid = true;
    const source = Array.isArray(field)
      ? field
      : typeof field === 'string'
        ? [field]
        : [];
    for (const item of source) {
      if (typeof item !== 'string' || item.length > 160) {
        invalid = true;
        continue;
      }
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      skus.push(trimmed);
    }
  }
  return { skus, invalid };
}

function normalizeQuantities(rawQuantities: unknown): string | Record<string, number | string> {
  if (rawQuantities === undefined || rawQuantities === null) return '';
  if (typeof rawQuantities === 'string') return rawQuantities.trim();
  if (typeof rawQuantities === 'number') return String(rawQuantities);
  if (typeof rawQuantities === 'object' && !Array.isArray(rawQuantities)) {
    return Object.fromEntries(Object.entries(rawQuantities).map(([key, value]) => [
      key.trim(), typeof value === 'number' && Number.isFinite(value) ? value
        : typeof value === 'string' ? value.trim()
          : value == null ? ''
            : typeof value === 'object' ? JSON.stringify(value) : String(value)
    ]));
  }
  return JSON.stringify(rawQuantities);
}

export function parseNfmReply(nfmReply: unknown): FlowSelection | undefined {
  if (!nfmReply || typeof nfmReply !== 'object') return undefined;
  const rawResponse = (nfmReply as { response_json?: unknown }).response_json;
  let parsed: unknown = rawResponse;
  if (typeof rawResponse === 'string') {
    const trimmed = rawResponse.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;

  const data = parsed as Record<string, unknown>;
  const { skus, invalid } = normalizeSkus(data);
  const extraRequest = typeof data.extraRequest === 'string'
    ? data.extraRequest.trim()
    : typeof data.extra_request === 'string'
      ? data.extra_request.trim()
      : '';
  const quantities = normalizeQuantities(data.quantities ?? data.quantity);
  const notes = typeof data.notes === 'string'
    ? data.notes.trim()
    : typeof data.note === 'string'
      ? data.note.trim()
      : '';

  const invalidText = ['extraRequest', 'extra_request', 'notes', 'note'].some(field =>
    data[field] != null && (typeof data[field] !== 'string' || (data[field] as string).length > 500));
  return { skus, extraRequest, quantities, notes, ...(invalid || invalidText ? { invalid: true } : {}) };
}

export function formatFlowReplyBody(selection: FlowSelection, fallbackBody?: string): string {
  const parts: string[] = [];
  const qtyRecord = typeof selection.quantities === 'object' && selection.quantities !== null
    ? selection.quantities
    : null;

  if (selection.skus.length > 0) {
    const formattedSkus = selection.skus.map(sku => {
      const qty = qtyRecord?.[sku];
      return qty !== undefined && qty !== '' ? `${sku} x${qty}` : sku;
    });
    parts.push(`Flow selection: ${formattedSkus.join(', ')}`);
  }

  if (typeof selection.quantities === 'string' && selection.quantities) {
    parts.push(`Quantities: ${selection.quantities}`);
  } else if (qtyRecord) {
    const skuSet = new Set(selection.skus);
    const extraQuantities = Object.entries(qtyRecord)
      .filter(([sku]) => !skuSet.has(sku))
      .map(([sku, qty]) => `${sku} x${qty}`);
    if (extraQuantities.length > 0) {
      parts.push(`Quantities: ${extraQuantities.join(', ')}`);
    }
  }

  if (selection.extraRequest) {
    parts.push(`Request: ${selection.extraRequest}`);
  }

  if (selection.notes) {
    parts.push(`Notes: ${selection.notes}`);
  }

  if (parts.length > 0) return parts.join(' | ');
  const fallback = fallbackBody?.trim();
  return fallback || 'Flow reply submitted';
}

export function flowReplyFromPayload(
  rawPayload: string | null | undefined,
  messageId: string
): FlowSelection | undefined {
  if (!rawPayload || !messageId) return undefined;
  let payload: any;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return undefined;
  }
  const message = findMessageInPayload(payload, messageId);
  if (!message || (message.type && message.type !== 'interactive')) return undefined;
  if (message.interactive?.type !== 'nfm_reply') return undefined;
  return parseNfmReply(message.interactive.nfm_reply);
}
