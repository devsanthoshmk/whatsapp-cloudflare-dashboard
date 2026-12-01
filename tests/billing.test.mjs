import test from 'node:test';
import assert from 'node:assert/strict';
import { BillingEngine } from '../src/services/billing.ts';

test('BillingEngine: Exact tax-inclusive MRP semantics (tax portion extracted, NOT added on top)', () => {
  // Retail MRP ₹105.00 with 5% GST
  // Tax portion = 105 * 0.05 / 1.05 = ₹5.00
  // Taxable portion = ₹100.00
  // Line total = ₹105.00
  const calc = BillingEngine.calculateInvoice({
    items: [
      {
        name: 'Triphala Churna 100g',
        unit_mrp: 105.0,
        quantity: 1,
        gst_rate: 0.05
      }
    ]
  });

  assert.equal(calc.items[0].taxable_amount, 100.0);
  assert.equal(calc.items[0].tax_amount, 5.0);
  assert.equal(calc.items[0].total_amount, 105.0);
  assert.equal(calc.subtotal_paise, 10000);
  assert.equal(calc.tax_paise, 500);
  assert.equal(calc.grand_total_paise, 10500);
  assert.equal(calc.grand_total, 105.0);
});

test('BillingEngine: Exact tax-exclusive unit_price_paise semantics (tax added on base price)', () => {
  // Base price ₹100.00 (10000 paise) + 5% GST = ₹105.00 (10500 paise)
  const calc = BillingEngine.calculateInvoice({
    items: [
      {
        name: 'Triphala Churna Base',
        unit_price_paise: 10000,
        quantity: 1,
        gst_rate: 0.05
      }
    ]
  });

  assert.equal(calc.subtotal_paise, 10000);
  assert.equal(calc.tax_paise, 500);
  assert.equal(calc.grand_total_paise, 10500);
  assert.equal(calc.grand_total, 105.0);
});

test('BillingEngine: Demo estimate product has 0 statutory GST', () => {
  const calc = BillingEngine.calculateInvoice({
    items: [
      {
        name: 'Custom Ayurvedic Blend',
        unit_price_paise: 10000, // ₹100.00 demo fallback
        quantity: 1,
        gst_rate: 0
      }
    ]
  });

  assert.equal(calc.subtotal_paise, 10000);
  assert.equal(calc.tax_paise, 0);
  assert.equal(calc.grand_total_paise, 10000);
  assert.equal(calc.grand_total, 100);
});

test('BillingEngine: Rejects invalid quantities by throwing Error', () => {
  // Negative quantity
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: -5 }]
    });
  }, /Invalid quantity/);

  // Zero quantity
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 0 }]
    });
  }, /Invalid quantity/);

  // Fractional quantity
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 1.5 }]
    });
  }, /Invalid quantity/);

  // Exceeds max quantity
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 10001 }]
    });
  }, /Invalid quantity/);
});

test('BillingEngine: Rejects invalid prices by throwing Error', () => {
  // Negative price in paise
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: -100, quantity: 1 }]
    });
  }, /Invalid unit_price_paise/);

  // Negative MRP
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_mrp: -50.0, quantity: 1 }]
    });
  }, /Invalid unit_mrp/);

  // NaN price
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: NaN, quantity: 1 }]
    });
  }, /Invalid unit_price_paise/);
});

test('BillingEngine: Rejects invalid discounts by throwing Error', () => {
  // Discount > 100%
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 1, discount_percent: 150 }]
    });
  }, /Invalid discount percent/);

  // Negative discount
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 1, discount_percent: -10 }]
    });
  }, /Invalid discount percent/);
});

test('BillingEngine: Rejects unsupported GST rates by throwing Error', () => {
  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 1, gst_rate: 0.18 }]
    });
  }, /Unsupported GST rate/);

  assert.throws(() => {
    BillingEngine.calculateInvoice({
      items: [{ name: 'Item', unit_price_paise: 5000, quantity: 1, gst_rate: -0.05 }]
    });
  }, /Unsupported GST rate/);
});

test('BillingEngine: WhatsApp invoice message formats PLACED demo order banner and excludes UPI/payment claims', () => {
  const calc = BillingEngine.calculateInvoice({
    items: [
      {
        sku: 'AYU-ASH-002',
        name: 'Ashwagandha Tablets',
        unit_price_paise: 25000,
        quantity: 1,
        gst_rate: 0.05
      }
    ]
  });

  const formatted = BillingEngine.formatWhatsAppInvoice(
    'VYDY-202611-TEST01',
    '919876543210',
    calc,
    'Santhosh',
    'https://vydy-demo.example.com/bill/demo-token-123',
    'placed'
  );

  assert.ok(formatted.includes('DEMO ORDER CONFIRMED'));
  assert.ok(formatted.includes('Placed (Demo — No payment required)'));
  assert.ok(formatted.includes('VYDY-202611-TEST01'));
  assert.ok(formatted.includes('https://vydy-demo.example.com/bill/demo-token-123'));
  // Ensure no bogus UPI IDs or licensed dispensary claims
  assert.ok(!formatted.includes('vydy.ayush@icici'));
  assert.ok(!formatted.includes('Licensed Ayurvedic & Herbal Dispensary'));
  assert.ok(!formatted.includes('UPI / GPay'));
  const draft = BillingEngine.formatWhatsAppInvoice('DRAFT-TEST', '919876543210', calc);
  assert.match(draft, /DEMO INVOICE DRAFT/);
  assert.match(draft, /\*Status:\* Draft/);
  assert.doesNotMatch(draft, /DEMO ORDER CONFIRMED|\*Status:\* Placed/);
});
