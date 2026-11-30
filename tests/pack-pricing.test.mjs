import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogValidationService } from '../src/services/catalog-validation.ts';

const validate = (fields = {}) => CatalogValidationService.validateItems({}, [{
  rawName: 'Narai', estimatedUnitPricePaise: 30000, sourceMessageIds: [], ...fields
}]);

test('original half-litre evidence never multiplies bottle price by 500', async () => {
  for (const fields of [
    { quantity: 500, unit: 'ml' },
    { quantity: 500, unit: 'ml.' },
    { quantity: 500, unit: 'cc' },
    { quantity: 0.5, unit: 'litre' },
    { quantity: 1, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle' }
  ]) {
    const result = await validate({ ...fields, evidence: 'Now I need Rathakkuraivu, Narai half litre' });
    assert.equal(result.hasAmbiguities, false);
    assert.equal(result.items[0].quantity, 1);
    assert.equal(result.items[0].totalPaise, 30000);
    assert.match(result.items[0].name, /500 ml/);
    assert.equal(result.items[0].rawInputName, 'Narai');
    assert.equal(result.items[0].priceSource, 'demo_estimate');
  }
});

test('unsupported measurement aliases cannot become hundreds of priced items', async () => {
  for (const unit of ['fluid ounces', 'fl oz', 'pounds', 'cups']) {
    const result = await validate({ quantity: 500, unit });
    assert.equal(result.hasAmbiguities, true);
    assert.equal(result.items.length, 0);
  }
});

test('two bottles are two priced packs', async () => {
  const { items } = await validate({ quantity: 2, unit: 'bottle', packSize: { value: 500, unit: 'ml' }, priceBasis: 'bottle' });
  assert.equal(items[0].totalPaise, 60000);
  assert.equal(items[0].name, 'Narai (500 ml bottle)');
});

test('tablet strength does not change explicit tablet count', async () => {
  const { items } = await validate({ quantity: 500, unit: 'tablets', strength: '650 mg', priceBasis: 'tablet', estimatedUnitPricePaise: 100 });
  assert.equal(items[0].quantity, 500);
  assert.equal(items[0].totalPaise, 50000);
  assert.match(items[0].name, /650 mg/);
});

test('explicit per-ml estimate converts into one measured portion price', async () => {
  const { items } = await validate({ quantity: 500, unit: 'ml', priceBasis: 'per ml', estimatedUnitPricePaise: 60 });
  assert.equal(items[0].quantity, 1);
  assert.equal(items[0].unitPricePaise, 30000);
});

test('conflicts and unsafe counts are quarantined instead of silently repaired', async () => {
  for (const fields of [
    { quantity: 500, unit: 'ml', priceBasis: 'bottle' },
    { quantity: 500, unit: 'ml', packSize: { value: 500, unit: 'g' } },
    { quantity: 1, unit: 'tablet', priceBasis: 'per ml' },
    { quantity: 0.5, unit: 'tablet' },
    { quantity: 10001, unit: 'tablet' },
    { quantity: Infinity, unit: 'bottle' }
  ]) {
    const result = await validate(fields);
    assert.equal(result.hasAmbiguities, true, JSON.stringify(fields));
    assert.equal(result.items.length, 0);
    assert.match(result.clarifications[0], /quantity\/unit/);
  }
});

test('missing count defaults to one for any identified category', async () => {
  const { items } = await validate({ rawName: 'Identified nonmedical item' });
  assert.equal(items[0].quantity, 1);
});
