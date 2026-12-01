import type { Env, Message, ProductCatalogItem } from '../types.ts';
import { AIGatewayService, type BoundedExtractionInput, type MissingDraftSlot } from './ai-gateway.ts';
import { CatalogValidationService } from './catalog-validation.ts';
import { BillingEngine } from './billing.ts';
import type { OutboxMessagePayload, WhatsAppInteractive } from './outbox.ts';
import type { ExtractedItem, ValidatedOrderItem } from '../contracts/order.ts';
import { addMenuIntro, buildProductMenu, cartActionFromReply, classifyConversationalBatch, conversationalCard, hasOrderQuantity, isPureSymptomName, isQuantityAnswer, matchCatalogProducts, normalizeOrderText, orderQuantitiesInReply, productMenuShortcuts, selectionCartButtons, splitOrderNegationClauses } from './product-menu.ts';
import { ensureDatabaseAndCatalog } from './catalog-seed.ts';
import { flowReplyFromPayload } from './flow-reply.ts';
import { cartItemKey, catalogSelectionItem, selectionCartSummary, selectionQuantity, typedSelectionChanges } from './selection-cart.ts';
import { hasReliefCue, safeReplyText, symptomReplyText, type ReplyOutcome } from './customer-reply.ts';
import { measureStage, type StageLatency } from './stage-latency.ts';

export type BatchOutcome = { success: boolean; orderId?: string; status: string; error?: string; outboxIds?: string[] };
type ClarificationDraft = { id: string; batch_key: string; revision: number; notes: string | null; updated_at: number; missing_slots?: string };
const SELECTION_CART_NOTES = 'WhatsApp selection cart (awaiting confirmation)';

function draftSlots(questions: string[]): MissingDraftSlot[] {
  return questions.map(question => {
    const product = question.match(/"([^"]+)"/)?.[1];
    const field = /(?:product name|exact name|could not (?:identify|be recognised))/i.test(question) ? 'product'
      : /\b(?:price|paise|mrp)\b/i.test(question) ? 'price'
      : /\b(?:quantity|how many|pack size|unit)\b/i.test(question) ? 'quantity'
      : /\b(?:form|strength)\b/i.test(question) ? 'variant' : 'confirmation';
    return { field, ...(product ? { product } : {}), question };
  });
}

const GENERIC_PRODUCT_WORDS = /^(?:product|unknown|unreadable|item|please|order|send|want|need|buy|give|something|anything|pack|bottle|classical|classic)s?$/i;
const PLACEHOLDER_ITEM_NAME = /^(?:unknown(?:\s+(?:product|item))?|unreadable(?:\s+(?:product|item))?|unidentified(?:\s+(?:product|item))?|clarification\s+needed|illegible(?:\s+(?:product|item))?)$/i;
const PRODUCT_FORM_WORDS = new Set([
  'syrup', 'balm', 'oil', 'churna', 'chooranam', 'tailam', 'lehyam', 'legiyam',
  'tablet', 'tablets', 'capsule', 'capsules', 'drops', 'gel', 'cream', 'powder',
  'kwatham', 'arishtam', 'vati'
]);
const IGNORED_IDENTITY_WORDS = new Set([
  'packet', 'packets', 'strip', 'strips', 'box', 'boxes', 'jar', 'jars', 'piece', 'pieces',
  'pkt', 'pkts', 'tab', 'tabs', 'cap', 'caps', 'tube', 'tubes', 'pouch', 'pouches',
  'unit', 'units', 'portion', 'portions', 'sachet', 'sachets',
  'kg', 'g', 'mg', 'ml', 'l', 'gram', 'grams', 'litre', 'litres', 'liter', 'liters',
  'millilitre', 'millilitres', 'milliliter', 'milliliters',
  'rs', 'inr', 'rupee', 'rupees', 'paise',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'half', 'quarter', 'dozen',
  'of', 'the', 'for', 'me', 'my', 'a', 'an', 'to', 'in', 'on', 'with', 'and', 'or',
  'it', 'that', 'this', 'same', 'make', 'set', 'change', 'quantity', 'count',
  'instead', 'meant', 'can', 'could', 'would', 'you', 'will', 'take', 'add', 'deliver',
  'more', 'another', 'also', 'extra', 'only', 'just', 'actually', 'correction', 'hi', 'hello', 'hey',
  'no', 'not', 'never', 'stop', 'cancel', 'without', 'neither', 'do', 'did', 'does',
  'don', 'didn', 'doesn', 'won', 'isn', 'aren', 'wasn', 'weren', 'haven', 'hasn', 'hadn',
  'wouldn', 'shouldn', 'couldn', 'please', 'send', 'order', 'want', 'need', 'buy', 'give', 'remove'
]);
const POLITE_FILLER = /^(?:hi+|hey+|hello|hiya|ok(?:ay)?|thanks(?: a lot| very much| so much)?|thank you(?: very much)?|got it|understood|noted|sure|yes|alright|please|pls|plz|kindly)[.!,\s]*$/i;
const REQUESTED_ITEM_QUESTION = 'Please confirm the requested item ';
const QUANTITY_UNIT_SUFFIX = /^(?:bottles?|packs?|packets?|pkts?|strips?|tablets?|tabs?|capsules?|caps?|boxes?|tubes?|jars?|pieces?|units?|portions?|sachets?|pouch(?:es)?|kg|g|ml|l|lit(?:re|er)s?|grams?|millilit(?:re|er)s?)\b/i;
const COMMAND_PREFIX = /^(?:(?:now|please|also)\s+)*(?:(?:can|could|would)\s+you\s+)?(?:(?:send|give|deliver|add|order|buy|make)(?:\s+(?:me|it|that))?|(?:i\s+)?(?:need|want|would like)|i(?:['’]ll| will)\s+(?:take|buy|order))?(?:\s+(?:another|extra))?\s*$/i;
const isAdditiveClause = (text: string) =>
  /\b(?:also|another|more|extra|add)\b/i.test(text) && !/\b(?:instead|rather|correction)\b/i.test(text);
function normalizeCountUnit(unit?: string): string | undefined {
  if (!unit) return;
  if (/^(?:tab|tablet)s?$/.test(unit)) return 'tablet';
  if (/^(?:pack|packet|pkt)s?$/.test(unit)) return 'pack';
  if (/^(?:cap|capsule)s?$/.test(unit)) return 'capsule';
  if (/^(?:sachets?|pouch(?:es)?)$/.test(unit)) return 'sachet';
  return unit === 'boxes' ? 'box' : unit.replace(/s$/, '');
}

function normalizeFormToken(word: string): string {
  if (word === 'tablets') return 'tablet';
  if (word === 'capsules') return 'capsule';
  return word;
}

const normalizeGroupedCommas = normalizeOrderText;

function strengthTokensCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  const ma = a.match(/^(\d+(?:\.\d+)?)(mg|mcg|iu)?$/);
  const mb = b.match(/^(\d+(?:\.\d+)?)(mg|mcg|iu)?$/);
  if (!ma || !mb || ma[1] !== mb[1]) return false;
  return !ma[2] || !mb[2] || ma[2] === mb[2];
}

function tokensCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  return strengthTokensCompatible(a, b);
}

function extractIdentityTokenSequence(value: string): string[] {
  const lower = normalizeGroupedCommas(value).toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(/(\d+(?:\.\d+)?)\s*(mg|mcg|iu)?|([\p{L}]+)/gu)) {
    if (match[1]) {
      const num = match[1];
      const strengthUnit = match[2];
      if (strengthUnit) {
        tokens.push(`${num}${strengthUnit}`);
        continue;
      }
      const start = match.index ?? 0;
      const after = lower.slice(start + match[0].length).trimStart();
      if (QUANTITY_UNIT_SUFFIX.test(after)) continue;
      if (/^(?:rupees|rs\.?|inr|paise)\b/i.test(after)) continue;
      const before = lower.slice(0, start);
      if (/(?:₹|rs\.?|inr)\s*$/i.test(before)) continue;
      if (start === 0 || COMMAND_PREFIX.test(before.trim())) {
        if (/^[\p{L}]/u.test(after)) continue;
      }
      tokens.push(num);
      continue;
    }
    const word = match[3];
    if (!word || word.length <= 1 || GENERIC_PRODUCT_WORDS.test(word) || IGNORED_IDENTITY_WORDS.has(word)) continue;
    tokens.push(PRODUCT_FORM_WORDS.has(word) ? normalizeFormToken(word) : word);
  }
  return tokens;
}

function extractIdentityTokens(value: string): { forms: string[]; strengths: string[]; core: string[] } {
  const lower = normalizeGroupedCommas(value).toLowerCase();
  const forms: string[] = [];
  const strengths: string[] = [];
  const core: string[] = [];

  for (const match of lower.matchAll(/(\d+(?:\.\d+)?)\s*(mg|mcg|iu)?|([\p{L}]+)/gu)) {
    if (match[1]) {
      const num = match[1];
      const strengthUnit = match[2];
      if (strengthUnit) {
        strengths.push(`${num}${strengthUnit}`);
        continue;
      }
      const start = match.index ?? 0;
      const after = lower.slice(start + match[0].length).trimStart();
      if (QUANTITY_UNIT_SUFFIX.test(after)) continue;
      if (/^(?:rupees|rs\.?|inr|paise)\b/i.test(after)) continue;
      const before = lower.slice(0, start);
      if (/(?:₹|rs\.?|inr)\s*$/i.test(before)) continue;
      if (start === 0 || COMMAND_PREFIX.test(before.trim())) {
        // Leading number (e.g. "2 Triphala", "send 2 Dolo 500") is a quantity if followed by letters
        if (/^[\p{L}]/u.test(after)) continue;
      }
      strengths.push(num);
      continue;
    }
    const word = match[3];
    if (!word || word.length <= 1 || GENERIC_PRODUCT_WORDS.test(word) || IGNORED_IDENTITY_WORDS.has(word)) continue;
    if (PRODUCT_FORM_WORDS.has(word)) {
      forms.push(normalizeFormToken(word));
    } else {
      core.push(word);
    }
  }

  return {
    forms: [...new Set(forms)],
    strengths: [...new Set(strengths)],
    core: [...new Set(core)]
  };
}

function splitItemClauses(text: string, itemRawName?: string): string[] {
  const baseClauses = normalizeGroupedCommas(text)
    .split(/[,;\n]+|\.(?!\d)|\s+\bplus\b\s+|\s*\+\s*/i)
    .map(part => part.trim())
    .filter(Boolean);
  const itemHasAnd = Boolean(itemRawName && /\b(?:and|&)\b/i.test(itemRawName));
  const formOrPrice = /\b(?:syrup|balm|oil|churna|chooranam|tailam|lehyam|legiyam|powder|tablets?|capsules?|drops|gel|cream|kwatham|arishtam|vati|rupees|rs\.?|inr|paise)\b|₹/i;
  const clauses: string[] = [];
  for (const base of baseClauses) {
    const segs = base.split(/\s+(?:and|&)\s+/i).map(s => s.trim()).filter(Boolean);
    for (const seg of segs) clauses.push(seg);
    if (itemHasAnd && segs.length > 1) {
      for (let i = 0; i < segs.length - 1; i++) {
        if (!formOrPrice.test(segs[i]) && !QUANTITY_UNIT_SUFFIX.test(segs[i])) {
          clauses.push(`${segs[i]} and ${segs[i + 1]}`);
        }
      }
    }
  }
  return clauses;
}

function clauseMatchesProductSymmetrically(clauseText: string, targetName: string): boolean {
  const cId = extractIdentityTokens(clauseText);
  const tId = extractIdentityTokens(targetName);
  if (cId.forms.length && tId.forms.length && !cId.forms.some(f => tId.forms.includes(f))) {
    return false;
  }
  if (cId.strengths.length || tId.strengths.length) {
    const allMatch =
      cId.strengths.every(cs => tId.strengths.some(ts => strengthTokensCompatible(cs, ts))) &&
      tId.strengths.every(ts => cId.strengths.some(cs => strengthTokensCompatible(ts, cs)));
    if (!allMatch) return false;
  }
  if (!cId.core.length || !tId.core.length) return false;
  return cId.core.every(w => tId.core.includes(w)) && tId.core.every(w => cId.core.includes(w));
}

function contiguousTokensInClause(clause: string, name: string): boolean {
  const clauseId = extractIdentityTokens(clause);
  const nameId = extractIdentityTokens(name);
  if (clauseId.forms.length && nameId.forms.length && !clauseId.forms.some(f => nameId.forms.includes(f))) {
    return false;
  }
  if (clauseId.strengths.length && nameId.strengths.length &&
      !clauseId.strengths.some(cs => nameId.strengths.some(ns => strengthTokensCompatible(cs, ns)))) {
    return false;
  }
  const nameSeq = extractIdentityTokenSequence(name);
  const clauseSeq = extractIdentityTokenSequence(clause);
  if (!nameSeq.length || clauseSeq.length < nameSeq.length) return false;
  for (let i = 0; i <= clauseSeq.length - nameSeq.length; i++) {
    if (nameSeq.every((tok, j) => tokensCompatible(clauseSeq[i + j], tok))) return true;
  }
  return false;
}

function groundedProduct(clause: string, name: string): boolean {
  if (!clauseMatchesProductSymmetrically(clause, name)) return false;
  const coreSequence = (text: string) => extractIdentityTokenSequence(text)
    .filter(token => !PRODUCT_FORM_WORDS.has(token));
  const source = coreSequence(clause);
  const target = coreSequence(name);
  return source.length === target.length && source.every((token, index) => tokensCompatible(token, target[index]));
}

function mentionsProduct(text: string, name: string): boolean {
  const textId = extractIdentityTokens(text);
  const nameId = extractIdentityTokens(name);
  if (textId.forms.length && nameId.forms.length && !textId.forms.some(f => nameId.forms.includes(f))) {
    return false;
  }
  if (textId.strengths.length && nameId.strengths.length &&
      !textId.strengths.some(ts => nameId.strengths.some(ns => strengthTokensCompatible(ts, ns)))) {
    return false;
  }
  const productTokens = nameId.core.length ? nameId.core : [...nameId.forms, ...nameId.strengths];
  if (!productTokens.length) return false;
  const sourceTokens = [...textId.core, ...textId.forms, ...textId.strengths];
  const matched = productTokens.filter(word => sourceTokens.some(st => tokensCompatible(st, word)));
  if (productTokens.length === 1) return matched.length >= 1;
  return matched.length > productTokens.length / 2;
}

const isPriceAnswer = (text: string): boolean =>
  /^(?:please\s+)?(?:(?:make (?:it|that)|it(?:'s| is)|around)\s+)?(?:(?:₹|rs\.?|inr)\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:rupees|rs\.?|inr|paise))(?:\s+please)?[.!]?$/i.test(normalizeGroupedCommas(text).trim());

function productIdentityConflicts(currentText: string, draftNames: string[]): boolean {
  if (isQuantityAnswer(currentText) || isPriceAnswer(currentText) || POLITE_FILLER.test(currentText.trim())) return false;
  const significantDrafts = draftNames
    .map(name => ({ name, id: extractIdentityTokens(name) }))
    .filter(({ id }) => id.forms.length || id.strengths.length || id.core.length);
  if (!significantDrafts.length) return false;

  const andName = draftNames.find(n => /\b(?:and|&)\b/i.test(n));
  const clauses = splitItemClauses(currentText, andName);
  for (const clause of clauses) {
    const textId = extractIdentityTokens(clause);
    if (!textId.forms.length && !textId.strengths.length && !textId.core.length) continue;
    const matchesAnyDraft = significantDrafts.some(({ name, id: nameId }) => {
      const formConflict = Boolean(textId.forms.length && nameId.forms.length && !textId.forms.some(f => nameId.forms.includes(f)));
      const strengthConflict = Boolean(
        textId.strengths.length && nameId.strengths.length &&
        !textId.strengths.some(ts => nameId.strengths.some(ns => strengthTokensCompatible(ts, ns)))
      );
      const hasUnmatchedTextCore = textId.core.some(w => !nameId.core.includes(w));
      return mentionsProduct(clause, name) && !formConflict && !strengthConflict && !hasUnmatchedTextCore;
    });
    if (!matchesAnyDraft) return true;
  }
  return false;
}

function isPlaceholderItemName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || PLACEHOLDER_ITEM_NAME.test(trimmed)) return true;
  const tokens = extractIdentityTokens(trimmed);
  return !tokens.forms.length && !tokens.strengths.length && !tokens.core.length;
}

function hasKnownVariantConflict(currentText: string, draftNames: string[]): boolean {
  if (isQuantityAnswer(currentText)) return false;
  const textId = extractIdentityTokens(currentText);
  if (!textId.forms.length && !textId.strengths.length) return false;
  for (const name of draftNames) {
    const nameId = extractIdentityTokens(name);
    if (!nameId.core.length) continue;
    if (!nameId.core.every(w => textId.core.includes(w))) continue;
    const formConflict = Boolean(textId.forms.length && nameId.forms.length && !textId.forms.some(f => nameId.forms.includes(f)));
    const strengthConflict = Boolean(
      textId.strengths.length && nameId.strengths.length &&
      !textId.strengths.some(ts => nameId.strengths.some(ns => strengthTokensCompatible(ts, ns)))
    );
    if (formConflict || strengthConflict) return true;
  }
  return false;
}

function allIdentityTokensMentioned(text: string, name: string): boolean {
  const textId = extractIdentityTokens(text);
  const nameId = extractIdentityTokens(name);
  if (textId.forms.length && nameId.forms.length && !textId.forms.some(f => nameId.forms.includes(f))) {
    return false;
  }
  if (textId.strengths.length && nameId.strengths.length &&
      !textId.strengths.some(ts => nameId.strengths.some(ns => strengthTokensCompatible(ts, ns)))) {
    return false;
  }
  const required = [...nameId.core, ...nameId.forms, ...nameId.strengths];
  if (!required.length) return false;
  const sourceTokens = [...textId.core, ...textId.forms, ...textId.strengths];
  return required.every(token => sourceTokens.some(st => tokensCompatible(st, token)));
}

function statedPricesPaiseInReply(text: string): number[] {
  const normalized = normalizeGroupedCommas(text);
  const prices: number[] = [];
  for (const m of normalized.matchAll(/(?:₹|rs\.?|inr)\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:rupees|rs\.?|inr)\b|(\d+)\s*paise\b/gi)) {
    if (m[1]) prices.push(Math.round(Number(m[1]) * 100));
    else if (m[2]) prices.push(Math.round(Number(m[2]) * 100));
    else if (m[3]) prices.push(Number(m[3]));
  }
  return prices;
}

function quantityMatchesReply(text: string, item: ExtractedItem): boolean {
  const quantities = orderQuantitiesInReply(text);
  return quantities.length > 0 && quantities.every(({ value }) => value === item.quantity);
}

export async function sha256Hex(message: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministically derives an HMAC-scoped secret bill token for customer view.
 * Plaintext token is never persisted in the database; only token_hash is stored at rest.
 * Requires AUTH_SECRET from environment.
 */
export async function deriveBillToken(secret: string, orderId: string, revision: number = 1): Promise<string> {
  if (!secret) {
    throw new Error('AUTH_SECRET is required to derive bill token');
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = enc.encode(`${orderId}:rev${revision}`);
  const signature = await crypto.subtle.sign('HMAC', key, data);
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export class OrderProcessor {
  /**
   * Process a frozen batch of inbound messages for a customer.
   * Includes bounded recent conversation context to resolve clarifications without repeating previous orders.
   * Atomic single D1 transaction covers order, items, messages, bill, outbox, and event.
   * Strictly enforces media presence: if media download is pending, returns nonterminal media_pending;
   * if failed/unsupported, creates review_required order (NEVER partial caption-only orders).
   */
  static async processBatch(
    db: D1Database,
    env: Env,
    batchKey: string,
    customerWaId: string,
    messageIds: string[],
    existingOrderId?: string,
    stages?: StageLatency
  ): Promise<BatchOutcome> {
    const now = Math.floor(Date.now() / 1000);
    const terminalId = `evt_batch_terminal_${batchKey}`;
    let resumedDraftId: string | undefined;
    let expectedDraftUpdatedAt = 0;
    let updatingSelectionCart = false;
    const replyIds = new Map<D1PreparedStatement, string>();
    const readTerminal = async (): Promise<BatchOutcome | undefined> => {
      const row = await measureStage(stages, 'd1ReadMs', () => db.prepare('SELECT details_json FROM admin_events WHERE cursor_id = ?1')
        .bind(terminalId).first<{ details_json: string }>());
      if (!row) return;
      const { terminalStatus, orderId, outboxIds } = JSON.parse(row.details_json);
      return { success: true, status: terminalStatus, ...(outboxIds?.length ? { outboxIds } : {}), ...(orderId ? { orderId } : {}) };
    };
    const commitTerminal = async (
      status: string, orderId: string | undefined, eventType: string, statements: D1PreparedStatement[],
      details: Record<string, unknown> = {}
    ): Promise<BatchOutcome> => {
      try {
        const committed = await db.batch([
          db.prepare(`
            INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
          `).bind(terminalId, eventType, eventType.startsWith('order.') ? 'order' : 'batch',
            eventType.startsWith('order.') && orderId ? orderId : batchKey, customerWaId,
            JSON.stringify({ ...details, terminalStatus: status, orderId: orderId ?? null,
              outboxIds: statements.flatMap(statement => replyIds.get(statement) ?? []) }), now),
          ...statements,
          db.prepare(`
            UPDATE outbox SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
            WHERE dedupe_key = ?2 AND status IN ('pending', 'failed')
          `).bind(now, `${existingOrderId ? 'out_ack_retry_' : 'out_ack_'}${batchKey}`)
        ]);
        const outboxIds = statements.flatMap((statement, index) => {
          const id = replyIds.get(statement);
          return id && committed[index + 1]?.meta?.changes ? [id] : [];
        });
        return { success: true, status, ...(outboxIds.length ? { outboxIds } : {}), ...(orderId ? { orderId } : {}) };
      } catch (error) {
        if (/unique constraint|not null constraint|SQLITE_CONSTRAINT/i.test(String(error))) {
          const winner = await readTerminal();
          if (winner) return winner;
          // Draft-resolve race: admin claimed ('processing') or another batch modified this draft
          if (resumedDraftId) {
            const draftOrder = await db.prepare('SELECT id, status, updated_at FROM orders WHERE id = ?1')
              .bind(resumedDraftId).first<{ id: string; status: string; updated_at: number }>();
            if (draftOrder && (draftOrder.status !== 'clarification_needed' || draftOrder.updated_at !== expectedDraftUpdatedAt)) {
              const ackDedupeKey = `${existingOrderId ? 'out_ack_retry_' : 'out_ack_'}${batchKey}`;
              const conflictEventType = draftOrder.status === 'processing'
                ? 'order.draft_conflict_processing'
                : 'order.draft_conflict_resolved';
              const conflictReply = updatingSelectionCart && draftOrder.status === 'clarification_needed'
                ? reply(`out_selection_conflict_${batchKey}`, {
                    type: 'text', text: 'Your selection changed before this action could be applied. Use the latest selection message to check the cart and try again.'
                  })
                : undefined;
              const conflictOutboxIds = conflictReply ? [replyIds.get(conflictReply)!] : [];
              await db.batch([
                db.prepare(`
                  INSERT OR IGNORE INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
                  VALUES (?1, ?2, 'order', ?3, ?4, ?5, ?6)
                `).bind(
                  terminalId, conflictEventType, draftOrder.id, customerWaId,
                  JSON.stringify({ terminalStatus: draftOrder.status, orderId: draftOrder.id,
                    draftRaceLoser: true, outboxIds: conflictOutboxIds }),
                  now
                ),
                ...(conflictReply ? [conflictReply] : []),
                db.prepare(`
                  UPDATE outbox SET status = 'cancelled', error_message = 'ACK_SUPPRESSED_FINAL_READY', updated_at = ?1
                  WHERE dedupe_key = ?2 AND status IN ('pending', 'failed')
                `).bind(now, ackDedupeKey)
              ]);
              return { success: true, orderId: draftOrder.id, status: draftOrder.status,
                ...(conflictOutboxIds.length ? { outboxIds: conflictOutboxIds } : {}) };
            }
          }
        }
        throw error;
      }
    };
    const reply = (key: string, payload: Omit<OutboxMessagePayload, 'to'>) => {
      const id = `out_${crypto.randomUUID()}`;
      const statement = db.prepare(`
        INSERT INTO outbox (id, dedupe_key, customer_wa_id, payload_json, message_type, status, attempts, next_attempt_at, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6, ?6)
        ON CONFLICT(dedupe_key) DO NOTHING
      `).bind(id, key, customerWaId,
        JSON.stringify({ to: customerWaId, ...(existingOrderId ? { orderId: existingOrderId } : {}), ...payload }), payload.type, now);
      replyIds.set(statement, id);
      return statement;
    };
    const sendMenu = (messages: WhatsAppInteractive[], details: Record<string, unknown> = {}) =>
      commitTerminal('menu_handled', undefined, 'customer.product_menu_queued', messages.map((interactive, index) =>
        reply(`${batchKey}_menu_${index}`, { type: 'interactive', interactive })), { ...details, messageCount: messages.length });
    const review = (reason: string, sourceIds: string[], text: string) => {
      const orderId = existingOrderId || `ord_rev_${crypto.randomUUID()}`;
      return commitTerminal('review_required', orderId, 'order.review_required', [
        db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'review_required', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET status = 'review_required', notes = excluded.notes, updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, reason, now),
        ...sourceIds.map(id => db.prepare(
          'INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)'
        ).bind(orderId, id, now)),
        reply(`out_review_${batchKey}`, { type: 'text', text })
      ], { batchKey, reason, messageCount: sourceIds.length });
    };

    const terminal = await readTerminal();
    if (terminal) return terminal;
    for (const [key, status] of [
      [`out_review_${batchKey}`, 'review_required'], [`out_clarification_${batchKey}`, 'clarification_needed'],
      [`out_clar_${batchKey}`, 'clarification_needed'], [`out_enquiry_${batchKey}`, 'enquiry_handled'],
      [`out_other_${batchKey}`, 'other_handled'], [`${batchKey}_menu_0`, 'menu_handled']
    ]) {
      if (await db.prepare('SELECT id FROM outbox WHERE dedupe_key = ?1').bind(key).first()) {
        if (!existingOrderId && ['review_required', 'clarification_needed'].includes(status)) {
          const ids = [...new Set(messageIds)];
          const msgPlaceholders = ids.map((_, i) => `?${i + 5}`).join(',');
          const orderRow = ids.length ? await db.prepare(`
              SELECT o.id FROM orders o
              JOIN order_messages om ON om.order_id = o.id
              WHERE o.customer_wa_id = ?1 AND o.status = ?2
              GROUP BY o.id
              HAVING COUNT(DISTINCT om.message_id) = ?4
                AND COUNT(DISTINCT CASE WHEN om.message_id IN (${msgPlaceholders}) THEN om.message_id END) = ?4
              ORDER BY (o.batch_key = ?3) DESC, o.created_at DESC, o.rowid DESC LIMIT 1
            `).bind(customerWaId, status, batchKey, ids.length, ...ids).first<{ id: string }>()
             : await db.prepare(`SELECT id FROM orders WHERE batch_key = ?1 AND customer_wa_id = ?2 AND status = ?3
                AND NOT EXISTS (SELECT 1 FROM order_messages WHERE order_id = orders.id)`)
              .bind(batchKey, customerWaId, status).first<{ id: string }>();
          return { success: true, status, ...(orderRow ? { orderId: orderRow.id } : {}) };
        }
        return { success: true, status, ...(existingOrderId ? { orderId: existingOrderId } : {}) };
      }
    }
    if (!existingOrderId) {
      const existingOrder = await db.prepare(
        `SELECT id, status FROM orders WHERE batch_key = ?1 AND customer_wa_id = ?2
          AND status IN ('placed', 'clarification_needed', 'review_required', 'cancelled')
          AND (
            NOT EXISTS (SELECT message_id FROM order_messages WHERE order_id = orders.id
              EXCEPT SELECT value FROM json_each(?3))
            AND NOT EXISTS (SELECT value FROM json_each(?3)
              EXCEPT SELECT message_id FROM order_messages WHERE order_id = orders.id)
          )`
      ).bind(batchKey, customerWaId, JSON.stringify(messageIds)).first<{ id: string; status: string }>();

      if (existingOrder) {
        return { success: true, orderId: existingOrder.id, status: existingOrder.status };
      }
    } else {
      const order = await db.prepare('SELECT status FROM orders WHERE id = ?1')
        .bind(existingOrderId).first<{ status: string }>();
      if (order && ['review_required', 'placed', 'cancelled'].includes(order.status)) {
        return { success: true, orderId: existingOrderId, status: order.status === 'placed' ? 'placed' : 'review_required' };
      }
    }

    // 2. Validate mandatory environment configuration
    const authSecret = env.AUTH_SECRET;
    if (!authSecret) {
      throw new Error('AUTH_SECRET is required on server for cryptographic bill security');
    }

    const rawAppUrl = (env.PUBLIC_APP_URL || 'https://whatsapp-cloudflare-dashboard.sanpro.workers.dev').trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawAppUrl);
    } catch {
      throw new Error(`Invalid PUBLIC_APP_URL: "${rawAppUrl}"`);
    }

    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`PUBLIC_APP_URL must use https:// protocol, got: ${parsedUrl.protocol}`);
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error('PUBLIC_APP_URL must not contain embedded user credentials');
    }
    const publicAppUrl = parsedUrl.origin;

    // 3. Check if automation is globally paused
    const placeholders = messageIds.map((_, i) => `?${i + 1}`).join(',');
    const [pausedConfig, activeClarOrder, messageRows] = await measureStage(stages, 'd1ReadMs', () => Promise.all([
      db.prepare("SELECT value_json FROM automation_config WHERE key = 'automation_paused'")
        .first<{ value_json: string }>(),
      existingOrderId ? null : db.prepare(`
        SELECT id, batch_key, revision, notes, updated_at, (
          SELECT json_extract(details_json, '$.missingSlots') FROM admin_events
          WHERE entity_type = 'order' AND entity_id = orders.id
            AND event_type = 'order.clarification_requested'
            AND CASE WHEN json_valid(details_json) THEN
              json_extract(details_json, '$.draftUpdatedAt') = orders.updated_at
              AND json_extract(details_json, '$.canonicalNotes') = orders.notes
              AND json_type(details_json, '$.missingSlots') = 'array'
            END
          ORDER BY id DESC LIMIT 1
        ) AS missing_slots FROM orders
        WHERE customer_wa_id = ?1 AND status = 'clarification_needed' ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).bind(customerWaId).first<ClarificationDraft>(),
      messageIds.length > 15 ? null : db.prepare(`
        SELECT * FROM messages WHERE id IN (${placeholders}) AND customer_wa_id = ?${messageIds.length + 1}
          AND direction = 'inbound'
        ORDER BY created_at ASC, rowid ASC
      `).bind(...messageIds, customerWaId).all<Message>()
    ]));

    if (pausedConfig) {
      try {
        const val = JSON.parse(pausedConfig.value_json);
        if (val?.paused === true) {
          await this.logAdminEvent(db, 'automation.paused_skip', 'batch', batchKey, customerWaId, {
            reason: 'Automation is paused by admin'
          });
          return { success: false, status: 'paused', error: 'Automation is currently paused' };
        }
      } catch {
        // Ignore parse error
      }
    }

    // 3b. Check for one active open clarification draft for this customer to resolve follow-ups
    let clarSourceMessages: Message[] = [];
    let verifiedItems: ValidatedOrderItem[] = [];

    if (activeClarOrder) {
      const [stored, { results: clarMsgs }] = await measureStage(stages, 'd1ReadMs', () => Promise.all([
        db.prepare(`
          SELECT sku, name, raw_input_name AS rawInputName, quantity, unit_price_paise AS unitPricePaise,
            tax_paise AS taxPaise, total_paise AS totalPaise, price_source AS priceSource,
            hsn_code AS hsnCode, gst_rate AS gstRate
          FROM order_items WHERE order_id = ?1 ORDER BY rowid
        `).bind(activeClarOrder.id).all<ValidatedOrderItem>(),
        db.prepare(`
          SELECT messages.* FROM messages JOIN order_messages ON messages.id = order_messages.message_id
          WHERE order_messages.order_id = ?1 AND messages.customer_wa_id = ?2 AND messages.direction = 'inbound'
        `).bind(activeClarOrder.id, customerWaId).all<Message>()
      ]));
      verifiedItems = stored.results ?? [];
      clarSourceMessages = clarMsgs || [];
    }

    // 4. Batch Bounds: limit message count
    if (messageIds.length > 15) {
      return review('Batch exceeds limit of 15 messages. Requires manual review.', messageIds,
        'Your order has not been placed. This message batch needs a staff review; please wait for the store to follow up.');
    }

    // 5. Fetch the actual message records
    const messages = messageRows?.results ?? [];

    if (messages.length === 0) {
      if (existingOrderId) {
        await db.prepare("UPDATE orders SET status = 'failed', notes = 'No matching messages found for batch', updated_at = ?1 WHERE id = ?2").bind(now, existingOrderId).run();
      }
      return { success: false, status: 'no_messages', error: 'No matching messages found for batch' };
    }
    const sourceIds = messages.map(message => message.id);

    // 6. Media Validation & Download Check (CRITICAL: NEVER partially process caption-only on missing media)
    for (const msg of messages) {
      const isMediaMessage = ['image', 'document', 'audio', 'video', 'sticker'].includes(msg.type) ||
        Boolean(msg.media_mime) ||
        Boolean(msg.media_filename);

      if (isMediaMessage && !msg.media_r2_key) {
        // Check if media download permanently failed
        const isPermanentFailure = msg.status === 'failed' ||
          msg.error_code != null ||
          (msg.body && (
            msg.body.includes('[Media download failed') ||
            msg.body.includes('MEDIA_FAILURE') ||
            msg.body.includes('MEDIA_DOWNLOAD_FAILED') ||
            msg.body.includes('MEDIA_UNRESOLVABLE') ||
            msg.body.includes('media_capped_free_limit')
          ));

        if (isPermanentFailure) {
          return review(`Attachment download failed for message ${msg.id}: ${msg.error_message || 'media unavailable'}.`,
            sourceIds, 'We received your message with an attachment, but could not download the file. Please resend the photo or prescription.');
        }

        // Check if download is still pending (bounded wait window up to 20 seconds from message creation)
        const messageAge = now - (msg.created_at || now);
        if (messageAge < 20) {
          // Non-terminal: DO will re-arm alarm to wait for download to finish
          return { success: false, status: 'media_pending', error: `Media download in progress for message ${msg.id}` };
        }

        // Bounded wait exceeded (>20s): mark review_required
        return review(`Media download timed out after ${messageAge}s for message ${msg.id}.`,
          sourceIds, 'The attachment download timed out. Please resend the photo or prescription.');
      }

      // Validate supported MIME type: only image and PDF supported for extraction
      if (isMediaMessage && msg.media_r2_key) {
        const mime = (msg.media_mime || '').toLowerCase();
        const isSupportedMime = mime.startsWith('image/') || mime === 'application/pdf' || msg.media_filename?.endsWith('.pdf');
        if (!isSupportedMime) {
          return review(`Unsupported media type "${msg.media_mime || msg.type}" for message ${msg.id}. Automated extraction only supports images and PDFs.`,
            sourceIds, 'We received your audio/video attachment, but our automated system can only process photos and PDF documents. Please send an image or text message.');
        }
      }
    }

    // 7. Fetch bounded recent customer messages (last 6 messages outside current batch) for context
    const historyPlaceholders = messageIds.map((_, i) => `?${i + 2}`).join(',');
    const [{ results: recentHistory }, customer] = await measureStage(stages, 'd1ReadMs', () => Promise.all([
      db.prepare(`
        SELECT * FROM messages
        WHERE customer_wa_id = ?1 AND id NOT IN (${historyPlaceholders})
        ORDER BY created_at DESC, rowid DESC
        LIMIT 6
      `).bind(customerWaId, ...messageIds).all<Message>(),
      db.prepare('SELECT name FROM customers WHERE wa_id = ?1')
        .bind(customerWaId).first<{ name: string | null }>()
    ]));

    const recentContext = (recentHistory || []).reverse();

    // 8. Retrieve attached media binaries from R2 with r2Obj.size check BEFORE arrayBuffer
    const mediaBuffers: Array<{ messageId: string; mime: string; buffer: ArrayBuffer; filename?: string }> = [];
    let totalMediaBytes = 0;
    const MAX_INDIVIDUAL_BYTES = 5 * 1024 * 1024; // 5 MB per file
    const MAX_TOTAL_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB total
    let unreadableAttachmentFound = false;
    let unreadableReason = '';

    for (const msg of messages) {
      if (msg.media_r2_key) {
        try {
          const r2Obj = await env.MEDIA_BUCKET.get(msg.media_r2_key);
          if (!r2Obj) {
            unreadableAttachmentFound = true;
            unreadableReason = `Attachment ${msg.media_r2_key} in message ${msg.id} could not be retrieved from storage.`;
            break;
          }

          // Check individual size BEFORE buffering
          if (r2Obj.size > MAX_INDIVIDUAL_BYTES) {
            unreadableAttachmentFound = true;
            unreadableReason = `Attachment ${msg.media_r2_key} (${r2Obj.size} bytes) exceeds 5MB limit.`;
            break;
          }

          // Check aggregate size BEFORE buffering
          totalMediaBytes += r2Obj.size;
          if (totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
            unreadableAttachmentFound = true;
            unreadableReason = `Total media size (${totalMediaBytes} bytes) exceeds 10MB limit.`;
            break;
          }

          const buf = await r2Obj.arrayBuffer();
          mediaBuffers.push({
            messageId: msg.id,
            mime: msg.media_mime || r2Obj.httpMetadata?.contentType || 'application/octet-stream',
            buffer: buf,
            filename: msg.media_filename || undefined
          });
        } catch (err: any) {
          unreadableAttachmentFound = true;
          unreadableReason = `Failed to read media attachment for message ${msg.id}: ${err?.message || String(err)}`;
          break;
        }
      }
    }

    if (unreadableAttachmentFound) {
      return review(unreadableReason, sourceIds,
        'We received your message with an attachment, but our automated system could not open it clearly. A pharmacy team member will review it shortly.');
    }

    const conversation = !existingOrderId && !mediaBuffers.length
      ? classifyConversationalBatch(messages, recentContext, Boolean(activeClarOrder))
      : { kind: 'unclassified' as const };
    const notes = activeClarOrder?.notes;
    const legacyQuestion = (notes?.startsWith('Which item would you like to cancel')
      ? notes.split('\n\n')[1] : notes) || 'Please provide the missing product name or quantity for your earlier order.';
    const missingSlots: MissingDraftSlot[] = activeClarOrder?.missing_slots
      ? JSON.parse(activeClarOrder.missing_slots)
      : activeClarOrder ? draftSlots(legacyQuestion.split(/;\s+(?=[A-Z])/).filter(Boolean)) : [];
    const draftQuestion = missingSlots.map(slot => slot.question).join('; ') || legacyQuestion;
    const extractionDraft = activeClarOrder ? {
      question: draftQuestion, missingSlots,
      verifiedItems: verifiedItems.filter(item => !isPlaceholderItemName(item.rawInputName) && !isPlaceholderItemName(item.name))
        .map(({ name, quantity }) => ({ name, quantity })),
      sources: clarSourceMessages
    } : undefined;
    let extractionWork: ReturnType<typeof AIGatewayService.extract> | undefined;
    let modelReply: string | undefined;
    let needsClinician = messages.some(message => hasReliefCue(message.body ?? ''));
    const extract = async (options: Partial<BoundedExtractionInput> = {}) => {
      const result = await (extractionWork ??= AIGatewayService.extract(env, {
        customerWaId, customerName: customer?.name, messages, recentContext, mediaBuffers, stages,
        ...(extractionDraft ? { draftContext: extractionDraft } : {}),
        ...options
      }).catch((error: unknown): Awaited<ReturnType<typeof AIGatewayService.extract>> => ({
        intent: 'other', items: [], issues: [], requiresManualReview: true, reviewReason: String(error)
      })));
      modelReply = result.replyText;
      needsClinician ||= result.symptomDetected === true;
      return result;
    };
    const copyFor = (outcome: ReplyOutcome) => safeReplyText(modelReply, needsClinician ? 'symptoms' : outcome);
    const withFacts = (facts: string, outcome: ReplyOutcome = 'clarification') => {
      const copy = copyFor(outcome);
      return copy ? `${copy}\n\n${facts}` : facts;
    };
    // Capture draft updated_at BEFORE repeatDraft or AI extraction so all draft-guarded writes share the snapshot.
    expectedDraftUpdatedAt = activeClarOrder?.updated_at ?? 0;
    const orderClauses = splitOrderNegationClauses(messages);
    const selectionCart = activeClarOrder?.notes === SELECTION_CART_NOTES;
    updatingSelectionCart = selectionCart;
    const selectionActions = !existingOrderId && !mediaBuffers.length ? messages.flatMap(message => {
      if (message.type !== 'interactive') return [];
      const action = cartActionFromReply(message.raw_payload, message.id);
      return action ? [action] : [];
    }) : [];
    const flowSelections = !existingOrderId && !mediaBuffers.length ? messages.flatMap(message => {
      if (message.type !== 'interactive') return [];
      const selection = flowReplyFromPayload(message.raw_payload, message.id);
      return selection ? [selection] : [];
    }) : [];
    const selectionReply = (text: string) => commitTerminal('menu_handled', undefined, 'customer.selection_guidance', [
      reply(`out_selection_${batchKey}`, { type: 'text', text })
    ]);
    const catalogForSelection = () => measureStage(stages, 'd1ReadMs', async () => {
      await ensureDatabaseAndCatalog(db);
      const { results } = await db.prepare('SELECT * FROM product_catalog WHERE is_active = 1 AND stock_quantity > 0')
        .all<ProductCatalogItem>();
      return new Map(results.map(product => [product.sku, product]));
    });
    const selectionGuard = () => db.prepare(`
      INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
      VALUES (?1, (SELECT CASE WHEN EXISTS (
        SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3
      ) THEN 'order.draft_resolved' ELSE NULL END), 'order', ?2, ?4, '{}', ?5)
    `).bind(`evt_draft_resolve_${resumedDraftId}_${expectedDraftUpdatedAt}`, resumedDraftId,
      expectedDraftUpdatedAt, customerWaId, now);
    const selectionSourceStatements = (orderId: string) => messages.map(message => db.prepare(`
      INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)
    `).bind(orderId, message.id, now));
    const selectionMessages = (
      items: ValidatedOrderItem[], products: Map<string, ProductCatalogItem>, intro: string, orderId: string, version = expectedDraftUpdatedAt
    ) => {
      const summary = selectionCartSummary(items, products);
      const body = `${intro}\n\n${summary}`;
      const interactive = selectionCartButtons(body.length <= 1024 ? body : `${intro}\n\nUse the buttons below to continue.`);
      return [
        ...(body.length > 1024 ? [reply(`out_selection_list_${batchKey}`, { type: 'text', text: summary, orderId })] : []),
        reply(`out_clarification_${batchKey}`, { type: 'interactive', interactive, orderId, selectionCartVersion: version })
      ];
    };
    const saveSelection = (items: ValidatedOrderItem[], products: Map<string, ProductCatalogItem>, intro: string) => {
      resumedDraftId = selectionCart ? activeClarOrder!.id : undefined;
      const id = resumedDraftId ?? `ord_cart_${crypto.randomUUID()}`;
      const updated = Math.max(now, expectedDraftUpdatedAt + 1);
      const statements = resumedDraftId ? [
        selectionGuard(),
        db.prepare(`UPDATE orders SET batch_key = ?1, updated_at = ?2
          WHERE id = ?3 AND status = 'clarification_needed' AND updated_at = ?4`)
          .bind(batchKey, updated, id, expectedDraftUpdatedAt),
        db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(id)
      ] : [db.prepare(`
        INSERT INTO orders (id, customer_wa_id, batch_key, status, notes, created_at, updated_at)
        VALUES (?1, ?2, ?3, (SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM orders WHERE customer_wa_id = ?2 AND status = 'clarification_needed'
        ) THEN 'clarification_needed' ELSE NULL END), ?4, ?5, ?5)
      `).bind(id, customerWaId, batchKey, SELECTION_CART_NOTES, updated)];
      return commitTerminal('clarification_needed', id, 'order.selection_cart_updated', [
        ...statements, ...itemStatements(id, items), ...selectionSourceStatements(id),
        ...selectionMessages(items, products, intro, id, updated)
      ], { cart: { version: 1, items: items.map(({ sku, name, quantity }) => ({ ...(sku ? { sku } : { name }), quantity })) }, draftUpdatedAt: updated });
    };
    if (selectionActions.length || flowSelections.length) {
      if (activeClarOrder && !selectionCart) {
        return selectionReply('Please resolve or cancel your earlier order clarification before starting a new selection.');
      }
      const mixedText = messages.some(message => message.type === 'text' && !POLITE_FILLER.test(message.body ?? ''));
      if (selectionActions.length && (flowSelections.length || mixedText)) {
        return selectionReply('No order was placed. Please send product changes separately, then tap Confirm Order when your selection is ready.');
      }
      const products = await catalogForSelection();
      const refreshed = (items: ValidatedOrderItem[]) => items.map(item => {
        if (!item.sku) return item;
        const product = products.get(item.sku);
        return product && catalogSelectionItem(product, item.quantity);
      });
      if (flowSelections.length) {
        if (flowSelections.length > 1) return selectionReply('Please submit one product selection at a time. No order was placed.');
        const [flow] = flowSelections;
        if (flow.invalid) return selectionReply('We could not read all of your Flow selections. Please check the form and submit again. No order was placed.');
        if (flow.skus.length > 30) return selectionReply('Please select no more than 30 different products per order.');
        const quantities = new Map<string, unknown>();
        const clarifications: string[] = [];
        let unassignedQuantity = false;
        if (typeof flow.quantities === 'string') {
          const rawQuantities = flow.quantities.split(/[,;\n]/).map(part => part.trim()).filter(Boolean);
          if (flow.skus.length === 1 && rawQuantities.length === 1 && isQuantityAnswer(rawQuantities[0])) {
            quantities.set(flow.skus[0], rawQuantities.pop());
          }
          for (const clause of rawQuantities) {
            const parsed = clause.match(/^(.+?)\s*[:=]\s*(.+)$/);
            const product = parsed && flow.skus.map(sku => products.get(sku))
              .find(item => item && [item.sku, item.name, item.classical_name].some(alias => alias?.toLowerCase() === parsed[1].trim().toLowerCase()));
            if (!product || !parsed || quantities.has(product.sku)) {
              unassignedQuantity = true;
              continue;
            }
            quantities.set(product.sku, parsed[2]);
          }
        } else if (flow.quantities) {
          for (const [sku, quantity] of Object.entries(flow.quantities)) {
            if (!flow.skus.includes(sku)) unassignedQuantity = true;
            else quantities.set(sku, quantity);
          }
        }
        const items = new Map<string, ValidatedOrderItem>();
        for (const sku of new Set(flow.skus)) {
          const product = products.get(sku);
          if (!product) {
            clarifications.push(`Please confirm the product name for the unavailable selection "${sku}".`);
            continue;
          }
          const qty = quantities.has(sku) ? selectionQuantity(quantities.get(sku), product) : unassignedQuantity ? undefined : 1;
          const item = qty === undefined ? undefined : catalogSelectionItem(product, qty);
          if (!qty || !item) clarifications.push(`Please confirm the quantity in catalog packs for "${product.name}".`);
          if (item) items.set(sku, item);
        }
        if (unassignedQuantity) clarifications.push('Please confirm all quantities using the selected product names, for example “Triphala Churna: 2”.');
        if (flow.extraRequest) clarifications.push('Please confirm the exact product name and quantity for your additional request.');
        if (flow.notes || mixedText) clarifications.push('Please confirm whether your additional message changes the requested products or quantities.');
        if (!items.size && !clarifications.length) return selectionReply('Please select at least one available product. No order was placed.');
        if (selectionCart && clarifications.length) {
          return selectionReply('Your list selection is still open and was not changed. Please confirm or clear it before resubmitting this Flow so we can clarify your request.');
        }
        return finishOrder({ items: [...items.values()], hasAmbiguities: clarifications.length > 0, clarifications },
          undefined, undefined, 'WhatsApp Flow');
      }

      const items = new Map(verifiedItems.map(item => [cartItemKey(item), item]));
      const lastAction = selectionActions.at(-1)!;
      if (selectionActions.slice(0, -1).some(action => action.kind !== 'add')) {
        return selectionReply('Please tap one Confirm Order or Clear selection button at a time.');
      }
      if (lastAction.kind !== 'add' && selectionCart && lastAction.contextId) {
        const latest = await db.prepare(`
          SELECT id FROM outbox
          WHERE customer_wa_id = ?1 AND message_type = 'interactive'
            AND (provider_message_id = ?2 OR json_extract(payload_json, '$.providerWamid') = ?2)
            AND json_extract(payload_json, '$.orderId') = ?3
            AND json_extract(payload_json, '$.selectionCartVersion') = ?4 LIMIT 1
        `).bind(customerWaId, lastAction.contextId, activeClarOrder!.id, expectedDraftUpdatedAt).first();
        if (!latest) {
          return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
            selectionMessages(verifiedItems, products, 'That button is from an earlier message. Use the buttons below for your current selection.', activeClarOrder!.id));
        }
      }
      if (lastAction.kind === 'clear') {
        if (selectionActions.length > 1) return selectionReply('Please tap Clear selection separately. Your selection was not changed.');
        if (!selectionCart) return selectionReply('Your selection is already empty. No order was placed.');
        resumedDraftId = activeClarOrder!.id;
        const id = resumedDraftId;
        return commitTerminal('cancelled', id, 'order.selection_cart_cleared', [
          selectionGuard(),
          db.prepare(`UPDATE orders SET status = 'cancelled', notes = ?1, updated_at = ?2
            WHERE id = ?3 AND status = 'clarification_needed' AND updated_at = ?4`)
            .bind('Customer cleared the selection cart.', Math.max(now, expectedDraftUpdatedAt + 1), id, expectedDraftUpdatedAt),
          db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(id),
          ...selectionSourceStatements(id),
          reply(`out_selection_${batchKey}`, { type: 'text', orderId: id, text: 'Selection cleared. No order was placed.' })
        ]);
      }
      let added: ProductCatalogItem | undefined;
      for (const action of selectionActions) {
        if (action.kind !== 'add') continue;
        const product = products.get(action.sku);
        const existingItem = product ? items.get(cartItemKey({ sku: product.sku, rawInputName: product.name, name: product.name })) : undefined;
        const item = product && catalogSelectionItem(product, (existingItem?.quantity ?? 0) + 1);
        if (!item) return selectionReply('That product or quantity is no longer available. Your selection was not changed.');
        items.set(cartItemKey(item), item);
        added = product;
      }
      if (items.size > 30) return selectionReply('Please select no more than 30 different products per order.');
      if (lastAction.kind === 'confirm') {
        if (added) return saveSelection([...items.values()], products, 'Selection updated. Check the list below before confirming.');
        if (!items.size) return selectionReply('Your selection is empty. Choose a product before confirming.');
        const current = refreshed([...items.values()]);
        if (current.some(item => !item)) return selectionReply('A selected product is no longer available. Clear your selection and start again.');
        resumedDraftId = selectionCart ? activeClarOrder!.id : undefined;
        return finishOrder({ items: current.filter((item): item is ValidatedOrderItem => Boolean(item)), hasAmbiguities: false, clarifications: [] },
          resumedDraftId, undefined, 'WhatsApp selection cart');
      }
      const addedItem = items.get(cartItemKey({ sku: added!.sku, rawInputName: added!.name, name: added!.name }))!;
      return saveSelection([...items.values()], products,
        `Added ${addedItem.name}\n₹${addedItem.unitPricePaise / 100} / ${added!.unit_measure} (demo price)`);
    }
    if (conversation.kind === 'menu' && (conversation.tap || selectionCart)) {
      return sendMenu(await measureStage(stages, 'd1ReadMs', () => buildProductMenu(db, conversation.action, env)),
        { mode: conversation.action.mode });
    }
    const blanketNegation = orderClauses.blanket ||
      (orderClauses.mediaNegation && !orderClauses.affirmativeParts.length);
    const FORM_OR_PRICE = /\b(?:syrup|balm|oil|churna|chooranam|tailam|lehyam|legiyam|powder|tablets?|capsules?|drops|gel|cream|kwatham|arishtam|vati|rupees|rs\.?|inr|paise)\b|₹/i;
    const NEGATION_VERB_PREFIX = /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:(?:don['’]t|do\s+not|didn['’]t|did\s+not|never|won['’]t|will\s+not)\s+(?:(?:please|ever)\s+)*(?:send|give|deliver|add|order|buy|need|want|ship|dispatch|place|take)|(?:cancel|stop(?:\s+sending)?|remove))\s+(?:(?:the|my)\s+)?/i;
    const PRONOUN_TARGET = /^(?:it|that|this|them|those|both|that one|this one|the same)(?:\s+please)?[.!]?$/i;
    const PLURAL_PRONOUN_TARGET = /^(?:them|those|both)(?:\s+please)?[.!]?$/i;
    const LEAD_IN_INTERJECTION = /^(?:(?:wait|sorry|no|actually|instead|oops|hey)[,\s]+)+/i;
    const stripNegationPrefix = (raw: string) =>
      raw.replace(LEAD_IN_INTERJECTION, '').replace(NEGATION_VERB_PREFIX, '').trim();
    const draftQuestionsList = missingSlots.map(slot => slot.question);
    const draftSlotCount = verifiedItems.length + draftQuestionsList.filter(question => {
      const name = question.match(/"([^"]+)"/)?.[1];
      return !verifiedItems.some(item => name
        ? name === item.rawInputName || groundedProduct(name, item.rawInputName)
        : isPlaceholderItemName(item.rawInputName));
    }).length;
    const singleDraftTargets = verifiedItems.length === 1
      ? [verifiedItems[0].rawInputName, verifiedItems[0].name]
      : (draftQuestionsList.length === 1
        ? [draftQuestion.match(/"([^"]+)"/)?.[1]].filter((n): n is string => Boolean(n))
        : []);
    let blanketDraftCancel = false;
    let hasUnresolvedSingularPronounNegation = false;
    const resolvedOrdered: Array<{
      kind: 'negative' | 'affirmative' | 'relative';
      messageId: string;
      joinedByAnd?: boolean;
      targets: string[];
    }> = [];
    const precedingAffirmatives: string[] = [];
    for (let i = 0; i < orderClauses.ordered.length; i++) {
      const entry = orderClauses.ordered[i];
      if (entry.kind === 'affirmative') {
        const targets = [entry.text];
        if (i > 0 && entry.joinedByAnd && orderClauses.ordered[i - 1].kind === 'affirmative' &&
            orderClauses.ordered[i - 1].messageId === entry.messageId &&
            !FORM_OR_PRICE.test(orderClauses.ordered[i - 1].text) &&
            !QUANTITY_UNIT_SUFFIX.test(orderClauses.ordered[i - 1].text) &&
            FORM_OR_PRICE.test(entry.text)) {
          targets.push(`${orderClauses.ordered[i - 1].text} and ${entry.text}`);
        }
        precedingAffirmatives.push(...targets);
        resolvedOrdered.push({ kind: entry.kind, messageId: entry.messageId, joinedByAnd: entry.joinedByAnd, targets });
      } else if (entry.kind === 'negative') {
        const stripped = stripNegationPrefix(entry.text);
        let targets: string[];
        if (PRONOUN_TARGET.test(stripped)) {
          if (precedingAffirmatives.length > 0) {
            if (PLURAL_PRONOUN_TARGET.test(stripped)) {
              targets = [...precedingAffirmatives];
            } else {
              let lastAffirmTargets: string[] = [];
              for (let k = resolvedOrdered.length - 1; k >= 0; k--) {
                if (resolvedOrdered[k].kind === 'affirmative') {
                  lastAffirmTargets = resolvedOrdered[k].targets;
                  break;
                }
              }
              targets = [...lastAffirmTargets];
            }
          } else if (activeClarOrder) {
            if (PLURAL_PRONOUN_TARGET.test(stripped)) {
              blanketDraftCancel = true;
              targets = [];
            } else if (draftSlotCount > 1) {
              hasUnresolvedSingularPronounNegation = true;
              targets = [];
            } else if (draftSlotCount === 1 && verifiedItems.every(item => isPlaceholderItemName(item.rawInputName))) {
              blanketDraftCancel = true;
              targets = [];
            } else {
              targets = [...singleDraftTargets];
            }
          } else {
            targets = [];
          }
        } else {
          targets = [stripped];
          if (i > 0 && entry.joinedByAnd && orderClauses.ordered[i - 1].kind === 'negative' &&
              orderClauses.ordered[i - 1].messageId === entry.messageId) {
            const prevStripped = stripNegationPrefix(orderClauses.ordered[i - 1].text);
            if (!FORM_OR_PRICE.test(prevStripped) && !QUANTITY_UNIT_SUFFIX.test(prevStripped) && FORM_OR_PRICE.test(stripped)) {
              targets.push(`${prevStripped} and ${stripped}`);
            }
          }
        }
        resolvedOrdered.push({ kind: entry.kind, messageId: entry.messageId, joinedByAnd: entry.joinedByAnd, targets });
      } else {
        resolvedOrdered.push({ kind: entry.kind, messageId: entry.messageId, joinedByAnd: entry.joinedByAnd, targets: [entry.text] });
      }
    }
    const isNegatedProduct = (name: string) => {
      if (blanketNegation || blanketDraftCancel) return true;
      for (let i = resolvedOrdered.length - 1; i >= 0; i--) {
        const clause = resolvedOrdered[i];
        if (clause.kind === 'relative') continue;
        if (clause.targets.some(target => groundedProduct(target, name))) {
          return clause.kind === 'negative';
        }
      }
      return false;
    };
    const repeatDraft = (prompt = draftQuestion) => {
      resumedDraftId = activeClarOrder!.id;
      return commitTerminal('clarification_needed', activeClarOrder!.id, 'order.clarification_requested', [
        db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (
            ?1,
            (SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3) THEN 'order.draft_repeated' ELSE NULL END),
            'order', ?2, ?4, ?5, ?6
          )
        `).bind(
          `evt_draft_repeat_${activeClarOrder!.id}_${batchKey}`,
          activeClarOrder!.id, expectedDraftUpdatedAt, customerWaId,
          JSON.stringify({ batchKey, expectedDraftUpdatedAt }),
          now
        ),
        db.prepare(`
          UPDATE orders SET updated_at = updated_at
          WHERE id = ?1 AND status = 'clarification_needed' AND updated_at = ?2
        `).bind(activeClarOrder!.id, expectedDraftUpdatedAt),
        reply(`out_clarification_${batchKey}`, { type: 'text', text: withFacts(prompt) })
      ], { reason: prompt });
    };
    const IDENTITY_PRODUCT_FORM = /\b(?:syrup|balm|oil|churna|chooranam|tailam|lehyam|legiyam|powder|tablets?|capsules?|drops|gel|cream|kwatham|arishtam|vati)\b/i;
    const SYMPTOM_OR_ADVICE_INTENT = /\b(?:(?:i|we|he|she|they|my\s+(?:child|son|daughter|kid|baby|mother|mom|father|dad|wife|husband|spouse|parent|brother|sister|friend|family))\s+(?:have|has|had|feel|feels|am|is|are|got|suffering|experiencing)|(?:i['’]m|i['’]ve|he['’]s|she['’]s|they['’]re|we['’]re|we['’]ve|they['’]ve)\s+(?:having|feeling|had|got|on|taking|using)|(?:on|taking|took|had|taken|using|used|use|prescribed)\s+(?:\d+\s+)?(?:tablets?|capsules?|drops|syrup|balm|oil|powder|medicines?)|(?:doctor|dr\.?|physician|clinician)\s+(?:told|asked|advised|recommended|suggested|prescribed|said)|(?:told|asked|advised|recommended|suggested|prescribed)\s+(?:(?:me|us|him|her|them)\s+)?to\s+(?:take|use)|(?:dose|dosage)\s+(?:is|was)|advice|help|info(?:rmation)?|details?|suggestions?|recommendations?|remed(?:y|ies)|treatment|cure|which\s+(?:medicine|tablet|syrup)|what\s+(?:should|can)\s+i)\b/i;
    const identityQuestionEarly = missingSlots.some(slot => slot.field === 'product');
    const sendSymptomReply = (text?: string) =>
      sendMenu([conversationalCard('symptom', symptomReplyText(text))], { kind: 'symptom' });
    if (conversation.kind === 'symptom') {
      // If the draft asks for a product name and the reply is actually a product name with a
      // form keyword (not a symptom, intake state, or advice request), skip the symptom card and resolve the draft.
      if (identityQuestionEarly &&
          messages.some(m => m.type === 'text' && IDENTITY_PRODUCT_FORM.test(m.body ?? '')) &&
          messages.every(m => m.type !== 'text' || !SYMPTOM_OR_ADVICE_INTENT.test(m.body ?? ''))) {
        // fall through to draft answer logic
      } else {
        const result = await extract({ replyContext: 'symptom', menuPolicy: 'disabled' });
        return sendSymptomReply(result.replyText);
      }
    }
    if (conversation.kind === 'menu') {
      const result = await extract({ menuHint: conversation.action });
      if (result.symptomDetected) return sendSymptomReply(result.replyText);
      const menu = result.menuMessages && result.menuAction?.mode === conversation.action.mode &&
        result.menuAction.product_name === conversation.action.product_name
        ? result.menuMessages
        : addMenuIntro(await measureStage(stages, 'd1ReadMs', () => buildProductMenu(db, conversation.action, env)), copyFor('menu'));
      return sendMenu(menu, { mode: conversation.action.mode });
    }
    const noOrderReply = () => reply(`out_other_${batchKey}`, {
      type: 'interactive',
      interactive: productMenuShortcuts(withFacts('No order was placed. To place an order, send the product name and quantity.', 'cancelled'))
    });
    const handleDraftNegation = async (): Promise<BatchOutcome | null> => {
      if (!activeClarOrder) return null;
      const allQuestions = selectionCart ? [] : draftQuestionsList;
      const isFullCancel = orderClauses.blanket || blanketDraftCancel;
      if (hasUnresolvedSingularPronounNegation && !isFullCancel) {
        resumedDraftId = activeClarOrder.id;
        const itemList = [...new Set([
          ...verifiedItems.map(i => i.rawInputName),
          ...allQuestions.map(q => q.match(/"([^"]+)"/)?.[1]).filter((n): n is string => Boolean(n))
        ])];
        const clarifyPrompt = itemList.length
          ? `Which item would you like to cancel (${itemList.join(', ')})? Reply "cancel" followed by the product name, or reply "cancel all".`
          : 'Which item would you like to cancel? Reply "cancel" followed by the product name, or reply "cancel all".';
        if (selectionCart) return selectionReply(clarifyPrompt);
        const draftUpdatedAt = Math.max(now, expectedDraftUpdatedAt + 1);
        const canonicalNotes = `${clarifyPrompt}\n\n${draftQuestion}`;
        return commitTerminal('clarification_needed', activeClarOrder.id, 'order.clarification_requested', [
          db.prepare(`
            INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
            VALUES (
              ?1,
              (SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3) THEN 'order.draft_resolved' ELSE NULL END),
              'order', ?2, ?4, ?5, ?6
            )
          `).bind(
            `evt_draft_resolve_${activeClarOrder.id}_${expectedDraftUpdatedAt}`,
            activeClarOrder.id, expectedDraftUpdatedAt, customerWaId,
            JSON.stringify({ batchKey, expectedDraftUpdatedAt, ambiguousPronounCancel: true }),
            now
          ),
          db.prepare(`
            UPDATE orders SET notes = ?1, updated_at = ?2
            WHERE id = ?3 AND status = 'clarification_needed' AND updated_at = ?4
          `).bind(canonicalNotes, draftUpdatedAt,
            activeClarOrder.id, expectedDraftUpdatedAt),
          reply(`out_clarification_${batchKey}`, { type: 'text', text: withFacts(clarifyPrompt) })
        ], { reason: clarifyPrompt, missingSlots, draftUpdatedAt, canonicalNotes });
      }
      const matchesCartTarget = (
        target: string,
        item: ValidatedOrderItem,
        currentItems: readonly ValidatedOrderItem[],
        catalogList: readonly ProductCatalogItem[]
      ): boolean => {
        if (groundedProduct(target, item.rawInputName) || groundedProduct(target, item.name)) return true;
        if (item.sku && target.trim().toLowerCase() === item.sku.toLowerCase()) return true;
        if (item.sku) {
          const matched = matchCatalogProducts(target, catalogList);
          if (matched.length === 1 && matched[0].sku === item.sku) return true;
        }
        const tTokens = extractIdentityTokens(target);
        const iTokens = extractIdentityTokens(`${item.name} ${item.rawInputName}`);
        if (tTokens.core.length > 0 && tTokens.core.every(w => iTokens.core.some(iw => iw === w || (w.length >= 4 && iw.startsWith(w))))) {
          const matchingCount = currentItems.filter(ci => {
            const ciTok = extractIdentityTokens(`${ci.name} ${ci.rawInputName}`);
            return tTokens.core.every(w => ciTok.core.some(iw => iw === w || (w.length >= 4 && iw.startsWith(w))));
          }).length;
          return matchingCount === 1;
        }
        return false;
      };
      const cartCatalogList = selectionCart && !isFullCancel ? [...(await catalogForSelection()).values()] : [];
      const isCartNegatedItem = (item: ValidatedOrderItem) => {
        if (isNegatedProduct(item.rawInputName) || isNegatedProduct(item.name)) return true;
        if (!selectionCart) return false;
        for (let i = resolvedOrdered.length - 1; i >= 0; i--) {
          const clause = resolvedOrdered[i];
          if (clause.kind === 'relative') continue;
          if (clause.targets.some(target => matchesCartTarget(target, item, verifiedItems, cartCatalogList))) {
            return clause.kind === 'negative';
          }
        }
        return false;
      };
      const removed = isFullCancel
        ? [...verifiedItems]
        : verifiedItems.filter(isCartNegatedItem);
      const remaining = verifiedItems.filter(item => !removed.includes(item));
      if (selectionCart && !isFullCancel && remaining.length) {
        if (!removed.length) return selectionReply('Please name the product to remove, or use Clear selection.');
        return saveSelection(remaining, new Map(cartCatalogList.map(p => [p.sku, p])),
          `Removed ${removed.map(item => item.name).join(', ')} from your selection.`);
      }
      const remainingQuestions = isFullCancel
        ? []
        : allQuestions.filter(question => {
            const name = question.match(/"([^"]+)"/)?.[1];
            return !name || !isNegatedProduct(name);
          });
      const removedQuestions = allQuestions.filter(q => !remainingQuestions.includes(q));
      if (!isFullCancel && !removed.length && remainingQuestions.length === allQuestions.length) {
        return null;
      }
      resumedDraftId = activeClarOrder.id;
      const status = !isFullCancel && (remaining.length || remainingQuestions.length)
        ? 'clarification_needed' : 'cancelled';
      const nextNotes = status === 'cancelled'
        ? 'Customer cancelled the draft.'
        : (remainingQuestions.length
          ? remainingQuestions.join('; ')
          : `Please clarify or confirm the remaining item(s): ${remaining.map(i => i.rawInputName).join(', ')}.`);
      const draftUpdatedAt = Math.max(now, expectedDraftUpdatedAt + 1);
      const removedLabels = removed.length
        ? removed.map(i => i.rawInputName)
        : removedQuestions.map(q => q.match(/"([^"]+)"/)?.[1]).filter((n): n is string => Boolean(n));
      const replyStmt = status === 'cancelled'
        ? noOrderReply()
        : reply(`out_clarification_${batchKey}`, {
            type: 'text',
            text: withFacts(`${removedLabels.length ? `Removed ${removedLabels.join(', ')} from your draft.\n\n` : ''}${nextNotes}`)
          });
      const statements: D1PreparedStatement[] = [
        db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (?1, (SELECT CASE WHEN EXISTS (
            SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3
          ) THEN 'order.draft_resolved' ELSE NULL END), 'order', ?2, ?4, '{}', ?5)
        `).bind(`evt_draft_resolve_${activeClarOrder.id}_${expectedDraftUpdatedAt}`, activeClarOrder.id, expectedDraftUpdatedAt, customerWaId, now),
        ...removed.map(item => db.prepare(
          'DELETE FROM order_items WHERE order_id = ?1 AND raw_input_name = ?2'
        ).bind(activeClarOrder.id, item.rawInputName)),
        db.prepare('UPDATE orders SET status = ?1, notes = ?2, updated_at = ?3 WHERE id = ?4')
          .bind(status, nextNotes, draftUpdatedAt, activeClarOrder.id),
        ...messages.map(m => db.prepare(
          'INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)'
        ).bind(activeClarOrder.id, m.id, now)),
        replyStmt
      ];
      return commitTerminal(status, activeClarOrder.id,
        status === 'clarification_needed' ? 'order.clarification_requested' : 'customer.non_order_received',
        statements, { negatedOrder: true, ...(status === 'clarification_needed' ? {
          draftUpdatedAt,
          canonicalNotes: nextNotes,
          missingSlots: remainingQuestions.length ? missingSlots.filter(slot => remainingQuestions.includes(slot.question)) : draftSlots([nextNotes])
        } : {}) });
    };
    if (blanketNegation || blanketDraftCancel || conversation.kind === 'negated_order' ||
        (!existingOrderId && !mediaBuffers.length && orderClauses.negatedParts.length && !orderClauses.affirmativeParts.length)) {
      await extract({ replyContext: 'cancellation', menuPolicy: 'disabled' });
      const handledDraft = !blanketNegation || orderClauses.blanket ? await handleDraftNegation() : null;
      if (handledDraft) return handledDraft;
      const statements: D1PreparedStatement[] = [noOrderReply()];
      if (existingOrderId) statements.push(db.prepare(
        "UPDATE orders SET status = 'cancelled', notes = 'Customer cancelled the order.', updated_at = ?1 WHERE id = ?2"
      ).bind(now, existingOrderId));
      return commitTerminal('other_handled', existingOrderId, 'customer.non_order_received', statements, { negatedOrder: true });
    }
    const matchesSameProductName = (a: string, b: string): boolean => {
      if (isPlaceholderItemName(a) || isPlaceholderItemName(b)) return false;
      if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
      const aId = extractIdentityTokens(a);
      const bId = extractIdentityTokens(b);
      if (!aId.core.length || !bId.core.length) return false;
      const sameCore = aId.core.every(w => bId.core.includes(w)) && bId.core.every(w => aId.core.includes(w));
      const formConflict = Boolean(aId.forms.length && bId.forms.length && !aId.forms.some(f => bId.forms.includes(f)));
      const strengthConflict = Boolean(aId.strengths.length && bId.strengths.length && !aId.strengths.some(s => bId.strengths.includes(s)));
      return sameCore && !formConflict && !strengthConflict;
    };
    const draftSourceIds = new Set(clarSourceMessages.map(message => message.id));
    const extractionHistory = activeClarOrder
      ? recentContext.filter(message => !draftSourceIds.has(message.id) &&
        !(message.direction === 'outbound' && /order clarification|please clarify/i.test(message.body ?? '')))
      : recentContext;
    if (conversation.kind === 'greeting' || conversation.kind === 'acknowledgement') {
      if (selectionCart) {
        const note = conversation.kind === 'acknowledgement'
          ? 'Got it! Tap Confirm Order when you’re ready, or reply with changes.'
          : 'Hello! Your selection is ready — tap Confirm Order to place it, or reply with changes.';
        return commitTerminal('menu_handled', undefined, 'customer.selection_guidance', [
          reply(`out_clarification_${batchKey}`, {
            type: 'interactive',
            interactive: selectionCartButtons(note),
            orderId: activeClarOrder!.id,
            selectionCartVersion: expectedDraftUpdatedAt
          })
        ]);
      }
      if (activeClarOrder) {
        await extract({ replyContext: 'clarification', menuPolicy: 'disabled' });
        return repeatDraft();
      }
      if (conversation.kind === 'greeting') {
        const result = await extract({ replyContext: 'greeting', menuPolicy: 'disabled' });
        if (result.symptomDetected) return sendSymptomReply(result.replyText);
        return sendMenu([conversationalCard('greeting', copyFor('greeting'))], { kind: 'greeting' });
      }
      return commitTerminal('other_handled', undefined, 'customer.acknowledged', []);
    }

    if (selectionCart && !mediaBuffers.length && messages.every(message => message.type === 'text')) {
      const products = await catalogForSelection();
      const productList = [...products.values()];
      const text = messages.map(message => message.body ?? '').filter(body => !POLITE_FILLER.test(body)).join('\n');

      let workingList = [...verifiedItems];
      const removedNames: string[] = [];
      let unmatchedRemoval = false;
      if (orderClauses.negatedParts.length > 0) {
        if (blanketNegation || blanketDraftCancel) {
          removedNames.push(...workingList.map(i => i.name));
          workingList = [];
        } else {
          const negativeClauses = resolvedOrdered.filter(c => c.kind === 'negative');
          const toRemove = new Set<ValidatedOrderItem>();
          for (const clause of negativeClauses) {
            let matchedClause = false;
            for (const item of workingList) {
              if (clause.targets.some(target =>
                groundedProduct(target, item.rawInputName) ||
                groundedProduct(target, item.name) ||
                (item.sku && target.trim().toLowerCase() === item.sku.toLowerCase()) ||
                (item.sku && (() => { const m = matchCatalogProducts(target, productList); return m.length === 1 && m[0].sku === item.sku; })()) ||
                (() => {
                  const tTok = extractIdentityTokens(target);
                  const iTok = extractIdentityTokens(`${item.name} ${item.rawInputName}`);
                  if (!tTok.core.length) return false;
                  if (!tTok.core.every(w => iTok.core.some(iw => iw === w || (w.length >= 4 && iw.startsWith(w))))) return false;
                  return workingList.filter(ci => {
                    const ciTok = extractIdentityTokens(`${ci.name} ${ci.rawInputName}`);
                    return tTok.core.every(w => ciTok.core.some(iw => iw === w || (w.length >= 4 && iw.startsWith(w))));
                  }).length === 1;
                })()
              )) {
                toRemove.add(item);
                matchedClause = true;
              }
            }
            if (!matchedClause) unmatchedRemoval = true;
          }
          if (toRemove.size > 0) {
            removedNames.push(...[...toRemove].map(i => i.name));
            workingList = workingList.filter(item => !toRemove.has(item));
          }
        }
      }

      const affirmativeText = orderClauses.negatedParts.length > 0
        ? orderClauses.ordered.filter(e => e.kind !== 'negative').map(e => e.text).join(', ')
        : text;
      const changes = affirmativeText.trim()
        ? typedSelectionChanges(affirmativeText, productList, workingList)
        : { items: workingList, last: undefined, touchedKeys: [], unresolvedClauses: [] };
      if ('error' in changes) {
        return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
          selectionMessages(verifiedItems, products, changes.error, activeClarOrder!.id));
      }

      const workingMap = new Map(changes.items.map(item => [cartItemKey(item), item]));
      let lastItem = changes.last;
      if (changes.unresolvedClauses.length > 0) {
        const extraction = await extract({ recentContext: extractionHistory, menuPolicy: 'disabled' });
        if (extraction.symptomDetected) return sendSymptomReply(extraction.replyText);
        if (extraction.requiresManualReview) {
          return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
            selectionMessages(verifiedItems, products, 'I could not identify that product right now. Please check the name or use the buttons below.', activeClarOrder!.id));
        }
        const currentById = new Map(messages.map(message => [message.id, message]));
        const groundedExtracted = extraction.intent === 'order' ? extraction.items.filter(it => {
          if (isPlaceholderItemName(it.rawName) || !Array.isArray(it.sourceMessageIds)) return false;
          if (isNegatedProduct(it.rawName)) return false;
          return it.sourceMessageIds.some(id => {
            const msg = currentById.get(id);
            if (!msg || msg.type !== 'text') return false;
            return splitItemClauses(msg.body ?? '', it.rawName).some(c =>
              groundedProduct(c, it.rawName) || mentionsProduct(c, it.rawName)
            ) || isQuantityAnswer(msg.body ?? '');
          });
        }) : [];

        if (!groundedExtracted.length && !changes.touchedKeys.length && !removedNames.length) {
          const guidance = copyFor('enquiry') ?? 'Your selection was not changed. Tap Confirm Order when ready, or name products and quantities to update it.';
          return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
            selectionMessages(verifiedItems, products, guidance, activeClarOrder!.id));
        }

        const defaultDemoPricePaise = Number(env.DEMO_FALLBACK_PRICE_PAISE) || 10000;
        const touchedSkus = new Set(changes.touchedKeys);
        const toValidate = groundedExtracted.filter(it => {
          const matchedCatalog = matchCatalogProducts(it.rawName, productList);
          return !(matchedCatalog.length === 1 && touchedSkus.has(`sku:${matchedCatalog[0].sku}`));
        });
        if (toValidate.length > 0) {
          const validation = await measureStage(stages, 'd1ReadMs', () =>
            CatalogValidationService.validateItems(db, toValidate, defaultDemoPricePaise));
          if (validation.hasAmbiguities) {
            return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
              selectionMessages(verifiedItems, products, validation.clarifications.join(' '), activeClarOrder!.id));
          }
          for (const vItem of validation.items) {
            const existingEntry = [...workingMap.entries()].find(([, existing]) =>
              (vItem.sku && existing.sku === vItem.sku) ||
              matchesSameProductName(existing.rawInputName, vItem.rawInputName) ||
              matchesSameProductName(existing.name, vItem.name)
            );
            if (existingEntry) {
              const [existingKey, existingItem] = existingEntry;
              const matchingClause = changes.unresolvedClauses.find(c =>
                groundedProduct(c, vItem.rawInputName) || mentionsProduct(c, vItem.rawInputName)
              ) ?? text;
              const nextQty = isAdditiveClause(matchingClause) ? existingItem.quantity + vItem.quantity : vItem.quantity;
              const unitPricePaise = !vItem.sku && vItem.priceSource === 'demo_fallback' && existingItem.priceSource === 'demo_estimate'
                ? existingItem.unitPricePaise : vItem.unitPricePaise;
              const priceSource = !vItem.sku && vItem.priceSource === 'demo_fallback' && existingItem.priceSource === 'demo_estimate'
                ? existingItem.priceSource : vItem.priceSource;
              const totalPaise = unitPricePaise * nextQty;
              const taxPaise = vItem.gstRate === 0 ? 0 : Math.round(totalPaise * vItem.gstRate / (1 + vItem.gstRate));
              const merged: ValidatedOrderItem = { ...vItem, unitPricePaise, priceSource, quantity: nextQty, totalPaise, taxPaise };
              workingMap.delete(existingKey);
              workingMap.set(cartItemKey(merged), merged);
              lastItem = merged;
            } else {
              workingMap.set(cartItemKey(vItem), vItem);
              lastItem = vItem;
            }
          }
        }
      }

      if (unmatchedRemoval && !removedNames.length && !changes.touchedKeys.length && workingMap.size === verifiedItems.length) {
        return selectionReply('Please name the product to remove, or use Clear selection.');
      }
      if (workingMap.size === 0) {
        resumedDraftId = activeClarOrder!.id;
        const id = resumedDraftId;
        return commitTerminal('cancelled', id, 'order.selection_cart_cleared', [
          selectionGuard(),
          db.prepare(`UPDATE orders SET status = 'cancelled', notes = ?1, updated_at = ?2
            WHERE id = ?3 AND status = 'clarification_needed' AND updated_at = ?4`)
            .bind('Customer cleared the selection cart.', Math.max(now, expectedDraftUpdatedAt + 1), id, expectedDraftUpdatedAt),
          db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(id),
          ...selectionSourceStatements(id),
          reply(`out_selection_${batchKey}`, { type: 'text', orderId: id, text: 'Selection cleared. No order was placed.' })
        ]);
      }
      if (workingMap.size > 30) {
        return commitTerminal('menu_handled', undefined, 'customer.selection_guidance',
          selectionMessages(verifiedItems, products, 'Please select no more than 30 different products per order.', activeClarOrder!.id));
      }
      const intro = removedNames.length && lastItem
        ? `Removed ${removedNames.join(', ')} and updated ${lastItem.name}.`
        : removedNames.length
          ? `Removed ${removedNames.join(', ')} from your selection.`
          : `Updated ${lastItem?.name ?? 'your selection'}.`;
      return saveSelection([...workingMap.values()], products, intro);
    }
    if (selectionCart) {
      return selectionReply('Your existing selection was not changed. Use product names and quantities to update it, or tap Confirm Order or Clear selection.');
    }

    const currentText = messages.filter(message => message.type === 'text').map(message => message.body?.trim() || '').filter(Boolean);
    const verifiedNonPlaceholderItems = verifiedItems.filter(
      item => !isPlaceholderItemName(item.rawInputName) && !isPlaceholderItemName(item.name)
    );
    const placeholderItems = verifiedItems.filter(
      item => isPlaceholderItemName(item.rawInputName) || isPlaceholderItemName(item.name)
    );
    const hasPlaceholderItem = placeholderItems.length > 0;
    const asksForNameClauses = missingSlots.filter(slot => slot.field === 'product').map(slot => slot.question);
    const draftNames = [
      ...verifiedNonPlaceholderItems.map(item => item.rawInputName),
      ...missingSlots.filter(slot => slot.field !== 'product')
        .flatMap(slot => Array.from(slot.question.matchAll(/"([^"]+)"/g), match => match[1]))
    ].filter(name => !isPlaceholderItemName(name));
    const draftSources = clarSourceMessages.filter(message => message.type === 'text')
      .map(message => message.body || '');
    const mentionsDraft = (text: string) => [...draftNames, ...draftSources].some(name => mentionsProduct(text, name));
    const relativeAnswer = currentText.some(isQuantityAnswer) ||
      currentText.some(isPriceAnswer) ||
      currentText.some(text => /\b(?:make it|same (?:item|product)|that one|i meant|instead|change (?:it|that|the quantity))\b/i.test(text));
    const identityQuestion = asksForNameClauses.length > 0;
    const verifiedLowerSet = new Set(
      verifiedNonPlaceholderItems.flatMap(vi => [vi.rawInputName.trim().toLowerCase(), vi.name.trim().toLowerCase()])
    );
    const asksForNameQuotesUnreadable = asksForNameClauses
      .some(q => {
        const quoted = Array.from(q.matchAll(/"([^"]+)"/g), m => m[1]);
        return !quoted.length || quoted.some(name => isPlaceholderItemName(name) || !verifiedLowerSet.has(name.trim().toLowerCase()));
      });
    const hasUnreadableSlot = hasPlaceholderItem || (identityQuestion && (!verifiedNonPlaceholderItems.length || asksForNameQuotesUnreadable));
    const placeholderSlotCount = hasUnreadableSlot
      ? Math.max(placeholderItems.length, asksForNameQuotesUnreadable ? asksForNameClauses.length : 0, 1)
      : 0;
    const draftHasConflict = hasUnreadableSlot
      ? currentText.some(text => hasKnownVariantConflict(text, draftNames))
      : currentText.some(text => productIdentityConflicts(text, draftNames));
    const likelyDraftAnswer = Boolean(activeClarOrder && !draftHasConflict && (
      (relativeAnswer && !identityQuestion) || currentText.some(mentionsDraft) ||
      (hasUnreadableSlot && (
        conversation.kind === 'unclassified' ||
        conversation.kind === 'symptom' ||
        (conversation.kind === 'purchase' && !currentText.every(t => isQuantityAnswer(t) || /^\b(?:make it|same (?:item|product)|that one)\b/i.test(t)))
      ) && currentText.some(text => /^[\p{L}\p{N}₹][\p{L}\p{N} ₹.,'’"()&+/-]{1,159}$/u.test(text)))
    ));
    const menuDisabled = Boolean(existingOrderId || activeClarOrder || conversation.kind === 'purchase');

    // If the draft asks for a product name (identity question) and the reply has no explicit
    // product name (just quantities or generic answers), repeat the draft question.
    if (activeClarOrder && identityQuestion && !likelyDraftAnswer && relativeAnswer) {
      await extract({ replyContext: 'clarification', menuPolicy: 'disabled' });
      return repeatDraft();
    }

    // Capture draft updated_at BEFORE calling AI, so the guard fires even if another
    // batch commits between extract-start and our commit.
    expectedDraftUpdatedAt = activeClarOrder?.updated_at ?? 0;

    // 9. Call AI Gateway for multimodal intent and item extraction with bounded context
    const extraction = await extract({
      recentContext: extractionHistory,
      menuPolicy: menuDisabled ? 'disabled' : 'default',
      draftContext: likelyDraftAnswer ? extractionDraft : undefined
    });

    if (extraction.symptomDetected) return sendSymptomReply(extraction.replyText);
    if (conversation.kind === 'purchase' && orderClauses.hasAffirmedSymptoms) {
      needsClinician = true;
    }

    // 10. Handle Manual Review Required / Unsupported Capability
    if (extraction.requiresManualReview || (existingOrderId && extraction.intent === 'order' && !extraction.items.length)) {
      const reason = extraction.reviewReason || (extraction.requiresManualReview
        ? 'Manual review required' : 'The retry did not identify any order items.');
      return review(reason, sourceIds,
        'We received your order request, but our system requires manual review. A pharmacy assistant will review it shortly.');
    }

    if (extraction.intent === 'order' || menuDisabled) {
      delete extraction.menuAction;
      delete extraction.menuMessages;
    }
    if (extraction.menuMessages?.length) {
      return sendMenu(extraction.menuMessages, { mode: extraction.menuAction?.mode });
    }
    if (extraction.menuAction) {
      const menu = await measureStage(stages, 'd1ReadMs', () => buildProductMenu(db, extraction.menuAction!, env));
      return sendMenu(addMenuIntro(menu, copyFor('menu')), { mode: extraction.menuAction.mode });
    }
    if (extraction.intent !== 'order' || !extraction.items.length) {
      if (activeClarOrder && orderClauses.negatedParts.length > 0) {
        const handledDraft = await handleDraftNegation();
        if (handledDraft) return handledDraft;
      }
      if (likelyDraftAnswer && activeClarOrder) return repeatDraft();
      const enquiry = extraction.intent === 'enquiry';
      const guidance = copyFor('enquiry') ?? (enquiry ? undefined : 'To place an order, send the product name and quantity.');
      const statements = [reply(`out_${enquiry ? 'enquiry' : 'other'}_${batchKey}`, {
        type: 'interactive',
        interactive: productMenuShortcuts(guidance)
      })];
      if (existingOrderId) statements.push(db.prepare(
        "UPDATE orders SET status = 'cancelled', notes = ?1, updated_at = ?2 WHERE id = ?3"
      ).bind(enquiry ? 'Customer inquiry, no order placed' : 'Non-order communication', now, existingOrderId));
      return commitTerminal(enquiry ? 'enquiry_handled' : 'other_handled', existingOrderId,
        enquiry ? 'customer.enquiry_received' : 'customer.non_order_received', statements,
        { summary: extraction.confidenceSummary, issues: extraction.issues });
    }

    // Accept only evidence actually supplied to the extractor.
    const validMessageIds = new Set([...messages, ...extractionHistory, ...(likelyDraftAnswer ? clarSourceMessages : [])].map(m => m.id));
    const currentById = new Map(messages.map(message => [message.id, message]));
    const findMatchingVerifiedItem = (rawName: string): ValidatedOrderItem | undefined => {
      const lower = rawName.trim().toLowerCase();
      const exact = verifiedNonPlaceholderItems.find(
        vi => vi.rawInputName.trim().toLowerCase() === lower || vi.name.trim().toLowerCase() === lower
      );
      if (exact) return exact;
      return verifiedNonPlaceholderItems.find(
        vi => matchesSameProductName(rawName, vi.rawInputName) || matchesSameProductName(rawName, vi.name)
      );
    };
    const isGroundedInCurrentReply = (item: ExtractedItem): boolean => {
      if (isPlaceholderItemName(item.rawName) || !Array.isArray(item.sourceMessageIds)) return false;
      const citedCurrentMsgs = item.sourceMessageIds.map(id => currentById.get(id)).filter((m): m is Message => Boolean(m));
      if (!citedCurrentMsgs.length) return false;
      const textIds = citedCurrentMsgs.filter(message => message.type === 'text').map(message => message.id);
      if (mediaBuffers.some(media => item.sourceMessageIds.includes(media.messageId))) return true;
      return textIds.some(id => {
        const message = currentById.get(id);
        return Boolean(message && splitItemClauses(message.body ?? '', item.rawName).some(clause =>
          !isNegatedProduct(item.rawName) && groundedProduct(clause, item.rawName)));
      });
    };
    const assignItemsToClauses = (
      itemsList: ExtractedItem[],
      getMatchName: (item: ExtractedItem) => string,
      allowRelativeFallback: boolean
    ) => {
      const textMsgs = messages.filter(m => m.type === 'text' && Boolean(m.body?.trim()));
      const captionIds = new Set(mediaBuffers.map(media => media.messageId));
      const candidates: Array<{
        itemIdx: number;
        clauseKeys: string[];
        clause: string;
        orderKey: number;
      }> = [];
      const allClauses: Array<{ key: string; clause: string; messageId: string; kind: string; joinedByAnd?: boolean }> = [];
      for (const [index, entry] of orderClauses.ordered.entries()) {
        if (!textMsgs.some(message => message.id === entry.messageId) && !captionIds.has(entry.messageId)) continue;
        if (entry.kind === 'affirmative' || (entry.kind === 'relative' && (allowRelativeFallback || entry.orderable !== false))) {
          allClauses.push({
            key: String(index),
            clause: entry.text,
            messageId: entry.messageId,
            kind: entry.kind,
            joinedByAnd: entry.joinedByAnd
          });
        }
      }
      for (let itemIdx = 0; itemIdx < itemsList.length; itemIdx++) {
        const matchName = getMatchName(itemsList[itemIdx]);
        const nameSeq = extractIdentityTokenSequence(matchName);
        if (!nameSeq.length) continue;
        const cited = itemsList[itemIdx].sourceMessageIds;
        const citesText = cited?.some(id => textMsgs.some(message => message.id === id));
        const canUse = (id: string) => captionIds.has(id) ? cited?.includes(id) : !citesText || cited?.includes(id);
        for (const entry of allClauses) {
          if (!canUse(entry.messageId)) continue;
          if (!groundedProduct(entry.clause, matchName)) continue;
          candidates.push({ itemIdx, clauseKeys: [entry.key], clause: entry.clause, orderKey: Number(entry.key) });
        }
        if (/\b(?:and|&)\b/i.test(matchName)) {
          for (let j = 0; j < allClauses.length - 1; j++) {
            const first = allClauses[j];
            const second = allClauses[j + 1];
            if (Number(second.key) !== Number(first.key) + 1) continue;
            if (first.messageId !== second.messageId || !second.joinedByAnd) continue;
            if (!canUse(first.messageId)) continue;
            if (FORM_OR_PRICE.test(first.clause) || QUANTITY_UNIT_SUFFIX.test(first.clause)) continue;
            if (!FORM_OR_PRICE.test(second.clause)) continue;
            const combined = `${first.clause} and ${second.clause}`;
            if (groundedProduct(combined, matchName)) {
              candidates.push({
                itemIdx,
                clauseKeys: [first.key, second.key],
                clause: combined,
                orderKey: Number(second.key)
              });
            }
          }
        }
      }
      candidates.sort((a, b) => b.orderKey - a.orderKey || b.clauseKeys.length - a.clauseKeys.length);
      const assigned = new Map<number, string>();
      // null records explicit count units that cannot be combined into a single line.
      const cumulativeQuantities = new Map<number, number | null>();
      const clauseByKey = new Map(allClauses.map(entry => [entry.key, entry]));
      const usedItems = new Set<number>();
      const usedClauses = new Set<string>();
      for (const c of candidates) {
        if (usedItems.has(c.itemIdx) || c.clauseKeys.some(k => usedClauses.has(k))) continue;
        usedItems.add(c.itemIdx);
        for (const k of c.clauseKeys) usedClauses.add(k);
        assigned.set(c.itemIdx, c.clause);
        if (c.clauseKeys.length !== 1 || !isAdditiveClause(c.clause) ||
            orderClauses.ordered[c.orderKey].kind !== 'affirmative') continue;
        const counts = orderQuantitiesInReply(c.clause);
        if (counts.length !== 1) continue;
        let total = counts[0].value;
        let unit = normalizeCountUnit(counts[0].unit);
        let includesEarlierClause = false;
        let incompatibleUnits = false;
        const name = getMatchName(itemsList[c.itemIdx]);
        for (let index = c.orderKey - 1; index >= 0; index--) {
          const resolved = resolvedOrdered[index];
          if (resolved.kind === 'negative' && resolved.targets.some(target => groundedProduct(target, name))) break;
          const earlier = clauseByKey.get(String(index));
          if (earlier?.kind !== 'affirmative' ||
              !groundedProduct(earlier.clause, name)) continue;
          const earlierCounts = orderQuantitiesInReply(earlier.clause);
          if (usedClauses.has(earlier.key) || earlierCounts.length !== 1) break;
          total += earlierCounts[0].value;
          includesEarlierClause = true;
          usedClauses.add(earlier.key);
          const earlierUnit = normalizeCountUnit(earlierCounts[0].unit);
          if (unit && earlierUnit && unit !== earlierUnit) {
            incompatibleUnits = true;
            break;
          }
          unit ??= earlierUnit;
          if (!isAdditiveClause(earlier.clause)) break;
        }
        if (includesEarlierClause) cumulativeQuantities.set(c.itemIdx, incompatibleUnits ? null : total);
      }
      if (allowRelativeFallback) {
        const relativeClauses = allClauses.filter(({ key, clause }) => {
          if (usedClauses.has(key)) return false;
          const id = extractIdentityTokens(clause);
          return isPriceAnswer(clause) || isQuantityAnswer(clause) || id.core.length === 0 && id.forms.length === 0;
        });
        for (let itemIdx = 0; itemIdx < itemsList.length; itemIdx++) {
          if (usedItems.has(itemIdx)) continue;
          const relative = relativeClauses.shift();
          if (relative) assigned.set(itemIdx, relative.clause);
        }
      }
      return { assigned, usedClauses, cumulativeQuantities };
    };
    const missingItemQuestions = (usedClauses: Set<string>) => orderClauses.ordered.flatMap((entry, index, clauses) => {
      if (entry.kind !== 'affirmative' || usedClauses.has(String(index)) || isQuantityAnswer(entry.text) ||
          POLITE_FILLER.test(entry.text) || isNegatedProduct(entry.text)) return [];
      const identity = extractIdentityTokens(entry.text);
      if (!identity.core.length && !identity.forms.length) return [];
      if (clauses.some((later, laterIndex) => laterIndex > index && usedClauses.has(String(laterIndex)) &&
          groundedProduct(later.text, entry.text))) return [];
      return [`${REQUESTED_ITEM_QUESTION}"${entry.text.replace(/"/g, "'")}".`];
    });

    for (const it of extraction.items) {
      if (Array.isArray(it.sourceMessageIds)) {
        it.sourceMessageIds = it.sourceMessageIds.filter((id: string) => validMessageIds.has(id));
      }
    }
    const hasCitedMedia = (item: ExtractedItem) =>
      mediaBuffers.some(media => item.sourceMessageIds.includes(media.messageId));
    const hasConflictingText = (item: ExtractedItem) => {
      const name = item.strength && !extractIdentityTokens(item.rawName).strengths.length
        ? `${item.rawName} ${item.strength}` : item.rawName;
      return orderClauses.ordered.some(clause => clause.kind !== 'negative' &&
        ['text', 'image', 'document'].includes(currentById.get(clause.messageId)?.type ?? '') &&
        hasKnownVariantConflict(clause.text, [name]));
    };
    const textConflicts = new Set(extraction.items.filter(item => hasCitedMedia(item) && hasConflictingText(item)));
    const textConflictQuestions = [...textConflicts].map(item => `Please confirm the product form and strength for "${item.rawName}".`);

    // Per-item negation veto and pure negated-symptom veto (applies to BOTH fresh orders and draft resolutions,
    // including media+caption batches and draft carry-forward verified items)
    let activeVerifiedItems = verifiedNonPlaceholderItems;
    const { negatedParts, negatedSymptomClauses, hasAffirmedSymptoms } = orderClauses;
    const isItemVetoedByText = (rawName: string): boolean => {
      if (isNegatedProduct(rawName)) return true;
      if (!hasAffirmedSymptoms && negatedSymptomClauses.length > 0 && isPureSymptomName(rawName)) {
        const idTok = extractIdentityTokens(rawName);
        if (!idTok.forms.length && !idTok.strengths.length &&
            negatedSymptomClauses.some(c => mentionsProduct(c, rawName))) {
          return true;
        }
      }
      return false;
    };
    if (negatedParts.length > 0 || (!hasAffirmedSymptoms && negatedSymptomClauses.length > 0) || mediaBuffers.length) {
      extraction.items = extraction.items.filter(it => !isItemVetoedByText(it.rawName) &&
        (!hasCitedMedia(it) || (!textConflicts.has(it) &&
          (!orderClauses.mediaNegation || orderClauses.ordered.some(clause => clause.kind === 'affirmative' &&
            currentById.get(clause.messageId)?.type === 'text' && groundedProduct(clause.text, it.rawName))))));
      activeVerifiedItems = verifiedNonPlaceholderItems.filter(vi =>
        !isItemVetoedByText(vi.rawInputName) && !isItemVetoedByText(vi.name)
      );
      if (!extraction.items.length && orderClauses.negatedParts.length > 0) {
        const handledDraft = await handleDraftNegation();
        if (handledDraft) return handledDraft;
      }
      if (!textConflictQuestions.length && !extraction.items.length && (!activeClarOrder || !likelyDraftAnswer || !activeVerifiedItems.length)) {
        const statements = [noOrderReply()];
        if (existingOrderId) {
          statements.push(db.prepare(
            "UPDATE orders SET status = 'cancelled', notes = 'Negated order or symptom statement', updated_at = ?1 WHERE id = ?2"
          ).bind(now, existingOrderId));
        }
        return commitTerminal('other_handled', existingOrderId, 'customer.non_order_received', statements, {
          negatedVeto: true
        });
      }
    }

    let remainingPlaceholders = 0;
    let newlyNamedItems: ExtractedItem[] = [];
    const resolvedVerifiedItems: ValidatedOrderItem[] = [];
    const groundingClarifications: string[] = [...textConflictQuestions];
    const disagreesWithQuantity = (item: ExtractedItem, clause?: string, cumulativeQuantity?: number | null) => {
      if (cumulativeQuantity !== undefined && cumulativeQuantity !== item.quantity) return true;
      const captionIds = new Set(mediaBuffers.filter(media => item.sourceMessageIds.includes(media.messageId))
        .map(media => media.messageId));
      const mediaQuantityEvidence = captionIds.size ? [
        ...currentText.filter(isQuantityAnswer),
        ...orderClauses.ordered.filter(entry => captionIds.has(entry.messageId) && entry.kind !== 'negative' &&
          (isQuantityAnswer(entry.text) || (cumulativeQuantity === undefined &&
            groundedProduct(entry.text, item.rawName)))).map(entry => entry.text)
      ] : [];
      return [cumulativeQuantity === undefined ? clause ?? '' : '', ...mediaQuantityEvidence]
        .some(text => orderQuantitiesInReply(text).length > 0 && !quantityMatchesReply(text, item));
    };
    if (activeClarOrder && likelyDraftAnswer) {
      const quantityQuestions = draftQuestionsList.filter(question => /\b(?:quantity|how many|pack size|unit)\b/i.test(question));
      const nonFillerText = currentText.filter(t => !POLITE_FILLER.test(t.trim()));
      if (quantityQuestions.length > 1 && (
        (nonFillerText.length === 1 && isQuantityAnswer(nonFillerText[0])) ||
        (nonFillerText.length > 0 && nonFillerText.every(t =>
          isQuantityAnswer(t) && !extractIdentityTokens(t).core.length && !extractIdentityTokens(t).forms.length))
      )) {
        return repeatDraft();
      }
      const mixedWithUnrelatedPurchase = messages.some(message => {
        const text = message.body?.trim() ?? '';
        return message.type === 'text' && !isQuantityAnswer(text) && !isPriceAnswer(text) && !mentionsDraft(text) &&
          classifyConversationalBatch([message]).kind === 'purchase' &&
          !/\b(?:i meant|instead|correction)\b/i.test(text);
      });
      if (mixedWithUnrelatedPurchase && currentText.length > 1) return repeatDraft();

      const updatedByVerified = new Map<ValidatedOrderItem, ExtractedItem>();
      const findActiveVerifiedItem = (rawName: string): ValidatedOrderItem | undefined => {
        const lower = rawName.trim().toLowerCase();
        const exact = activeVerifiedItems.find(
          vi => vi.rawInputName.trim().toLowerCase() === lower || vi.name.trim().toLowerCase() === lower
        );
        if (exact) return exact;
        return activeVerifiedItems.find(
          vi => matchesSameProductName(rawName, vi.rawInputName) || matchesSameProductName(rawName, vi.name)
        );
      };
      const isExplicitUpdateForVerifiedItem = (item: ExtractedItem, vi: ValidatedOrderItem): boolean => {
        const citedCurrent = item.sourceMessageIds
          .map(id => currentById.get(id))
          .filter((m): m is Message => Boolean(m));
        if (!citedCurrent.length) return false;
        if (citedCurrent.some(m => mediaBuffers.some(media => media.messageId === m.id))) return true;
        return citedCurrent.some(m => {
          const txt = m.body?.trim() ?? '';
          if (!txt) return false;
          const clausesForTxt = splitItemClauses(txt, vi.rawInputName);
          if (clausesForTxt.some(c => clauseMatchesProductSymmetrically(c, vi.rawInputName) || clauseMatchesProductSymmetrically(c, vi.name))) {
            return true;
          }
          const asksAboutVi = draftQuestionsList.some(q => {
            const askedProduct = q.match(/"([^"]+)"/)?.[1];
            return !askedProduct || mentionsProduct(vi.rawInputName, askedProduct) || mentionsProduct(vi.name, askedProduct);
          });
          const hasNoProductTokens = !extractIdentityTokens(txt).core.length && !extractIdentityTokens(txt).forms.length;
          return asksAboutVi && hasNoProductTokens && (
            isQuantityAnswer(txt) ||
            isPriceAnswer(txt) ||
            /\b(?:make it|same (?:item|product)|that one|i meant|instead|change (?:it|that|the quantity))\b/i.test(txt) ||
            statedPricesPaiseInReply(txt).length > 0
          );
        });
      };

      for (const it of extraction.items) {
        if (it.productIdentityUnknown) continue;
        const matchedAnyVerified = findMatchingVerifiedItem(it.rawName);
        if (matchedAnyVerified) {
          // If it matched a verified item that was vetoed by negation, skip it
          if (!activeVerifiedItems.includes(matchedAnyVerified)) continue;
          if (isExplicitUpdateForVerifiedItem(it, matchedAnyVerified)) {
            const existing = updatedByVerified.get(matchedAnyVerified);
            if (!existing) {
              updatedByVerified.set(matchedAnyVerified, it);
            } else {
              const existingText = existing.sourceMessageIds.map(id => currentById.get(id)?.body ?? '').join(' ');
              const nextText = it.sourceMessageIds.map(id => currentById.get(id)?.body ?? '').join(' ');
              if (!quantityMatchesReply(existingText, existing) && quantityMatchesReply(nextText, it)) {
                updatedByVerified.set(matchedAnyVerified, it);
              }
            }
          }
        } else if (isGroundedInCurrentReply(it)) {
          if (!newlyNamedItems.some(n => matchesSameProductName(n.rawName, it.rawName))) {
            newlyNamedItems.push(it);
          }
        }
      }

      const resolvedItems = [...updatedByVerified.values(), ...newlyNamedItems];
      // 1-to-1 best-clause assignment across ALL current inbound text messages (ignores cherry-picked sourceMessageIds)
      const { assigned: draftClauseAssignments, usedClauses, cumulativeQuantities } = assignItemsToClauses(
        resolvedItems,
        it => {
          const mv = findActiveVerifiedItem(it.rawName);
          return mv ? mv.rawInputName : it.rawName;
        },
        true
      );
      groundingClarifications.push(...missingItemQuestions(usedClauses));
      for (let i = 0; i < resolvedItems.length; i++) {
        const it = resolvedItems[i];
        const assignedClause = draftClauseAssignments.get(i);
        const cumulativeQuantity = cumulativeQuantities.get(i);
        if (disagreesWithQuantity(it, assignedClause, cumulativeQuantity)) {
          const detail = cumulativeQuantity === null ? 'quantity and unit' : 'quantity';
          return repeatDraft(`Please confirm the ${detail} for "${it.rawName}".\n\n${draftQuestion}`);
        }
        const clausePrices = [
          ...statedPricesPaiseInReply(assignedClause ?? ''),
          ...messages.filter(message => it.sourceMessageIds.includes(message.id) &&
            (isPriceAnswer(message.body ?? '') || mediaBuffers.some(media => media.messageId === message.id)))
            .flatMap(message => statedPricesPaiseInReply(message.body ?? ''))
        ];
        if (clausePrices.length > 0) {
          if (it.estimatedUnitPricePaise == null || !clausePrices.includes(it.estimatedUnitPricePaise)) {
            return repeatDraft();
          }
        }
      }

      const nonNameQuestions = draftQuestionsList
        .filter(q => !/(?:(?:clarify|provide|missing).*(?:product name|exact name)|could not (?:identify|be recognised))/i.test(q))
        .filter(q => {
          const askedProduct = q.match(/"([^"]+)"/)?.[1];
          return !askedProduct || !isItemVetoedByText(askedProduct);
        });
      const nonNameAnswered = nonNameQuestions.every(question => {
        const asksForQuantity = /\b(?:quantity|unit|how many|pack size)\b/i.test(question);
        const asksForPrice = /\b(?:price|paise|mrp)\b/i.test(question);
        const askedProduct = question.match(/"([^"]+)"/)?.[1];
        if (askedProduct && question.startsWith(REQUESTED_ITEM_QUESTION)) {
          return resolvedItems.some((item, index) => {
            const assigned = draftClauseAssignments.get(index);
            return Boolean(assigned && groundedProduct(askedProduct, item.rawName) &&
              (!orderQuantitiesInReply(askedProduct).length || cumulativeQuantities.has(index) ||
                quantityMatchesReply(assigned, item)));
          });
        }
        return resolvedItems.some((item, idx) => item.sourceMessageIds.some(id => {
          const message = currentById.get(id);
          const text = message?.type === 'text' ? message.body?.trim() ?? '' : '';
          if (!text) return false;
          const named = splitItemClauses(text, item.rawName).some(c => contiguousTokensInClause(c, item.rawName)) ||
            mentionsProduct(text, item.rawName);
          const known = mentionsDraft(item.rawName);
          const assigned = draftClauseAssignments.get(idx);
          const clauseForCheck = assigned ?? text;
          const quantityMatches = cumulativeQuantities.get(idx) === item.quantity && cumulativeQuantities.has(idx) ||
            quantityMatchesReply(clauseForCheck, item) || quantityMatchesReply(text, item);
          const statedPrices = statedPricesPaiseInReply(clauseForCheck);
          if ((asksForQuantity || asksForPrice) && askedProduct && !mentionsProduct(item.rawName, askedProduct)) return false;
          if (asksForQuantity && !quantityMatches) return false;
          if (asksForPrice) {
            if (!statedPrices.length) return false;
            if (item.estimatedUnitPricePaise == null || !statedPrices.includes(item.estimatedUnitPricePaise)) return false;
          }
          return named || (known && (quantityMatches || statedPrices.length > 0 || Boolean(assigned)));
        }));
      });
      const nameAnsweredCount = newlyNamedItems.filter(it =>
        it.sourceMessageIds.some(id => currentById.has(id))
      ).length;
      if (!nonNameAnswered) return repeatDraft();
      if (placeholderSlotCount > 0 && nameAnsweredCount === 0 && !nonNameQuestions.length) return repeatDraft();
      if (!resolvedItems.length && !activeVerifiedItems.length) return repeatDraft();

      remainingPlaceholders = Math.max(0, placeholderSlotCount - nameAnsweredCount);

      // Field-level immutability for active verified draft items
      for (const vi of activeVerifiedItems) {
        const upd = updatedByVerified.get(vi);
        let nextQty = vi.quantity;
        let nextUnitPricePaise = vi.unitPricePaise;
        let nextPriceSource = vi.priceSource;
        let nextGstRate = vi.gstRate;
        if (upd) {
          const updIdx = resolvedItems.indexOf(upd);
          const assignedClause = updIdx >= 0 ? draftClauseAssignments.get(updIdx) : undefined;
          const updClauses = assignedClause ? [assignedClause] : [];
          if (upd.quantity != null && (cumulativeQuantities.get(updIdx) === upd.quantity ||
              updClauses.some(c => orderQuantitiesInReply(c).length > 0 && quantityMatchesReply(c, upd)))) {
            nextQty = upd.quantity;
          }
          const draftAsksPriceForVi = draftQuestionsList.some(q => {
            if (!/\b(?:price|paise|mrp)\b/i.test(q)) return false;
            const askedProduct = q.match(/"([^"]+)"/)?.[1];
            return !askedProduct || mentionsProduct(vi.rawInputName, askedProduct) || mentionsProduct(vi.name, askedProduct);
          });
          const clausePrices = updClauses.flatMap(statedPricesPaiseInReply);
          if (clausePrices.length > 0) {
            const chosenPrice = upd.estimatedUnitPricePaise ?? clausePrices[0];
            if (chosenPrice !== vi.unitPricePaise) {
              nextUnitPricePaise = chosenPrice;
              nextPriceSource = 'demo_estimate';
              nextGstRate = 0;
            }
          } else if (draftAsksPriceForVi && upd.estimatedUnitPricePaise != null && upd.estimatedUnitPricePaise !== vi.unitPricePaise) {
            nextUnitPricePaise = upd.estimatedUnitPricePaise;
            nextPriceSource = 'demo_estimate';
            nextGstRate = 0;
          }
        }
        const nextTotalPaise = nextUnitPricePaise * nextQty;
        const nextTaxPaise = nextGstRate === 0 ? 0 : Math.round((nextTotalPaise * nextGstRate) / (1 + nextGstRate));
        resolvedVerifiedItems.push({
          ...vi,
          quantity: nextQty,
          unitPricePaise: nextUnitPricePaise,
          taxPaise: nextTaxPaise,
          totalPaise: nextTotalPaise,
          priceSource: nextPriceSource,
          gstRate: nextGstRate
        });
      }
      extraction.items = newlyNamedItems;
      resumedDraftId = activeClarOrder.id;
    } else {
      // Drop items without valid sourceMessageIds (or ungrounded items when a draft is open)
      extraction.items = extraction.items.filter(it =>
        it.sourceMessageIds && it.sourceMessageIds.length > 0
      );
      if (!extraction.items.length && !textConflictQuestions.length) {
        if (activeClarOrder) return repeatDraft();
        return review('Order extraction returned no grounded items.', sourceIds,
          'We received your order request, but our system requires manual review. A pharmacy assistant will review it shortly.');
      }
      if (activeClarOrder) {
        // An ungrounded extraction must not reinterpret the previous draft as a new purchase.
        const grounded = extraction.items.every(item => messages.some(message =>
          item.sourceMessageIds.includes(message.id) && (
            splitItemClauses(message.body ?? '', item.rawName).some(c => contiguousTokensInClause(c, item.rawName)) ||
            mediaBuffers.some(media => media.messageId === message.id)
          )));
        if (!grounded) return repeatDraft();
      }
      // 1-to-1 best-clause stated price check & fresh-order strength/identity check across ALL current inbound text messages
      const { assigned: freshClauseAssignments, usedClauses, cumulativeQuantities } = assignItemsToClauses(extraction.items, it =>
        it.strength && !extractIdentityTokens(it.rawName).strengths.length ? `${it.rawName} ${it.strength}` : it.rawName, false);
      const omittedQuestions = missingItemQuestions(usedClauses);
      const rejected = new Set<ExtractedItem>();
      for (let i = 0; i < extraction.items.length; i++) {
        const it = extraction.items[i];
        if (it.productIdentityUnknown) continue;
        const assignedClause = freshClauseAssignments.get(i);
        const citedMedia = mediaBuffers.filter(media => it.sourceMessageIds.includes(media.messageId));
        if ((!citedMedia.length || orderClauses.mediaNegation) && !assignedClause) {
          rejected.add(it);
          continue;
        }
        const cumulativeQuantity = cumulativeQuantities.get(i);
        if (disagreesWithQuantity(it, assignedClause, cumulativeQuantity)) {
          const detail = cumulativeQuantity === null ? 'quantity and unit' : 'quantity';
          groundingClarifications.push(`Please confirm the ${detail} for "${it.rawName}".`);
          rejected.add(it);
          continue;
        }
        const clausePrices = [
          ...statedPricesPaiseInReply(assignedClause ?? ''),
          ...(extraction.items.length === 1 ? currentText.filter(isPriceAnswer).flatMap(statedPricesPaiseInReply) : []),
          ...messages.filter(message => citedMedia.some(media => media.messageId === message.id))
            .flatMap(message => statedPricesPaiseInReply(message.body ?? ''))
        ];
        if (clausePrices.length > 0) {
          if (it.estimatedUnitPricePaise == null || !clausePrices.includes(it.estimatedUnitPricePaise)) {
            groundingClarifications.push(`Please clarify the price for "${it.rawName}".`);
            rejected.add(it);
          }
        }
      }
      extraction.items = extraction.items.filter(item => !rejected.has(item));
      if (!extraction.items.length && rejected.size && !groundingClarifications.length) {
        groundingClarifications.push('Please clarify the product name and strength before placing the order.');
      }
      groundingClarifications.push(...omittedQuestions);
    }
    const targetOrderId = existingOrderId || resumedDraftId;

    // 14. Validate items against catalog
    const defaultDemoPricePaise = Number(env.DEMO_FALLBACK_PRICE_PAISE) || 10000;
    const validation = await measureStage(stages, 'd1ReadMs', () =>
      CatalogValidationService.validateItems(db, extraction.items, defaultDemoPricePaise));
    for (const msg of groundingClarifications) {
      validation.hasAmbiguities = true;
      validation.clarifications.push(msg);
    }
    if (resumedDraftId) {
      for (const vi of resolvedVerifiedItems) {
        const alreadyPresent = validation.items.some(updated =>
          (vi.sku && updated.sku === vi.sku) ||
          matchesSameProductName(updated.rawInputName, vi.rawInputName) ||
          matchesSameProductName(updated.name, vi.name)
        );
        if (!alreadyPresent) validation.items.push(vi);
      }
      for (let i = 0; i < remainingPlaceholders; i++) {
        validation.hasAmbiguities = true;
        validation.clarifications.push(
          `Could not identify one of the requested items ("unreadable"). Please clarify the product name.`
        );
        validation.items.push({
          name: 'Unknown Product',
          rawInputName: 'Unknown Product',
          quantity: 1,
          unitPricePaise: defaultDemoPricePaise,
          taxPaise: 0,
          totalPaise: defaultDemoPricePaise,
          priceSource: 'demo_fallback',
          gstRate: 0
        });
      }
    }
    return finishOrder(validation, targetOrderId, extraction.replyClosing);

    function itemStatements(orderId: string, items: ValidatedOrderItem[]) {
      return items.map(item => db.prepare(`
      INSERT INTO order_items (
        id, order_id, sku, name, raw_input_name, quantity, unit_price_paise, tax_paise, total_paise,
        price_source, hsn_code, gst_rate, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
    `).bind(`item_${crypto.randomUUID()}`, orderId, item.sku || null, item.name, item.rawInputName, item.quantity,
      item.unitPricePaise, item.taxPaise, item.totalPaise, item.priceSource, item.hsnCode || null, item.gstRate, now));
    }

    async function finishOrder(
      validation: { hasAmbiguities: boolean; clarifications: string[]; items: ValidatedOrderItem[] },
      targetOrderId?: string,
      closing?: string,
      orderOrigin = 'AI extraction'
    ): Promise<BatchOutcome> {

    // 15. Handle Ambiguities / Missing Quantities
    if (validation.hasAmbiguities) {
      const orderId = targetOrderId || `ord_clar_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const safeClarNow = resumedDraftId ? Math.max(now, expectedDraftUpdatedAt + 1) : now;
      const batchStmts: D1PreparedStatement[] = [];
      if (resumedDraftId) {
        batchStmts.push(db.prepare(`
          INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
          VALUES (
            ?1,
            (SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3) THEN 'order.draft_resolved' ELSE NULL END),
            'order', ?2, ?4, ?5, ?6
          )
        `).bind(
          `evt_draft_resolve_${resumedDraftId}_${expectedDraftUpdatedAt}`,
          resumedDraftId, expectedDraftUpdatedAt, customerWaId,
          JSON.stringify({ batchKey, expectedDraftUpdatedAt, clarifications: validation.clarifications }),
          safeClarNow
        ));
        // Guard with status + updated_at for concurrent safety
        batchStmts.push(db.prepare(`
          UPDATE orders SET
            batch_key = ?1, status = 'clarification_needed', notes = ?2, updated_at = ?3
          WHERE id = ?4 AND status = 'clarification_needed' AND updated_at = ?5
        `).bind(batchKey, validation.clarifications.join('; '), safeClarNow, orderId, expectedDraftUpdatedAt));
      } else {
        batchStmts.push(db.prepare(`
          INSERT INTO orders (
            id, customer_wa_id, batch_key, status, revision, demo_flag,
            subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
            notes, created_at, updated_at
          ) VALUES (?1, ?2, ?3, 'clarification_needed', 1, 1, 0, 0, 0, 0, 0, ?4, ?5, ?5)
          ON CONFLICT(id) DO UPDATE SET
            status = 'clarification_needed',
            notes = excluded.notes,
            updated_at = excluded.updated_at
        `).bind(orderId, customerWaId, batchKey, validation.clarifications.join('; '), now));
      }
      if (targetOrderId) batchStmts.push(db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(orderId));
      batchStmts.push(...itemStatements(orderId, validation.items));

      for (const m of messages) {
        batchStmts.push(db.prepare('INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at) VALUES (?1, ?2, ?3)').bind(orderId, m.id, now));
      }

      const clarificationMessage = withFacts(validation.clarifications.map((c, i) => `${i + 1}. ${c}`).join('\n\n'));

      batchStmts.push(reply(`out_clarification_${batchKey}`, {
        type: 'text', orderId, text: clarificationMessage
      }));

      return commitTerminal('clarification_needed', orderId, 'order.clarification_requested', batchStmts,
        { clarifications: validation.clarifications, missingSlots: draftSlots(validation.clarifications),
          draftUpdatedAt: safeClarNow, canonicalNotes: validation.clarifications.join('; ') });
    }

    // 16. All items validated: Deterministic Integer Paise Billing with tax-inclusive MRP semantics
    const calculation = BillingEngine.calculateInvoice({
      items: validation.items.map(it => ({
        sku: it.sku,
        name: it.name,
        unit_mrp: it.unitPricePaise / 100, // MRP is tax-inclusive retail price
        quantity: it.quantity,
        gst_rate: it.gstRate
      }))
    });

    const orderId = targetOrderId || `ord_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    let revision = 1;
    if (targetOrderId) {
      const prevOrder = await db.prepare('SELECT revision FROM orders WHERE id = ?1').bind(targetOrderId).first<any>();
      revision = (prevOrder?.revision || 1) + 1;
    }
    const safeNow = resumedDraftId ? Math.max(now, expectedDraftUpdatedAt + 1) : now;

    const derivedBillToken = await deriveBillToken(authSecret!, orderId, revision);
    const tokenHash = await sha256Hex(derivedBillToken);
    const invoiceNumber = BillingEngine.generateInvoiceNumber();
    const billExpiresAt = now + 30 * 86400; // 30 days

    const billUrl = `${publicAppUrl}/bill/${derivedBillToken}`;

    const formattedQuote = BillingEngine.formatWhatsAppInvoice(
      invoiceNumber,
      customerWaId,
      calculation,
      customer?.name,
      billUrl,
      'placed',
      copyFor('placed'),
      safeReplyText(closing, 'placed')
    );

    const billSnapshot = {
      orderId,
      invoiceNumber,
      customerWaId,
      customerName: customer?.name || null,
      status: 'placed',
      items: validation.items,
      subtotalPaise: calculation.subtotal_paise,
      taxPaise: calculation.tax_paise,
      discountPaise: calculation.discount_paise,
      shippingPaise: calculation.shipping_paise,
      totalPaise: calculation.grand_total_paise,
      currency: 'INR',
      generatedAt: now,
      expiresAt: billExpiresAt,
      disclaimer: 'DEMO ORDER — NOT A TAX INVOICE — NO PAYMENT REQUIRED'
    };

    // 17. ATOMIC SINGLE D1 TRANSACTION: order + items + messages + bill + billing_records + outbox + event
    const batchStatements: D1PreparedStatement[] = [];

    // Draft-resolve optimistic guard: abort entire batch if admin or another batch modified the draft
    if (resumedDraftId) {
      batchStatements.push(db.prepare(`
        INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
        VALUES (
          ?1,
          (SELECT CASE WHEN EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND status = 'clarification_needed' AND updated_at = ?3) THEN 'order.draft_resolved' ELSE NULL END),
          'order', ?2, ?4, ?5, ?6
        )
      `).bind(
        `evt_draft_resolve_${resumedDraftId}_${expectedDraftUpdatedAt}`,
        resumedDraftId, expectedDraftUpdatedAt, customerWaId,
        JSON.stringify({ batchKey, expectedDraftUpdatedAt, revision }),
        safeNow
      ));
    }

    // If retrying existing order, clean up old items first
    if (targetOrderId) {
      batchStatements.push(db.prepare('DELETE FROM order_items WHERE order_id = ?1').bind(orderId));
    }

    // Order placed — guard draft update with status + updated_at to prevent concurrent double-place
    if (resumedDraftId) {
      batchStatements.push(db.prepare(`
        UPDATE orders SET
          batch_key = ?1, status = 'placed', revision = ?2,
          subtotal_paise = ?3, tax_paise = ?4, discount_paise = ?5,
          shipping_paise = ?6, total_paise = ?7, currency = 'INR',
          notes = ?8, updated_at = ?9
        WHERE id = ?10 AND status = 'clarification_needed' AND updated_at = ?11
      `).bind(
        batchKey, revision,
        calculation.subtotal_paise, calculation.tax_paise, calculation.discount_paise,
        calculation.shipping_paise, calculation.grand_total_paise,
        `Automated demo order placed via ${orderOrigin}`, safeNow,
        orderId, expectedDraftUpdatedAt
      ));
    } else {
      batchStatements.push(db.prepare(`
        INSERT INTO orders (
          id, customer_wa_id, batch_key, status, revision, demo_flag,
          subtotal_paise, tax_paise, discount_paise, shipping_paise, total_paise,
          currency, notes, created_at, updated_at
        ) VALUES (?1, ?2, ?3, 'placed', ?4, 1, ?5, ?6, ?7, ?8, ?9, 'INR', ?10, ?11, ?11)
        ON CONFLICT(id) DO UPDATE SET
          batch_key = excluded.batch_key,
          status = 'placed',
          revision = excluded.revision,
          subtotal_paise = excluded.subtotal_paise,
          tax_paise = excluded.tax_paise,
          discount_paise = excluded.discount_paise,
          shipping_paise = excluded.shipping_paise,
          total_paise = excluded.total_paise,
          notes = excluded.notes,
          updated_at = excluded.updated_at
      `).bind(
        orderId, customerWaId, batchKey, revision,
        calculation.subtotal_paise, calculation.tax_paise, calculation.discount_paise,
        calculation.shipping_paise, calculation.grand_total_paise,
        `Automated demo order placed via ${orderOrigin}`, safeNow
      ));
    }

    batchStatements.push(...itemStatements(orderId, validation.items));

    // Order Messages Join
    for (const msg of messages) {
      batchStatements.push(db.prepare(`
        INSERT OR IGNORE INTO order_messages (order_id, message_id, created_at)
        VALUES (?1, ?2, ?3)
      `).bind(orderId, msg.id, now));
    }

    // Private Bill (token_hash ONLY at rest, ON CONFLICT update on retry)
    batchStatements.push(db.prepare(`
      INSERT INTO private_bills (
        id, order_id, token_hash, expires_at, snapshot_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(order_id) DO UPDATE SET
        token_hash = excluded.token_hash,
        expires_at = excluded.expires_at,
        snapshot_json = excluded.snapshot_json
    `).bind(
      `bill_${orderId}`,
      orderId,
      tokenHash,
      billExpiresAt,
      JSON.stringify(billSnapshot),
      now
    ));

    // Compatibility: billing_records table
    batchStatements.push(db.prepare(`
      INSERT INTO billing_records (
        id, invoice_number, customer_wa_id, status, items_json,
        subtotal, tax_total, tax_breakdown_json, discount_total,
        shipping_fee, rounding_adjustment, grand_total, currency,
        notes, formatted_wa_message, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'placed', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'INR', ?12, ?13, ?14, ?14)
      ON CONFLICT(id) DO UPDATE SET
        invoice_number = excluded.invoice_number,
        status = excluded.status,
        items_json = excluded.items_json,
        subtotal = excluded.subtotal,
        tax_total = excluded.tax_total,
        tax_breakdown_json = excluded.tax_breakdown_json,
        discount_total = excluded.discount_total,
        shipping_fee = excluded.shipping_fee,
        rounding_adjustment = excluded.rounding_adjustment,
        grand_total = excluded.grand_total,
        formatted_wa_message = excluded.formatted_wa_message,
        updated_at = excluded.updated_at
    `).bind(
      `billrec_${orderId}`,
      invoiceNumber,
      customerWaId,
      JSON.stringify(calculation.items),
      calculation.subtotal,
      calculation.tax_total,
      JSON.stringify(calculation.tax_breakdown),
      calculation.discount_total,
      calculation.shipping_fee,
      calculation.rounding_adjustment,
      calculation.grand_total,
      'Automated DEMO placed order record',
      formattedQuote,
      now
    ));

    // Atomic Outbox statement (guarantees confirmation message is committed with the order)
    const outboxDedupeKey = `out_placed_${orderId}_rev${revision}`;
    const outboxPayload = {
      to: customerWaId,
      type: 'text',
      orderId,
      text: formattedQuote
    } satisfies OutboxMessagePayload;

    batchStatements.push(reply(outboxDedupeKey, outboxPayload));

    return commitTerminal('placed', orderId, 'order.placed', batchStatements, {
      invoiceNumber,
      itemCount: validation.items.length,
      totalPaise: calculation.grand_total_paise,
      hasDemoPricing: validation.items.some(it => it.priceSource !== 'catalog')
    });
    }
  }

  static async logAdminEvent(
    db: D1Database,
    eventType: string,
    entityType: string,
    entityId: string,
    customerWaId: string | null,
    details: Record<string, any>
  ): Promise<void> {
    const cursorId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = Math.floor(Date.now() / 1000);

    try {
      await db.prepare(`
        INSERT INTO admin_events (cursor_id, event_type, entity_type, entity_id, customer_wa_id, details_json, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      `).bind(
        cursorId,
        eventType,
        entityType,
        entityId,
        customerWaId,
        JSON.stringify(details),
        now
      ).run();
    } catch (err: any) {
      console.warn('[OrderProcessor] Could not log admin event:', err);
    }
  }
}
