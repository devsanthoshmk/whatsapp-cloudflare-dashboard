import type { MenuAction } from '../contracts/order.ts';
import type { AIToolDefinition, Env, Message, ProductCatalogItem } from '../types.ts';
import { ensureDatabaseAndCatalog } from './catalog-seed.ts';
import type { WhatsAppInteractive } from './outbox.ts';

export const PRODUCT_MENU_TOOL = 'send_whatsapp_product_menu';
export const PRODUCT_MENU_DEFINITION: AIToolDefinition = {
  name: PRODUCT_MENU_TOOL,
  description: 'Build the Vydy WhatsApp product menu or check demo catalog availability for a named product. Do not use for orders.',
  parameters: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['full', 'siddha', 'ayurveda', 'custom_request', 'requested_product'],
        description: 'Full menu, one tradition, prompt for a product name, or check a named product.'
      },
      product_name: { type: 'string', description: 'Product name or SKU; required in requested_product mode.' },
      replyText: { type: 'string', description: 'One short customer-facing introduction, without product, price or stock claims.' }
    },
    required: ['mode']
  }
};
export const PRODUCT_NAME_PROMPT = 'Type the product name you’re looking for. If it’s available in our demo catalog, we’ll show it here.';
const REQUEST_HINT = 'You can also type any product name. We’ll show it if it’s available.';
const PRODUCT_PREFIX = 'vydy:product:';
const navigation = [
  { id: 'vydy:menu:siddha', title: 'Siddha Classics', mode: 'siddha' },
  { id: 'vydy:menu:ayurveda', title: 'Ayurveda Classics', mode: 'ayurveda' },
  { id: 'vydy:menu:request', title: 'Request a Product', mode: 'custom_request' },
  { id: 'vydy:menu:full', title: 'Browse Products', mode: 'full' }
] as const;

export function interactiveReply(message: { interactive?: {
  type?: string;
  button_reply?: { id?: string; title?: string };
  list_reply?: { id?: string; title?: string; description?: string };
} }) {
  const interactive = message.interactive;
  if (interactive?.type === 'button_reply') return interactive.button_reply;
  if (interactive?.type === 'list_reply') return interactive.list_reply;
}

function productReply(rawPayload: string | null | undefined, messageId: string): { id: string; contextId?: string } | undefined {
  if (!rawPayload) return;
  try {
    const payload = JSON.parse(rawPayload);
    const message = payload.whatsappInboundMessage ?? payload.entry?.flatMap(
      (entry: any) => entry.changes ?? []
    ).flatMap((change: any) => change.value?.messages ?? []).find((msg: any) => msg.id === messageId);
    const id = message && (message.wamid ?? message.id) === messageId && interactiveReply(message)?.id;
    const contextId = message?.context?.wamid ?? message?.context?.id;
    if (typeof id === 'string') return { id, ...(typeof contextId === 'string' ? { contextId } : {}) };
  } catch {
    // Older or unrelated webhook payloads still go through extraction as text.
  }
}

export function cartActionFromReply(rawPayload: string | null | undefined, messageId: string) {
  const { id, contextId } = productReply(rawPayload, messageId) ?? {};
  if (id === 'vydy:cart:confirm') return { kind: 'confirm' as const, contextId };
  if (id === 'vydy:cart:clear') return { kind: 'clear' as const, contextId };
  const sku = id?.startsWith(PRODUCT_PREFIX) ? id.slice(PRODUCT_PREFIX.length) : '';
  if (sku && sku.length <= 160) return { kind: 'add' as const, sku };
}

export function menuActionFromReply(rawPayload: string | null | undefined, messageId: string): MenuAction | undefined {
  const id = productReply(rawPayload, messageId)?.id;
  if (id === 'vydy:menu:cart_add') return { mode: 'full' };
  const target = navigation.find(item => item.id === id);
  if (target) return { mode: target.mode };
}

const AMOUNTS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, half: 0.5, quarter: 0.25 };
const AMOUNT = `\\d+(?:\\.\\d+)?|${Object.keys(AMOUNTS).join('|')}`;
const ORDER_UNIT = 'bottles?|packs?|packets?|pkts?|strips?|tablets?|tabs?|capsules?|caps?|boxes?|tubes?|jars?|pieces?|units?|portions?|sachets?|pouch(?:es)?|kg|g|mg|ml|l|lit(?:re|er)s?|grams?|millilit(?:re|er)s?';
const QUANTITY_WITH_UNIT = `\\b(${AMOUNT})\\s*(${ORDER_UNIT})\\b`;
const ORDER_QUANTITY = new RegExp(QUANTITY_WITH_UNIT, 'i');
const QUANTITY_ANSWER = new RegExp(`^(?:please\\s+)?(?:(?:make (?:it|that)|send(?: me)?|give(?: me)?)\\s+)?(${AMOUNT})(?:\\s*(${ORDER_UNIT}))?(?:\\s+(?:please|of (?:it|that|the same)))?[.!]?$`, 'i');
export const hasOrderQuantity = (text: string) => ORDER_QUANTITY.test(text);
export const isQuantityAnswer = (text: string) => QUANTITY_ANSWER.test(text.trim());

const DURATION_CONTEXT = /\b(?:days?|weeks?|months?|hours?|years?|minutes?)\b/i;
const TEMPERATURE_CONTEXT = /\b(?:degrees?|deg|°|fahrenheit|celsius)\b|\b\d+\s*[fFcC]\b/;
const BROWSE_COUNT_CONTEXT = /\b(?:options?|products?|items?|choices?|types?|kinds?|varieties?|suggestions?|recommendations?|remed(?:y|ies))\b/i;
const INTAKE_CONTEXT = /\b(?:took|had|taken|taking|takes|uses|using|used to take|used|prescribed)\s+|\b(?:doctor|dr\.?|physician|clinician)\s+(?:told|asked|advised|recommended|suggested|prescribed|said)\b|\b(?:told|asked|advised|recommended|suggested|prescribed)\s+(?:(?:me|us|him|her|them)\s+)?to\s+(?:take|use)\b|(?:^|\b(?:i|we|they|usually|currently|already|still|often|daily)\s+)(?:take|use)\s+|\b(?:dose|dosage)\s*(?::|\s+(?:is|was)\b)|\b(?:(?:is|are|am|was|were|been)\s+on|(?:i['’]m|he['’]s|she['’]s|they['’]re|we['’]re)\s+on)\s+/i;
const MEDIA_NOUN = /(?:image|photo|picture|pic|document|doc|pdf|attachment|file|prescription|rx)/i;
const DIRECTIVE_LEAD = /^(?:(?:wait|sorry|no|actually|instead|oops|hey)[,\s]+)*(?:(?:could|can|would)\s+you\s+)?(?:please\s+)?/i;
const BLANKET_PREFIX = new RegExp(`${DIRECTIVE_LEAD.source}(?:cancel|remove|stop\\s+sending|(?:don['’]?t|do\\s+not|never)\\s+(?:send|ship|order|add|deliver|buy|give|place|want))\\s+(?:(?:me|the|my|this|that)\\s+)*`, 'i');
const BLANKET_NEGATION = new RegExp(`${BLANKET_PREFIX.source}(?:anything|everything|all|order)\\b`, 'i');
const CANCELLATION_VERB = /\b(?:cancel|remove|stop|drop|delete)\b/i;
const DIRECT_CANCELLATION = new RegExp(`${DIRECTIVE_LEAD.source}${CANCELLATION_VERB.source}`, 'i');
const POLITE_REQUEST = /^(?:please\s+|(?:could|can|would)\s+you\s+)/i;
const blocksCancellation = (text: string, question = false, conditional = false) =>
  (conditional && (CANCELLATION_VERB.test(text) || BLANKET_NEGATION.test(text) || MEDIA_NEGATION.test(text))) ||
  (CANCELLATION_VERB.test(text) && (!DIRECT_CANCELLATION.test(text) ||
    /\b(?:rather\s+not|might|maybe|later|thinking\s+of|if|unless|in\s+case|should|or)\b/i.test(text) ||
    (question && !POLITE_REQUEST.test(text))));
const MEDIA_NEGATION = new RegExp(
  `${BLANKET_PREFIX.source}(?:(?:what(?:['’]s|\\s+is)|all|anything|everything|items?|products?|medicines?)\\s+(?:in|from|on)\\s+(?:(?:the|this|that)\\s+)?)?${MEDIA_NOUN.source}\\b`,
  'i'
);
export const normalizeOrderText = (text: string) =>
  text
    .replace(/\bRs\.(?=\s*\d)/gi, 'Rs')
    .replace(/\bDr\.(?=\s)/gi, 'Dr')
    .replace(/(?<!\d)(?:\d{1,3}(?:,\d{3})+|\d+(?:,\d{2})+,\d{3})(?!\d)/g, match => match.replace(/,/g, ''));
const ORDER_BOUNDARY = /[?!;\n]+|\.(?!\d)|(?:\s*,\s*|\s+(?:and|then|but|also)\s+)(?=(?:(?:wait|sorry|oops|actually)\b|(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:don['’]t|do not|cancel|remove|send|give|add|order|buy|deliver)\b|(?:do|would) you\b|(?:what|how much)\b))/i;
const SUB_ORDER_BOUNDARY = /(?:\s*,\s*|\s+(?:and|then|but|also)\s+)(?=(?:(?:wait|sorry|oops|actually)\b|(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:don['’]t|do not|cancel|remove|send|give|add|order|buy|deliver)\b|(?:do|would) you\b|(?:what|how much)\b))/i;
const orderSentences = (text: string) => normalizeOrderText(text).split(ORDER_BOUNDARY).map(part => part.trim()).filter(Boolean);
const CONDITION_MARKER = /\b(?:if|unless|in\s+case|assuming|provided\s+that)\b/i;
const CONDITION_DIRECTIVE = new RegExp(
  `(?:^|,|\\b(?:then|but)\\b)\\s*${DIRECTIVE_LEAD.source.slice(1)}(?:cancel|remove|stop|drop|delete|keep|send|give|add|order|buy|deliver|ship|take|place|don['’]?t|do\\s+not|never)\\b`,
  'i'
);
const orderSentencesWithMeta = (text: string): Array<{ text: string; question: boolean; conditional: boolean }> => {
  const result: Array<{ text: string; question: boolean; conditional: boolean }> = [];
  let pendingCondition = false;
  for (const rawChunk of normalizeOrderText(text).split(/(?<=[?!;\n])|(?<!\d)\.(?!\d)/)) {
    const trimmedChunk = rawChunk.trim();
    if (!trimmedChunk) continue;
    const endsWithQuestion = /\?\s*$/.test(trimmedChunk);
    const cleaned = trimmedChunk.replace(/[?!;\n.]+$/g, '').trim();
    if (!cleaned) continue;
    const hasCondition = CONDITION_MARKER.test(cleaned);
    const conditional = pendingCondition || hasCondition;
    // A new premise without a directive scopes the next nonempty sentence only.
    pendingCondition = hasCondition && !CONDITION_DIRECTIVE.test(cleaned);
    const subClauses = cleaned.split(SUB_ORDER_BOUNDARY).map(part => part.trim()).filter(Boolean);
    for (let i = 0; i < subClauses.length; i++) {
      const sub = subClauses[i];
      const isLastSub = i === subClauses.length - 1;
      result.push({
        text: sub,
        question: endsWithQuestion && isLastSub,
        conditional
      });
    }
  }
  return result;
};
const NEGATED_ORDER = /\b(?:don['’]t|do\s+not|didn['’]t|did\s+not|never|won['’]t|will\s+not|not)\s+(?:(?:please|ever)\s+)*(?:send|give|deliver|add|order|buy|need|want|ship|dispatch|place|take)\b|(?<!\b(?:don['’]?t|do\s+not|didn['’]t|did\s+not|not|never|did\s+you)\s+)\b(?:stop\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:order|sending|delivery)|(?:cancel|remove)\s+(?:(?:the|my|this|that)\s+)?(?:order|sending|delivery|it|that|this|them|those|\d+|[\p{L}][\p{L}\p{N}\s'’-]*))\b/iu;
const AFFIRMATIVE_ORDER_VERB = /^(?:(?:now|please|also)\s+)*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:send|give|deliver|add|order|buy|take)\b|\b(?:i\s+(?:need|want|would like)|i(?:['’]ll| will)\s+(?:take|buy|order))\b/i;
function hasUnitlessPurchase(text: string): boolean {
  const match = text.match(new RegExp(`(?<![\\d.])\\b(${AMOUNT})\\s+([\\p{L}][\\p{L}\\p{N}]+(?:\\s+[\\p{L}]+)*)`, 'iu'));
  if (!match || /^(?:rupees|rs\.?|inr|paise)\b/i.test(match[2])) return false;
  if (/^(?:(?:please|pls|thanks|thank you|ok(?:ay)?|yes|sure|kindly)(?:\s+|$))+$/i.test(match[2])) return false;
  if (DURATION_CONTEXT.test(text) || TEMPERATURE_CONTEXT.test(text) || BROWSE_COUNT_CONTEXT.test(text)) return false;
  if (NEGATED_ORDER.test(text)) return false;
  // Exclude past/present/habitual intake context ("took 2 tablets", "I take 2 tablets daily", "using 2 drops")
  if (INTAKE_CONTEXT.test(text.slice(0, (match.index ?? 0) + match[0].length))) return false;
  return true;
}

export function orderQuantitiesInReply(text: string): Array<{ value: number; unit?: string }> {
  const standalone = QUANTITY_ANSWER.exec(text.trim());
  const matches = standalone ? [standalone] : Array.from(text.matchAll(new RegExp(QUANTITY_WITH_UNIT, 'gi')));
  const counts = matches.filter(([, , unit]) => !unit || !/^(?:mg|mcg|g|kg|ml|l|iu|lit(?:re|er)s?|grams?|millilit(?:re|er)s?)$/i.test(unit));
  if (counts.length) return counts.map(([, amount, unit]) => ({ value: AMOUNTS[amount.toLowerCase()] ?? Number(amount), unit: unit?.toLowerCase() }));
  // Also match a bare amount at the start or after an order command (e.g. "2 Triphala", "two Dolo", "please send 2 Triphala"),
  // but never treat a stated price ("150 rupees", "150 paise") as a quantity.
  const bare = text.trim().match(new RegExp(`^(?:(?:now|please|also)\\s+)*(?:(?:can|could|would)\\s+you\\s+(?:please\\s+)?|i(?:['’]ll|\\s+will)\\s+|i\\s+)?(?:(?:take|get|have|send|give|deliver|add|order|buy|make|need|want|would like)(?:\\s+(?:me|it|that))?\\s+)?(?:(?:another|extra)\\s+)?(${AMOUNT})\\b(?!\\.\\d|\\s*(?:rupees|rs\\.?|inr|paise|mg|mcg|g|kg|ml|l|iu|lit(?:re|er)s?|grams?|millilit(?:re|er)s?)\\b)`, 'i'));
  if (bare) return [{ value: AMOUNTS[bare[1].toLowerCase()] ?? Number(bare[1]) }];
  return [];
}
const ADVICE_SUBJECT = /^(?:(?:some|any|a|an|the|more|medical|your|\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+)*(?:advice|help|info(?:rmation)?|details?|suggestions?|recommendations?|remed(?:y|ies)|treatment|cure|medicine|options?|choices?)\b/i;
const ORDER_COMMAND = /^(?:(?:now|please)\s+)*(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:(?:send|give|deliver|add|order|buy)(?: me)?|(?:i )?(?:need|want|would like)|i(?:['’]ll| will) (?:take|buy|order))\s+(.+)$/i;
const BROWSE_SUBJECT = /^(?:(?:all|the|your|available|some|more|other|a list of|a menu of|to see|to browse|\d+|one|two|three|four|five|six|seven|eight|nine|ten) )*(?:products|menu|catalog(?:ue)?|options|choices|suggestions|recommendations|siddha classics|ayurveda classics)(?:\b|$)/i;
const BROWSE_REQUEST = /\b(?:what else|anything else|any other (?:products|options)|what (?:do you (?:have|sell|stock|offer)|(?:products|options) (?:do you (?:have|sell|stock|offer)|are available)|are (?:all )?(?:the )?(?:available products|options)|is (?:in stock|available))|(?:anything|something|options|products) for|(?:show|send|list|browse|view|see|open)(?: me)? (?:all |the |your |available )*(?:products|menu|catalog(?:ue)?)|(?:product )?menu|catalog(?:ue)?|list of products|available products)\b|^(?:options|products|any options|menu)$/i;
const NAMED_ENQUIRY = /^(?:(?:do|would) you (?:have|stock|sell|carry|offer)\s+|(?:how much (?:is|does)|(?:what(?: is|['’]s) )?(?:the )?price (?:of|for))\s+)(.+?)(?:\s+(?:in stock|available|right now|now|cost))?$/i;
const GREETING = /^(?:hi+|hey+|hello|hiya|good (?:morning|afternoon|evening|day)|vanakkam)(?: there| team| vydy)?$/i;
const ACKNOWLEDGEMENT = /^(?:ok(?:ay)?|thanks(?: a lot)?|thank you(?: very much)?|got it|understood|noted|sure|yes|no|alright|bye|goodbye|take care|see you|good night)$/i;
const GENERIC_SUBJECT = /^(?:(?:anything|something|(?:(?:any|a|some|\d+|one|two|three|four|five|six|seven|eight|nine|ten) )?(?:medicines?|remed(?:y|ies)|products?|options?|suggestions?|recommendations?|choices?|help))\s+(?:for|with)\b|(?:anything|something|help|advice|assistance)$|(?:(?:any|some) )?(?:fever|cough|headache|cold) (?:medicine|remedy|treatment)$)/i;
const SYMPTOM = /\b(?:fever|cough(?:ing)?|sneez(?:e|ing)|headaches?|body\s*aches?|sore throat|runny nose|nasal congestion|(?:chest|stomach|back|joint|throat) pain|stomach aches?|diarrh(?:ea|oea)|vomit(?:ing)?|nausea|dizz(?:y|iness)|breathless(?:ness)?|shortness of breath|rash|constipation|flu|cold)\b/i;
const NEGATION = /\b(?:no|not|without|never|denies|don['’]t have|do not have|neither)\b/i;
const SYMPTOM_SUBJECT_START = /(?:(?:i|we|my\s+(?:child|son|daughter|kid|baby|mother|mom|father|dad|wife|husband|spouse|parent|brother|sister|friend|family)|someone|he|she|they)\s+(?:have|has|had|feel|feels|am|is|are|got|suffering|experiencing)|(?:i|we|they)['’]ve\s+(?:had|got|been\s+(?:having|feeling|suffering|experiencing))|(?:i['’]m|he['’]s|she['’]s|they['’]re|we['’]re)\s+(?:had|got|having|feeling|suffering|experiencing|on)|(?:he|she)['’]s\s+(?:had|got|on))/i;
const AFFIRMATION = new RegExp(`\\b${SYMPTOM_SUBJECT_START.source}\\b`, 'i');
const STOCK_GENERIC = /^(?:(?:any|other|some|more|all|the|your)\s+)*(?:products|options|anything|something|stock)$/i;

type ConversationMessage = Pick<Message, 'id' | 'type' | 'body' | 'raw_payload'>;
type ConversationContext = Pick<Message, 'direction' | 'body'>;
export type ConversationalBatch =
  | { kind: 'menu'; action: MenuAction; tap?: true }
  | { kind: 'purchase' | 'symptom' | 'greeting' | 'acknowledgement' | 'negated_order' | 'unclassified' };

function hasAffirmedSymptom(text: string): boolean {
  for (const majorClause of text.split(/[?!.\n]+|\b(?:but|however|though|although|yet|still|except)\b/i)) {
    if (PRODUCT_FORM.test(majorClause) && !AFFIRMATION.test(majorClause) && !INTAKE_CONTEXT.test(majorClause) &&
        !/\b(?:suffering from|for my)\b/i.test(majorClause)) continue;
    const subClauses = majorClause.split(
      new RegExp(
        `,\\s*(?=(?:${SYMPTOM_SUBJECT_START.source}\\b|(?:having|feeling|suffering|experiencing)\\b|(?!.*?\\b(?:or|nor)\\b)[a-z]+ing\\b|.*?\\b(?:since\\s+\\S|for\\s+\\d+\\s*(?:days?|weeks?|months?|hours?|years?|minutes?)|all\\s+(?:day|night|morning|evening|week)|from\\s+(?:yesterday|morning|last\\s+night))))`,
        'i'
      )
    );
    for (const clause of subClauses) {
      if (NEGATION.test(clause) && !AFFIRMATION.test(clause)) {
        continue;
      }
      const statements = clause.split(AFFIRMATION);
      for (const statement of statements) {
        const match = SYMPTOM.exec(statement);
        if (match && !NEGATION.test(statement.slice(0, match.index)) &&
            !/^\s+(?:is\s+)?(?:not\b|absent\b)/i.test(statement.slice(match.index + match[0].length))) return true;
      }
    }
  }
  return false;
}

function traditionAction(text: string): MenuAction | undefined {
  const tradition = text.match(/^(?:(?:show(?: me)?|do you (?:have|sell|stock))\s+)?(siddha|ayurveda|ayurvedic)(?: (?:classics|products|medicines|options))?$/i)?.[1];
  if (tradition) return { mode: tradition.toLowerCase() === 'siddha' ? 'siddha' : 'ayurveda' };
}

function namedEnquiry(text: string): string | undefined {
  const name = text.match(NAMED_ENQUIRY)?.[1] ??
    text.match(/^(?:is\s+)?(.+?)\s+(?:in stock|available)(?:\s+(?:right )?now)?$/i)?.[1];
  if (name && name.length <= 160 && !STOCK_GENERIC.test(name) && !GENERIC_SUBJECT.test(name) &&
      !BROWSE_REQUEST.test(text) && !/^(?:what|anything|something)\b/i.test(name) &&
      !(/^(?:any|some)\b/i.test(name) && SYMPTOM.test(name))) return name;
}

export function classifyConversationalBatch(
  messages: readonly ConversationMessage[],
  recentContext: readonly ConversationContext[] = [],
  activeClarification = false
): ConversationalBatch {
  if (messages.some(message => message.type && !['text', 'interactive'].includes(message.type))) return { kind: 'unclassified' };
  const interactiveMessages = messages.filter(message => message.type === 'interactive');
  const tapActions = interactiveMessages.map(message => menuActionFromReply(message.raw_payload, message.id));
  const nonInteractive = messages.filter(message => message.type !== 'interactive');
  if (tapActions.length > 0 && tapActions.every(Boolean)) {
    if (!nonInteractive.length) return { kind: 'menu', action: tapActions.at(-1)!, tap: true };
    const nonTapClauses = nonInteractive.flatMap(message =>
      (message.body ?? '').split(/[?!;\n]+|\.(?!\d)/).map(part => part.trim()).filter(Boolean)
    );
    if (nonInteractive.every(m => m.type === 'text') && nonTapClauses.length > 0 &&
        nonTapClauses.every(clause => GREETING.test(clause) || ACKNOWLEDGEMENT.test(clause))) {
      return { kind: 'menu', action: tapActions.at(-1)!, tap: true };
    }
  }

  const clauses = nonInteractive.flatMap(message =>
    normalizeOrderText(message.body ?? '').split(ORDER_BOUNDARY).flatMap(sentence => sentence.split(
      new RegExp(`[?!;\\n]+|\\.(?!\\d)|(?:,\\s*|\\s+(?:and|but|also|then)\\s+)(?=${SYMPTOM_SUBJECT_START.source}\\b)`, 'i')
    )).map(part => part.trim()).filter(Boolean));
  let hasNegatedOrderClause = false;
  const cancellationQuestions = new Set(nonInteractive.flatMap(message =>
    orderSentencesWithMeta(message.body ?? '').filter(({ text, question, conditional }) =>
      blocksCancellation(text, question, conditional)).map(({ text }) => text)));
  for (const clause of clauses) {
    if (cancellationQuestions.has(clause) || blocksCancellation(clause)) continue;
    let inNegatedOrder = false;
    for (const token of clause.split(/(,\s*|\s+(?:and|or|then|also|but|instead)\s+)/i)) {
      if (!token) continue;
      if (/^(?:,\s*|\s+(?:and|or|then|also|but|instead)\s+)$/i.test(token)) {
        if (/\b(?:but|instead)\b/i.test(token)) inNegatedOrder = false;
        continue;
      }
      const part = token.trim();
      if (!part) continue;
      if (NEGATED_ORDER.test(part) || BLANKET_NEGATION.test(part) || MEDIA_NEGATION.test(part)) {
        inNegatedOrder = true;
        hasNegatedOrderClause = true;
        continue;
      }
      const subject = part.match(ORDER_COMMAND)?.[1];
      if (AFFIRMATIVE_ORDER_VERB.test(part)) {
        inNegatedOrder = false;
      } else if (inNegatedOrder) {
        hasNegatedOrderClause = true;
        continue;
      }
      if (subject && (ADVICE_SUBJECT.test(subject) ||
          (PRODUCT_FORM.test(subject) && /^\p{L}+$/u.test(subject) && clauses.some(hasAffirmedSymptom)))) continue;
      const purchaseCheckPart = part.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
      if ((hasOrderQuantity(purchaseCheckPart) && !INTAKE_CONTEXT.test(part) && !BROWSE_COUNT_CONTEXT.test(part) && !namedEnquiry(clause) && !GENERIC_SUBJECT.test(subject ?? part)) ||
          (hasUnitlessPurchase(purchaseCheckPart) && !namedEnquiry(clause) && !GENERIC_SUBJECT.test(subject ?? part)) ||
          (subject && !BROWSE_SUBJECT.test(subject) && !GENERIC_SUBJECT.test(subject))) return { kind: 'purchase' };
    }
  }
  if (clauses.length && clauses.every(clause => GREETING.test(clause) || ACKNOWLEDGEMENT.test(clause)) &&
      messages.every(message => message.type !== 'interactive')) {
    return { kind: clauses.some(clause => GREETING.test(clause)) ? 'greeting' : 'acknowledgement' };
  }

  const lastOutbound = recentContext.filter(message => message.direction === 'outbound').at(-1);
  const pnpName = clauses[0];
  const promptedForProduct = lastOutbound?.body === PRODUCT_NAME_PROMPT ||
    lastOutbound?.body?.endsWith(`\n\n${PRODUCT_NAME_PROMPT}`);
  const isProductNamePromptReply = !activeClarification && promptedForProduct &&
    messages.length === 1 && clauses.length === 1 && Boolean(pnpName);

  const newestFirst = [...clauses].reverse();
  const hasSymptomsInBatch = clauses.some(hasAffirmedSymptom);
  const namedEnquiryClauses = new Set<string>();
  for (const clause of newestFirst) {
    const ename = !traditionAction(clause) && namedEnquiry(clause);
    if (ename) namedEnquiryClauses.add(clause);
  }
  const symptomOnlyInEnquiry = hasSymptomsInBatch && clauses.every(clause =>
    !hasAffirmedSymptom(clause) || namedEnquiryClauses.has(clause));
  const hasIntakeContextInBatch = !hasNegatedOrderClause && clauses.some(clause =>
    !namedEnquiryClauses.has(clause) && !traditionAction(clause) && !BROWSE_REQUEST.test(clause) && INTAKE_CONTEXT.test(clause));

  if (isProductNamePromptReply &&
      !hasNegatedOrderClause &&
      !hasIntakeContextInBatch &&
      /^\p{L}[\p{L}\p{N}\s'’\-&()./]{0,159}$/u.test(pnpName) &&
      PRODUCT_FORM.test(pnpName) &&
      !AFFIRMATION.test(pnpName) &&
      !ADVICE_SUBJECT.test(pnpName) &&
      !BROWSE_COUNT_CONTEXT.test(pnpName) &&
      !/\b(?:for|with|about)\b/i.test(pnpName) &&
      !/^(?:i|can|do|buy|order|send|please|need|want|add|another|no|what|any|how|is|are)\b/i.test(pnpName)) {
    return { kind: 'menu', action: { mode: 'requested_product', product_name: pnpName } };
  }
  for (const clause of newestFirst) {
    const ename = !traditionAction(clause) && namedEnquiry(clause);
    if (ename && ((!hasSymptomsInBatch && !hasIntakeContextInBatch) || symptomOnlyInEnquiry)) {
      return { kind: 'menu', action: { mode: 'requested_product', product_name: ename } };
    }
  }
  if ((hasSymptomsInBatch && !symptomOnlyInEnquiry) || hasIntakeContextInBatch) return { kind: 'symptom' };
  if (hasNegatedOrderClause && clauses.every(c =>
    (!cancellationQuestions.has(c) && !blocksCancellation(c) &&
      (NEGATED_ORDER.test(c) || BLANKET_NEGATION.test(c) || MEDIA_NEGATION.test(c))) || GREETING.test(c) || ACKNOWLEDGEMENT.test(c) ||
    /^(?:wait|sorry|no|actually|instead|oops|hey)$/i.test(c)
  )) {
    return { kind: 'negated_order' };
  }
  if (isProductNamePromptReply) {
    const pnpTradition = traditionAction(pnpName);
    if (pnpTradition) return { kind: 'menu', action: pnpTradition };
    if (/^(?:please )?request a product$/i.test(pnpName)) return { kind: 'menu', action: { mode: 'custom_request' } };
    if (BROWSE_REQUEST.test(pnpName) || BROWSE_SUBJECT.test(pnpName) ||
        STOCK_GENERIC.test(pnpName.replace(/^(?:do|would) you have\s+/i, ''))) {
      return { kind: 'menu', action: { mode: 'full' } };
    }
    if (!INTAKE_CONTEXT.test(pnpName) &&
        /^\p{L}[\p{L}\p{N}\s'’\-&()./]{0,159}$/u.test(pnpName) &&
        !SYMPTOM.test(pnpName) &&
        !ADVICE_SUBJECT.test(pnpName) &&
        !BROWSE_COUNT_CONTEXT.test(pnpName) &&
        !/^(?:i|can|do|buy|order|send|please|need|want|add|another|no|what|any|how|is|are)\b/i.test(pnpName)) {
      return { kind: 'menu', action: { mode: 'requested_product', product_name: pnpName } };
    }
  }
  for (const clause of newestFirst) {
    const tradition = traditionAction(clause);
    if (tradition) return { kind: 'menu', action: tradition };
    if (/^(?:please )?request a product$/i.test(clause)) return { kind: 'menu', action: { mode: 'custom_request' } };
    if (BROWSE_REQUEST.test(clause) || STOCK_GENERIC.test(clause.replace(/^(?:do|would) you have\s+/i, '')) ||
        GENERIC_SUBJECT.test(clause.match(ORDER_COMMAND)?.[1] ?? '')) return { kind: 'menu', action: { mode: 'full' } };
  }
  return { kind: 'unclassified' };
}

const PRODUCT_FORM = /\b(?:syrup|balm|oil|churna|chooranam|tailam|lehyam|legiyam|powder|tablets?|capsules?|drops|gel|cream|kwatham|arishtam|vati)\b/i;
const BARE_PRICE_SEGMENT = /^(?:(?:₹|rs\.?|inr)\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:rupees|rs\.?|inr|paise))(?:\s+please)?$/i;

export function splitOrderNegationClauses(messages: readonly ConversationMessage[]): {
  ordered: Array<{ text: string; messageId: string; kind: 'negative' | 'affirmative' | 'relative'; joinedByAnd?: boolean; orderable?: boolean }>;
  blanket: boolean;
  mediaNegation: boolean;
  negatedParts: string[];
  affirmativeParts: string[];
  negatedSymptomClauses: string[];
  hasAffirmedSymptoms: boolean;
} {
  const negatedParts: string[] = [];
  const affirmativeParts: string[] = [];
  const negatedSymptomClauses: string[] = [];
  let hasAffirmedSymptoms = false;
  const ordered: ReturnType<typeof splitOrderNegationClauses>['ordered'] = [];
  let blanket = false;
  let mediaNegation = false;
  for (const msg of messages) {
    if (msg.type === 'interactive' || !msg.body?.trim()) continue;
    const rawClauses = orderSentencesWithMeta(msg.body ?? '');
    for (const { text: clause, question, conditional } of rawClauses) {
      if (blocksCancellation(clause, question, conditional)) continue;
      if (hasAffirmedSymptom(clause)) hasAffirmedSymptoms = true;
      else if (NEGATION.test(clause) && SYMPTOM.test(clause)) negatedSymptomClauses.push(clause);

      const clauseIsEnquiry = (question && !AFFIRMATIVE_ORDER_VERB.test(clause)) ||
        Boolean(namedEnquiry(clause) || BROWSE_REQUEST.test(clause) || traditionAction(clause));
      const tokens = clause.split(/(\s*,\s*|\s+(?:and|plus|&)\s+|\s*\+\s*)/i);
      const parts: Array<{ text: string; joinedByAnd: boolean }> = [];
      for (let i = 0; i < tokens.length; i += 2) {
        const text = tokens[i];
        const prevSep = i > 0 ? tokens[i - 1] : '';
        if (!text) continue;
        if (parts.length > 0 && /^\s*,\s*$/.test(prevSep) && (isQuantityAnswer(text) || BARE_PRICE_SEGMENT.test(text.trim()))) {
          parts[parts.length - 1].text = `${parts[parts.length - 1].text}${prevSep}${text}`;
        } else {
          parts.push({ text, joinedByAnd: /^\s+(?:and|&)\s+$/i.test(prevSep) });
        }
      }
      let inNegated = false;
      let inAffirmative = false;
      for (let idx = 0; idx < parts.length; idx++) {
        const segment = parts[idx];
        const part = segment.text
          .replace(/^(?:(?:wait|sorry|actually|instead|oops|hey)[,\s]+|no(?:,\s+|\s+(?=(?:don['’]t|do\s+not|cancel|remove|stop)\b)))+/i, '')
          .trim();
        if (!part) continue;
        const negatesMedia = MEDIA_NEGATION.test(part);
        if (negatesMedia) mediaNegation = true;
        else if (BLANKET_NEGATION.test(part)) blanket = true;
        if (NEGATED_ORDER.test(part) || BLANKET_NEGATION.test(part) || negatesMedia || inNegated) {
          inNegated = true;
          inAffirmative = false;
          negatedParts.push(part);
          if (!negatesMedia) ordered.push({ text: part, messageId: msg.id, kind: 'negative', joinedByAnd: segment.joinedByAnd });
          continue;
        }
        if (clauseIsEnquiry) continue;
        const subject = part.match(ORDER_COMMAND)?.[1];
        if (INTAKE_CONTEXT.test(part) || (subject && (ADVICE_SUBJECT.test(subject) || BROWSE_SUBJECT.test(subject) || GENERIC_SUBJECT.test(subject)))) {
          inAffirmative = false;
          continue;
        }
        const nextSeg = parts[idx + 1];
        const joinedToFormProduct = Boolean(nextSeg?.joinedByAnd && PRODUCT_FORM.test(nextSeg.text));
        const nonOrderSegment =
          GREETING.test(part) ||
          ACKNOWLEDGEMENT.test(part) ||
          AFFIRMATION.test(part) ||
          (SYMPTOM.test(part) && !PRODUCT_FORM.test(part) && !joinedToFormProduct) ||
          (NEGATION.test(part) && SYMPTOM.test(part)) ||
          Boolean(namedEnquiry(part)) ||
          BROWSE_REQUEST.test(part) ||
          Boolean(traditionAction(part)) ||
          BROWSE_SUBJECT.test(part) ||
          ADVICE_SUBJECT.test(part) ||
          GENERIC_SUBJECT.test(part) ||
          BROWSE_COUNT_CONTEXT.test(part) ||
          DURATION_CONTEXT.test(part) ||
          TEMPERATURE_CONTEXT.test(part);
        if (AFFIRMATIVE_ORDER_VERB.test(part) || hasOrderQuantity(part) || hasUnitlessPurchase(part)) {
          inAffirmative = true;
          affirmativeParts.push(part);
          ordered.push({ text: part, messageId: msg.id, kind: 'affirmative', joinedByAnd: segment.joinedByAnd, orderable: true });
        } else if (inAffirmative && !nonOrderSegment) {
          affirmativeParts.push(part);
          ordered.push({ text: part, messageId: msg.id, kind: 'affirmative', joinedByAnd: segment.joinedByAnd, orderable: true });
        } else {
          inAffirmative = false;
          ordered.push({ text: part, messageId: msg.id, kind: 'relative', joinedByAnd: segment.joinedByAnd, orderable: !nonOrderSegment });
        }
      }
    }
  }
  return { ordered, blanket, mediaNegation, negatedParts, affirmativeParts, negatedSymptomClauses, hasAffirmedSymptoms };
}

export function isBatchNegatedOrderOnly(messages: readonly ConversationMessage[]): boolean {
  if (!messages.length || messages.some(m => m.type !== 'text')) return false;
  const clauses = messages.flatMap(message =>
    orderSentencesWithMeta(message.body ?? '')
  );
  if (!clauses.length) return false;
  let sawNegated = false;
  for (const { text: clause, question, conditional } of clauses) {
    if (blocksCancellation(clause, question, conditional)) continue;
    let inNegated = false;
    for (const token of clause.split(/(,\s*|\s+(?:and|or|then|also|but|instead)\s+)/i)) {
      if (!token) continue;
      if (/^(?:,\s*|\s+(?:and|or|then|also|but|instead)\s+)$/i.test(token)) {
        if (/\b(?:but|instead)\b/i.test(token)) inNegated = false;
        continue;
      }
      const part = token.trim();
      if (!part) continue;
      if (NEGATED_ORDER.test(part)) {
        inNegated = true;
        sawNegated = true;
        continue;
      }
      if (AFFIRMATIVE_ORDER_VERB.test(part)) {
        inNegated = false;
      } else if (inNegated) {
        sawNegated = true;
        continue;
      }
      if (GREETING.test(part) || ACKNOWLEDGEMENT.test(part)) continue;
      const subject = part.match(ORDER_COMMAND)?.[1];
      if ((hasOrderQuantity(part) && !INTAKE_CONTEXT.test(part) && !BROWSE_COUNT_CONTEXT.test(part)) ||
          hasUnitlessPurchase(part) ||
          (subject && !ADVICE_SUBJECT.test(subject) && !BROWSE_SUBJECT.test(subject) && !GENERIC_SUBJECT.test(subject))) {
        return false;
      }
    }
  }
  return sawNegated;
}

export function isPureSymptomName(text: string): boolean {
  return SYMPTOM.test(text);
}

export function inferMenuActionFromMessages(messages: readonly ConversationMessage[], recentContext: readonly ConversationContext[] = []): MenuAction | undefined {
  const result = classifyConversationalBatch(messages, recentContext);
  return result.kind === 'menu' ? result.action : undefined;
}

function limit(text: string, max: number): string {
  const characters = Array.from(text.trim());
  return characters.length <= max ? characters.join('') : `${characters.slice(0, max - 1).join('').trimEnd()}…`;
}

function buttons(body: string, options: readonly { id: string; title: string }[]): WhatsAppInteractive {
  return {
    type: 'button',
    body: { text: limit(body, 1024) },
    action: { buttons: options.slice(0, 3).map(({ id, title }) => ({ type: 'reply', reply: { id, title: limit(title, 20) } })) }
  };
}

export function selectionCartButtons(body: string): WhatsAppInteractive {
  return buttons(body, [
    { id: 'vydy:menu:cart_add', title: 'Add more products' },
    { id: 'vydy:cart:confirm', title: 'Confirm Order' },
    { id: 'vydy:cart:clear', title: 'Clear selection' }
  ]);
}

export function productMenuShortcuts(guidance?: string): WhatsAppInteractive {
  const body = `Browse our Siddha and Ayurveda products using the buttons below. ${REQUEST_HINT}`;
  return buttons(guidance ? `${guidance}\n\n${body}` : body, navigation.slice(0, 3));
}

export function conversationalCard(kind: 'greeting' | 'symptom', replyText?: string): WhatsAppInteractive {
  const notice = kind === 'symptom'
    ? 'Please speak with a qualified clinician about your symptoms before choosing a product. We can help you browse our catalog, but we can’t recommend treatment.'
    : 'Hello! Welcome to Vydy. You can browse our catalog or type a product name to check availability.';
  return buttons(replyText || notice, [navigation[3], navigation[0], navigation[2]]);
}

export function addMenuIntro(messages: WhatsAppInteractive[], intro?: string): WhatsAppInteractive[] {
  if (!intro || !messages.length) return messages;
  const [first, ...rest] = messages;
  const facts = first.body.text;
  const room = 1024 - facts.length - 2;
  if (room < 2) return messages;
  const allowedIntro = limit(intro, room);
  return allowedIntro ? [{ ...first, body: { text: `${allowedIntro}\n\n${facts}` } }, ...rest] : messages;
}

export async function catalogPromptContext(db: D1Database, messages: Message[], action?: MenuAction) {
  const terms = [...new Set((action?.product_name ?? messages.map(message => message.body ?? '').join(' ').slice(0, 800))
    .toLowerCase().match(/[\p{L}\p{N}-]{4,}/gu) ?? [])].slice(0, 12);
  const ayurveda = action?.mode === 'ayurveda' || action?.mode === 'full';
  const siddha = action?.mode === 'siddha' || action?.mode === 'full';
  if (!terms.length && !ayurveda && !siddha) return [];
  await ensureDatabaseAndCatalog(db);
  const { results } = await db.prepare(`
    SELECT name, classical_name, category, stock_quantity > 0 AS in_stock
    FROM product_catalog WHERE is_active = 1 AND (
      (stock_quantity > 0 AND ((?1 = 1 AND (sku LIKE 'AYU-CLA-%' OR sku LIKE 'AYU-PRO-%')) OR (?2 = 1 AND sku LIKE 'SID-CLA-%')))
      OR EXISTS (SELECT 1 FROM json_each(?3) WHERE INSTR(LOWER(name), value) > 0
        OR INSTR(LOWER(classical_name), value) > 0 OR LOWER(sku) = value)
    )
    ORDER BY in_stock DESC, SUBSTR(sku, -3), sku LIMIT 8
  `).bind(ayurveda ? 1 : 0, siddha ? 1 : 0, JSON.stringify(terms)).all();
  return results ?? [];
}

function price(product: ProductCatalogItem): string {
  return `₹${product.unit_mrp} / ${product.unit_measure}`;
}

const productForms: Record<string, string> = {
  churna: 'Herbal powder',
  vati_gutika: 'Tablets',
  oil_tailam: 'Herbal oil',
  arishtam: 'Fermented herbal liquid',
  proprietary_formulation: 'Ayurvedic formulation',
  wellness: 'Ayurvedic wellness'
};

const FORM_SYNONYMS: Record<string, string> = {
  powder: 'powder', churna: 'powder', curna: 'powder', churnam: 'powder', chooranam: 'powder', choornam: 'powder',
  oil: 'oil', tailam: 'oil', thailam: 'oil',
  tablet: 'tablet', tablets: 'tablet', tab: 'tablet', tabs: 'tablet', vati: 'tablet', gutika: 'tablet', pill: 'tablet', pills: 'tablet',
  capsule: 'capsule', capsules: 'capsule', cap: 'capsule', caps: 'capsule',
  paste: 'paste', jam: 'paste', lehyam: 'paste', legiyam: 'paste', avaleha: 'paste', awaleha: 'paste', rasayanam: 'paste', ubtan: 'paste',
  liquid: 'liquid', tonic: 'liquid', decoction: 'liquid', kwatham: 'liquid', kasayam: 'liquid', kashayam: 'liquid', kudineer: 'liquid', arishtam: 'liquid', aristam: 'liquid', syrup: 'liquid',
  balm: 'balm', malahara: 'balm', ointment: 'balm', cream: 'balm',
  rollon: 'rollon', lepam: 'rollon',
  serum: 'serum', drops: 'drops', gel: 'gel'
};
const CATEGORY_FORMS: Record<string, string> = {
  churna: 'powder',
  vati_gutika: 'tablet',
  oil_tailam: 'oil',
  arishtam: 'liquid'
};
const QUERY_STOP_WORDS = new Set([
  'of', 'the', 'and', 'for', 'in', 'with', 'a', 'an',
  'pack', 'packs', 'packet', 'packets', 'pkt', 'pkts',
  'bottle', 'bottles', 'box', 'boxes', 'jar', 'jars', 'tube', 'tubes', 'sachet', 'sachets', 'pouch', 'pouches'
]);

function normalizeTokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function tokenMatches(queryToken: string, productToken: string): boolean {
  if (queryToken === productToken) return true;
  if (queryToken.length >= 4 && productToken.startsWith(queryToken)) return true;
  if (productToken.length >= 4 && queryToken.startsWith(productToken) && Math.abs(queryToken.length - productToken.length) <= 3) {
    return true;
  }
  return false;
}

export function matchCatalogProducts(query: string, products: readonly ProductCatalogItem[]): ProductCatalogItem[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q || !/[\p{L}\p{N}]/u.test(q)) return [];

  const exactSku = products.filter(p => p.sku.toLowerCase() === q);
  if (exactSku.length) return exactSku;

  const exactName = products.filter(p => p.name.toLowerCase() === q || p.classical_name?.toLowerCase() === q);
  if (exactName.length) return exactName;

  const qWithoutParens = q.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (qWithoutParens && qWithoutParens !== q) {
    const exactWithoutParens = products.filter(
      p => p.name.toLowerCase() === qWithoutParens || p.classical_name?.toLowerCase() === qWithoutParens
    );
    if (exactWithoutParens.length) return exactWithoutParens;
  }

  const substrTerm = qWithoutParens || q;
  if (substrTerm.length >= 3) {
    const substrMatches = products.filter(
      p => p.name.toLowerCase().includes(substrTerm) || p.classical_name?.toLowerCase().includes(substrTerm)
    );
    if (substrMatches.length) {
      return [...substrMatches].sort((a, b) => a.name.length - b.name.length || a.sku.localeCompare(b.sku));
    }
  }

  const rawTokens = normalizeTokens(qWithoutParens || q).filter(tok => !QUERY_STOP_WORDS.has(tok));
  const qForms = [...new Set(rawTokens.map(tok => FORM_SYNONYMS[tok]).filter(Boolean))];
  const qCore = rawTokens.filter(tok => !FORM_SYNONYMS[tok] && tok.length >= 2);
  if (!qCore.length) return [];

  const scored: Array<{ product: ProductCatalogItem; score: number }> = [];
  for (const product of products) {
    const prodWords = normalizeTokens(`${product.name} ${product.classical_name ?? ''}`).filter(tok => !QUERY_STOP_WORDS.has(tok));
    if (!prodWords.length) continue;

    const prodForms = new Set<string>(prodWords.map(w => FORM_SYNONYMS[w]).filter(Boolean));
    if (CATEGORY_FORMS[product.category]) prodForms.add(CATEGORY_FORMS[product.category]);
    if (qForms.length && prodForms.size && !qForms.some(f => prodForms.has(f))) continue;

    let exactHits = 0;
    let allCoreMatched = true;
    for (const qt of qCore) {
      if (prodWords.some(pt => pt === qt)) {
        exactHits++;
      } else if (!prodWords.some(pt => tokenMatches(qt, pt))) {
        allCoreMatched = false;
        break;
      }
    }
    if (!allCoreMatched) continue;

    const formBonus = qForms.some(f => prodForms.has(f)) ? 10 : 0;
    const score = exactHits * 20 + formBonus - Math.abs(prodWords.length - rawTokens.length);
    scored.push({ product, score });
  }

  return scored.sort((a, b) => b.score - a.score || a.product.name.length - b.product.name.length || a.product.sku.localeCompare(b.product.sku))
    .map(entry => entry.product);
}

export type ProductFlowConfig = Pick<Env, 'WHATSAPP_PRODUCT_FLOW_ID' | 'WHATSAPP_PRODUCT_FLOW_MODE'>;
export type FlowProductOption = { id: string; title: string };

const FLOW_INITIAL_SCREEN = 'PRODUCT_SELECT';
const MAX_FLOW_OPTIONS = 20;
const MAX_FLOW_OPTION_TITLE = 30;

function flowOptionTitle(product: Pick<ProductCatalogItem, 'name' | 'classical_name'>): string {
  const name = product.name.trim();
  const classical = product.classical_name?.trim();
  if (Array.from(name).length <= MAX_FLOW_OPTION_TITLE) return name;
  if (classical && Array.from(classical).length <= MAX_FLOW_OPTION_TITLE) return classical;
  return limit(name, MAX_FLOW_OPTION_TITLE);
}

export async function loadProductFlowOptions(
  db: D1Database
): Promise<{ siddha_options: FlowProductOption[]; ayurveda_options: FlowProductOption[]; error_message: string; has_error: boolean }> {
  await ensureDatabaseAndCatalog(db);
  const { results } = await db.prepare(`
    SELECT sku, name, classical_name, category
    FROM product_catalog
    WHERE is_active = 1 AND stock_quantity > 0 AND LENGTH(sku) <= 160
    ORDER BY CASE WHEN UPPER(sku) LIKE '%-CLA-%' THEN 0 ELSE 1 END, sku ASC
  `).all<Pick<ProductCatalogItem, 'sku' | 'name' | 'classical_name' | 'category'>>();

  const siddha_options: FlowProductOption[] = [];
  const ayurveda_options: FlowProductOption[] = [];
  for (const product of results ?? []) {
    const sku = product.sku.toUpperCase();
    const category = (product.category || '').toLowerCase();
    const option: FlowProductOption = {
      id: product.sku,
      title: flowOptionTitle(product)
    };
    if (sku.startsWith('SID-') || category.includes('siddha')) {
      if (siddha_options.length < MAX_FLOW_OPTIONS) siddha_options.push(option);
    } else if (sku.startsWith('AYU-') || category.includes('ayurveda')) {
      if (ayurveda_options.length < MAX_FLOW_OPTIONS) ayurveda_options.push(option);
    }
  }
  return { siddha_options, ayurveda_options, error_message: '', has_error: false };
}

export async function buildProductMenu(
  db: D1Database,
  action: MenuAction,
  flowConfig?: ProductFlowConfig
): Promise<WhatsAppInteractive[]> {
  if (action.mode === 'custom_request') return [buttons(PRODUCT_NAME_PROMPT, [navigation[3]])];

  await ensureDatabaseAndCatalog(db);
  if (action.mode === 'requested_product') {
    const { results: activeProducts } = await db.prepare(`
      SELECT * FROM product_catalog
      WHERE is_active = 1 AND stock_quantity > 0 AND LENGTH(sku) <= 160
      ORDER BY name, sku
    `).all<ProductCatalogItem>();
    const product = matchCatalogProducts(action.product_name!, activeProducts ?? [])[0];
    if (product) {
      const body = `${limit(product.name, 160)}\n${limit(price(product), 100)} (demo price)\n\nTap “Add to order” to add 1 to your selection, or reply with the product name and quantity.`;
      return [buttons(body, [
        { id: `${PRODUCT_PREFIX}${product.sku}`, title: 'Add to order' },
        navigation[3],
        navigation[2]
      ])];
    }
    const body = `“${limit(action.product_name!, 160)}” isn’t available in our demo catalog. You can try another name or browse the menu.`;
    return [buttons(body, [navigation[3], navigation[2]])];
  }

  const { results } = await db.prepare(`
    SELECT * FROM product_catalog
    WHERE is_active = 1 AND stock_quantity > 0 AND LENGTH(sku) <= 160
      AND (sku LIKE 'SID-CLA-%' OR sku LIKE 'AYU-CLA-%' OR sku LIKE 'AYU-PRO-%')
    ORDER BY CASE
      WHEN sku = 'AYU-CLA-006' THEN 0
      WHEN sku = 'AYU-CLA-001' THEN 1
      WHEN sku = 'AYU-CLA-003' THEN 2
      WHEN sku LIKE 'AYU-PRO-%' THEN 3
      ELSE 4 END, sku
  `).all<ProductCatalogItem>();
  const groups = [
    { mode: 'siddha', title: 'Siddha Classics', match: (product: ProductCatalogItem) => product.sku.startsWith('SID-CLA-') },
    { mode: 'ayurveda', title: 'Ayurveda Classics', match: (product: ProductCatalogItem) => product.sku.startsWith('AYU-CLA-') || product.sku.startsWith('AYU-PRO-') }
  ];
  const maxRows = 10;
  const perSection = action.mode === 'full' ? maxRows / groups.length : maxRows;
  const sections = groups.filter(group => action.mode === 'full' || action.mode === group.mode).map(group => ({
    title: limit(group.title, 24),
    rows: results.filter(group.match).slice(0, perSection).map(product => ({
      id: `${PRODUCT_PREFIX}${product.sku}`,
      title: limit(product.classical_name && product.name.length > 24 ? product.classical_name : product.name, 24),
      description: limit(`${price(product)} · ${productForms[product.category] ?? 'Classical formulation'}`, 72)
    }))
  })).filter(section => section.rows.length > 0);

  const listLabel = action.mode === 'siddha'
    ? 'featured Siddha products'
    : action.mode === 'ayurveda'
      ? 'featured Ayurveda products'
      : 'featured Siddha & Ayurveda products';
  const listMessage: WhatsAppInteractive = sections.length ? {
    type: 'list',
    header: { type: 'text', text: 'Vydy Product Menu' },
    body: { text: `Browse Vydy’s ${listLabel} and demo prices. Tap an item to add it to your selection, or reply with product names and quantities.\n\nYou can also type any product name to request it — we’ll show it if it’s available.` },
    footer: { text: 'Looking for something else? Type its name.' },
    action: { button: limit('View products', 20), sections }
  } : buttons(`No featured products are available in this category right now. ${REQUEST_HINT}`, [navigation[3], navigation[2]]);

  if (action.mode !== 'full') return [listMessage];

  const flowId = flowConfig?.WHATSAPP_PRODUCT_FLOW_ID?.trim();
  if (flowId) {
    const flowData = await loadProductFlowOptions(db);
    if (flowData.siddha_options.length > 0 || flowData.ayurveda_options.length > 0) {
      const flowMode = flowConfig?.WHATSAPP_PRODUCT_FLOW_MODE?.trim().toLowerCase() === 'draft' ? 'draft' : 'published';
      return [{
        type: 'flow',
        header: { type: 'text', text: 'Vydy Product Menu' },
        body: { text: `Select from our featured Siddha & Ayurveda products and quantities in one step, or reply with product names and quantities.\n\n${REQUEST_HINT}` },
        footer: { text: 'Or reply with product names & quantities.' },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: `vydy-product-${crypto.randomUUID()}`,
            flow_id: flowId,
            flow_cta: limit('Select products', 20),
            mode: flowMode,
            flow_action: 'navigate',
            flow_action_payload: {
              screen: FLOW_INITIAL_SCREEN,
              data: flowData
            }
          }
        }
      }];
    }
  }

  return [listMessage];
}
