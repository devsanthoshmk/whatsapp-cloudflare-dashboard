// Model prose is an introduction. Facts and state transitions are rendered by the server.
const LITERAL_FACT = /[\p{N}\p{Sc}\p{Cf}<>@]|https?:|\b[\p{L}-]+\.[\p{L}]{2,}\b/iu;
const COMMERCIAL_COPY = /\b(?:stock(?:ed)?|available|availability|unavailable|in inventory|(?:we|store) (?:carry|sell|have|offer)|pric(?:e[ds]?|ing)|costs?|gst|sku|rupees?|rs|inr|paise|dollars?|bucks?|pounds?|euros?|cents?|hundred|thousand|lakhs?|crores?|million|total|discounts?|free|complimentary|shipping|pay(?:ment|ments|ing)?|billed|charged|checkout)\b/i;
const ORDER_OUTCOME = /\b(?:confirm(?:ed|ing) your (?:order|purchase)|confirmed|(?:order|purchase).{0,60}(?:accepted|complete|successful|ready|processed|through|secured)|preparing (?:your )?(?:order|package|shipment|parcel)|everything is (?:in place|ready|set)|on (?:its|the) way|en route|all set|went through|taken care of|placed|shipped|arriv(?:e|es|al)|dispatch(?:ed)?|deliver(?:ed|y)?|cancelled|canceled|removed|reserved|refund)\b/is;
const HEALTH_ADVICE = /\b(?:swallow|ingest|dose[ds]?|dosages?|dosing|mg|mcg|ml|prescri(?:be[ds]?|ption)|(?:take|use|try|apply|drink|sip|boil|chew)\s+(?:an?\s+|the\s+|some\s+)?(?:[\p{L}-]+\s+){0,4}(?:medicines?|medication|tablet[s]?|capsules?|syrup|drops?|aspirin|paracetamol|ibuprofen)|(?:drink|sip|boil|chew|mix)\s+.{0,40}\b(?:to|for)\s+(?:ease|relieve|treat|cure|heal|soothe|stop|reduce)\b|(?:to|will|can|helps?)\s+(?:ease|relieve|treat|cure|heal|soothe|stop|reduce)\b|remed(?:y|ies) for|(?:once|twice) (?:daily|a day)|every (?:few|[\p{N}]+) hours)\b/iu;
const HEALTH_CLAIM = /\b(?:cure|treat(?:ment|s)?|take|tablets?|capsules?|supplements?|medicine|recommend)\b/i;
const DOSING_COMMAND = /(?:^|[.!?\n]\s*)(?:please\s+)?(?:take(?! (?:your time|a look)\b)|try taking|administer|swallow|ingest)\b/i;
const LOCALIZED_FACT = /स्टॉक|उपलब्ध|कीमत|भुगतान|पुष्टि|रद्द|भेज दिया|கையிருப்பு|கிடைக்கும்|விலை|கட்டணம்|உறுதி செய்யப்பட்டது|ரத்து|அனுப்பப்பட்டது/u;

export type ReplyOutcome = 'placed' | 'clarification' | 'cancelled' | 'enquiry' | 'menu' | 'greeting' | 'symptoms';

export function safeReplyText(value: string | undefined, outcome: ReplyOutcome): string | undefined {
  const text = value?.trim();
  const normalized = text?.normalize('NFKC') ?? '';
  if (outcome === 'symptoms' || HEALTH_ADVICE.test(normalized) || DOSING_COMMAND.test(normalized)) return symptomReplyText(text);
  // Even for a placed order, the receipt is the sole source of fulfilment facts.
  if (!text || text.length > 600 || [LITERAL_FACT, COMMERCIAL_COPY, ORDER_OUTCOME, HEALTH_CLAIM, LOCALIZED_FACT]
    .some(pattern => pattern.test(normalized))) return;
  return text;
}

export const CLINICIAN_REFERRAL = 'Please speak with a qualified clinician about your symptoms. We can’t recommend a product or dosage as treatment.';
export const hasReliefCue = (text: string) =>
  /\b(?:remed(?:y|ies) for|(?:how (?:can|do) i|what can i (?:take|use) to) (?:ease|relieve|treat|cure|heal|stop|reduce)|(?:relief|treatment) for|(?:suffering from|symptoms of)|what (?:should|can|could) (?:i|we|someone) (?:take|use|have|drink) (?:for|to (?:ease|relieve|treat|cure|heal|stop|reduce))|(?:suggest|recommend|need|want|give).{0,40}\b(?:for|to\s+(?:ease|relieve|treat|cure|stop|reduce))\b.{0,40}\b(?:pain|migraine|headache|fever|cough|cold|acidity|nausea|relief)\b|\b(?:migraine|pain|headache|fever|cough|cold|acidity|nausea|allergy)\s+relief|(?:i have|i feel|i(?:'m|’m) experiencing) (?:pain|migraines?|dizziness|nausea|fever|headaches?))\b/i.test(text);
// Keep only complete, narrowly defined empathy/referral sentences. No clinical claims or
// product names from a model can pass this branch, even if they accompany a referral.
const SAFE_SYMPTOM_SENTENCE = /^(?:I(?: am|['’]m) sorry (?:to hear that|you(?: are|['’]re) (?:feeling unwell|going through this|dealing with this))|That sounds (?:uncomfortable|difficult|frustrating)|I hope you feel better soon|Thank you for (?:sharing|telling us)|Please (?:speak (?:with|to)|consult|contact|see) (?:a|your) (?:qualified |licensed )?(?:clinician|doctor|healthcare professional)(?: (?:for (?:advice|guidance)|about your symptoms))?)[.!]?$/i;

export function symptomReplyText(value: string | undefined): string {
  const safeSentences = (value?.slice(0, 600).match(/[^.!?\n]+[.!?]?/g) ?? [])
    .map(sentence => sentence.trim()).filter(sentence => SAFE_SYMPTOM_SENTENCE.test(sentence));
  if (safeSentences.some(sentence => /^Please /i.test(sentence))) return safeSentences.join(' ');
  return [...safeSentences, CLINICIAN_REFERRAL].join(' ');
}
