import type { ValidatedOrderItem } from '../contracts/order.ts';
import type { ProductCatalogItem } from '../types.ts';
import { isQuantityAnswer, matchCatalogProducts, orderQuantitiesInReply } from './product-menu.ts';

const key = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
const rupees = (paise: number) => `₹${(paise / 100).toFixed(paise % 100 ? 2 : 0)}`;
const containerCount = /^(?:units?|packs?|packets?|pkts?|bottles?|box(?:es)?|jars?|tubes?|sachets?|pouch(?:es)?|pieces?|portions?)$/i;
const dosageCount = /^(?:tabs?|tablets?|caps?|capsules?|strips?)$/i;
const isDosageProduct = (product: ProductCatalogItem) =>
  /\b(?:tab(?:let)?s?|cap(?:sule)?s?|strips?)\b/i.test(product.unit_measure) || product.category === 'vati_gutika';
const catalogCountUnit = (value: string) => value.trim().toLowerCase()
  .replace(/^(?:tabs?|tablets?)$/, 'tablet')
  .replace(/^(?:caps?|capsules?)$/, 'capsule')
  .replace(/^boxes$/, 'box')
  .replace(/s$/, '');

export const cartItemKey = (item: Pick<ValidatedOrderItem, 'sku' | 'rawInputName' | 'name'>) =>
  item.sku ? `sku:${item.sku}` : `custom:${(item.rawInputName || item.name).trim().toLowerCase()}`;

export function selectionQuantity(value: unknown, product: ProductCatalogItem): number | undefined {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!isQuantityAnswer(text)) return;
  const [count] = orderQuantitiesInReply(text);
  if (!count || !Number.isSafeInteger(count.value) || count.value < 1 || count.value > 10000) return;
  if (count.unit) {
    if (containerCount.test(count.unit)) return count.value;
    if (dosageCount.test(count.unit) && isDosageProduct(product)) return count.value;
    if (catalogCountUnit(count.unit) !== catalogCountUnit(product.unit_measure)) return;
  }
  return count.value;
}

export function catalogSelectionItem(product: ProductCatalogItem, quantity: number): ValidatedOrderItem | undefined {
  const unitPricePaise = Math.round(Number(product.unit_mrp) * 100);
  const gstRate = Number(product.gst_rate ?? 0);
  const totalPaise = unitPricePaise * quantity;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000 ||
      !Number.isSafeInteger(unitPricePaise) || unitPricePaise < 0 || unitPricePaise > 100_000_000 ||
      !Number.isSafeInteger(totalPaise) || !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 1) return;
  return {
    sku: product.sku, name: product.name, rawInputName: product.name, quantity,
    unitPricePaise, totalPaise, taxPaise: Math.round(totalPaise * gstRate / (1 + gstRate)),
    priceSource: 'catalog', hsnCode: product.hsn_code ?? undefined, gstRate
  };
}

export function selectionCartSummary(items: ValidatedOrderItem[], products: Map<string, ProductCatalogItem>) {
  return ['Current selection (demo prices):', ...items.map(item => {
    const pack = products.get(item.sku ?? '')?.unit_measure;
    return `• ${item.name} × ${item.quantity} — ${rupees(item.unitPricePaise)}${pack ? ` / ${pack}` : ' each'} (${rupees(item.totalPaise)})`;
  })].join('\n');
}

export type TypedSelectionResult =
  | { items: ValidatedOrderItem[]; last?: ValidatedOrderItem; touchedKeys: string[]; unresolvedClauses: string[] }
  | { error: string; unitError?: boolean };

const QTY_AMOUNT = '(?:\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)';
const QTY_UNIT = '(?:bottles?|packs?|packets?|pkts?|strips?|tablets?|tabs?|capsules?|caps?|boxes?|tubes?|jars?|pieces?|units?|portions?|sachets?|pouch(?:es)?)';
const PREFIX_QTY_RE = new RegExp(`^((?:(?:make\\s+(?:it|that)|set\\s+(?:it\\s+to)?|change\\s+(?:it\\s+to)?|send\\s+(?:me)?|give\\s+(?:me)?)\\s+)?${QTY_AMOUNT}(?:\\s*${QTY_UNIT})?)\\s+(?:of\\s+)?(.+)$`, 'i');
const SUFFIX_QTY_RE = new RegExp(`^(.+?)\\s*(?::|to\\b|x|×|\\s)\\s*(${QTY_AMOUNT}(?:\\s*${QTY_UNIT})?)$`, 'i');

export function typedSelectionChanges(
  text: string, products: ProductCatalogItem[], selected: ValidatedOrderItem[]
): TypedSelectionResult {
  const answer = text.trim();
  const items = new Map(selected.map(item => [cartItemKey(item), item]));
  const clauses = answer.split(/\s*(?:[,;\n]|\band\s+(?=(?:add|send|order|buy|give|another|extra|\d)\b))\s*/i).filter(Boolean);
  const error = 'Name each product and its quantity, for example “add 2 Triphala Churna”. Use whole quantities in catalog packs.';
  if (!clauses.length || clauses.length > 30) return { error };
  let last: ValidatedOrderItem | undefined;
  const touchedKeys: string[] = [];
  const unresolvedClauses: string[] = [];
  for (const raw of clauses) {
    const clause = raw.replace(/[.!]$/, '').replace(/\s+please$/i, '').trim();
    if (!clause) continue;
    const standalone = isQuantityAnswer(clause);
    if (standalone) {
      if (selected.length !== 1) return { error: 'Please name the product whose quantity you want to change.' };
      const single = selected[0];
      if (single.sku) {
        const product = products.find(p => p.sku === single.sku);
        if (!product) {
          unresolvedClauses.push(clause);
          continue;
        }
        const count = selectionQuantity(clause, product);
        if (!count) return { error: `Please give a whole quantity in catalog packs for ${product.name} (${product.unit_measure} per pack).`, unitError: true };
        last = catalogSelectionItem(product, count);
        if (!last) return { error: 'That quantity or catalog price could not be used.' };
        const itemKey = cartItemKey(last);
        items.set(itemKey, last);
        touchedKeys.push(itemKey);
      } else {
        const [count] = orderQuantitiesInReply(clause);
        if (!count || !Number.isSafeInteger(count.value) || count.value < 1 || count.value > 10000) {
          return { error: `Please give a whole quantity for ${single.name}.`, unitError: true };
        }
        const totalPaise = single.unitPricePaise * count.value;
        const taxPaise = single.gstRate === 0 ? 0 : Math.round(totalPaise * single.gstRate / (1 + single.gstRate));
        last = { ...single, quantity: count.value, totalPaise, taxPaise };
        const itemKey = cartItemKey(last);
        items.set(itemKey, last);
        touchedKeys.push(itemKey);
      }
      continue;
    }

    const additive = /^(?:please\s+)?(?:also\s+)?(?:add|another|extra)\s+/i.test(clause);
    const query = clause.replace(/^(?:please\s+)?(?:also\s+)?(?:add|send(?: me)?|give(?: me)?|order|make|set|change|another|extra|i want|i need)\s+/i, '').trim();
    let matches = products.flatMap(product => {
      for (const alias of [product.sku, product.name, product.classical_name].filter(Boolean)) {
        const name = key(alias!);
        const normalized = key(query);
        if (normalized === name) return [{ product, qty: '1' }];
        if (normalized.startsWith(`${name} `) || normalized.startsWith(`${name}:`)) {
          return [{ product, qty: normalized.slice(name.length).trim().replace(/^(?::|to\b|x|×)\s*/, '') }];
        }
        if (normalized.endsWith(` ${name}`)) return [{ product, qty: normalized.slice(0, -name.length).trim().replace(/\s+of$/, '') }];
      }
      return [];
    }).filter(match => isQuantityAnswer(match.qty));

    if (matches.length === 0) {
      const prefix = query.match(PREFIX_QTY_RE);
      if (prefix && isQuantityAnswer(prefix[1])) {
        const found = matchCatalogProducts(prefix[2], products);
        if (found.length === 1) matches = [{ product: found[0], qty: prefix[1] }];
      }
      if (matches.length === 0) {
        const qLower = query.toLowerCase();
        const isDirectProductMatch = products.some(p =>
          p.sku.toLowerCase() === qLower ||
          p.name.toLowerCase().includes(qLower) ||
          Boolean(p.classical_name?.toLowerCase().includes(qLower))
        );
        if (!isDirectProductMatch) {
          const suffix = query.match(SUFFIX_QTY_RE);
          if (suffix && !/\([^)]*$/.test(suffix[1]) && isQuantityAnswer(suffix[2])) {
            const found = matchCatalogProducts(suffix[1], products);
            if (found.length === 1) matches = [{ product: found[0], qty: suffix[2] }];
          }
        }
      }
      if (matches.length === 0) {
        const bareMatch = matchCatalogProducts(query, products);
        if (bareMatch.length === 1) {
          matches = [{ product: bareMatch[0], qty: '1' }];
        }
      }
    }

    if (matches.length !== 1) {
      unresolvedClauses.push(clause);
      continue;
    }
    const { product, qty } = matches[0];
    const count = selectionQuantity(qty, product);
    if (!count) return { error: `Please give a whole quantity in catalog packs for ${product.name} (${product.unit_measure} per pack).`, unitError: true };
    const existing = items.get(cartItemKey({ sku: product.sku, rawInputName: product.name, name: product.name }));
    last = catalogSelectionItem(product, (additive ? existing?.quantity ?? 0 : 0) + count);
    if (!last) return { error: 'That quantity or catalog price could not be used.' };
    const itemKey = cartItemKey(last);
    items.set(itemKey, last);
    touchedKeys.push(itemKey);
  }
  return { items: [...items.values()], last, touchedKeys, unresolvedClauses };
}
