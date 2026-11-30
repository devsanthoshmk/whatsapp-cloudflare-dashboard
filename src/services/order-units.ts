// Volumes/weights describe a portion, never a billable item count.
type Pack = { value: number; unit: 'ml' | 'l' | 'g' | 'kg' };
type UnitInput = { quantity?: number; unit?: string; packSize?: Pack; priceBasis?: string; strength?: string };
const measures: Record<string, { unit: 'ml' | 'g'; factor: number }> = {
  ml: { unit: 'ml', factor: 1 }, cc: { unit: 'ml', factor: 1 }, millilitre: { unit: 'ml', factor: 1 }, milliliter: { unit: 'ml', factor: 1 },
  l: { unit: 'ml', factor: 1000 }, litre: { unit: 'ml', factor: 1000 }, liter: { unit: 'ml', factor: 1000 },
  g: { unit: 'g', factor: 1 }, gram: { unit: 'g', factor: 1 },
  kg: { unit: 'g', factor: 1000 }, kilogram: { unit: 'g', factor: 1000 }
};
const token = (s = '') => s.trim().toLowerCase().replace(/\.+$/, '').replace(/^per\s*|^\//, '').trim().replace(/s$/, '');

export function normalizeOrderUnits(raw: UnitInput): {
  quantity: number; description: string; priceMultiplier: number; error?: string;
} {
  const unit = token(raw.unit);
  const basis = token(raw.priceBasis);
  const measure = measures[unit];
  const basisMeasure = measures[basis];
  let quantity = raw.quantity ?? 1;
  let portion: { value: number; unit: 'ml' | 'g' } | undefined;
  let priceMultiplier = 1;
  const fail = (reason: string) => ({ quantity: 1, description: '', priceMultiplier: 1, error: reason });
  const unsupportedMeasure = /^(?:fl\s*oz|fluid\s+ounce|oz|ounce|lb|pound|gallon|pint|cup|tbsp|tsp|teaspoon|tablespoon)$/;
  if (unsupportedMeasure.test(unit) || unsupportedMeasure.test(basis)) return fail('measurement unit requires an explicit supported pack size (ml, l, g, kg)');
  if (!Number.isFinite(quantity) || quantity <= 0) return fail('quantity must be positive and finite');
  if (raw.packSize) {
    const packMeasure = measures[raw.packSize.unit];
    if (!packMeasure || !Number.isFinite(raw.packSize.value) || raw.packSize.value <= 0) return fail('invalid pack size');
    portion = { value: raw.packSize.value * packMeasure.factor, unit: packMeasure.unit };
    if (!Number.isFinite(portion.value)) return fail('invalid pack size');
  }
  if (measure) {
    if (raw.quantity === undefined) return fail(`missing amount for source unit "${raw.unit}"`);
    const amount = quantity * measure.factor;
    if (!Number.isFinite(amount)) return fail('invalid measured amount');
    if (portion && (portion.unit !== measure.unit || Math.abs(portion.value - amount) > Math.max(portion.value, amount) * 1e-9)) {
      return fail(`source unit "${raw.unit}" amount conflicts with pack size`);
    }
    if (basis && !basisMeasure && basis !== 'portion') return fail(`price basis "${raw.priceBasis}" conflicts with source unit "${raw.unit}"`);
    portion = { value: amount, unit: measure.unit };
    quantity = 1; // Legacy estimate without a basis applies once to the requested portion.
  }
  if (!Number.isSafeInteger(quantity) || quantity > 10000) return fail('billable count must be a whole number from 1 to 10000');
  if (basisMeasure) {
    if (!portion || portion.unit !== basisMeasure.unit) return fail(`price basis "${raw.priceBasis}" requires matching measured pack evidence`);
    priceMultiplier = portion.value / basisMeasure.factor;
  } else if (basis && basis !== 'portion' && basis !== unit && !(basis === 'item' || basis === 'unit')) {
    return fail(`price basis "${raw.priceBasis}" does not match source unit "${raw.unit || 'unspecified'}"`);
  }
  const description = [portion ? `${portion.value} ${portion.unit}` : '', measure ? 'portion' : raw.unit?.trim(), raw.strength?.trim()].filter(Boolean).join(' ');
  return { quantity, description, priceMultiplier };
}
