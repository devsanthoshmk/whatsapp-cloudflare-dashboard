import type { BillingLineItem, TaxBreakdown } from '../types.ts';

export interface RawLineItemInput {
  sku?: string;
  name: string;
  classical_name?: string;
  hsn_code?: string;
  gst_rate?: number; // Exactly 0, 0.05, or 0.12
  unit_mrp?: number; // In rupees, tax-inclusive retail price (standard Indian MRP)
  unit_price_paise?: number; // In integer paise, tax-exclusive base price
  quantity: number;
  discount_percent?: number;
}

export interface InvoiceCalculationInput {
  items: RawLineItemInput[];
  shipping_fee?: number; // in rupees
  shipping_paise?: number; // in integer paise
  overall_discount_percent?: number;
  is_interstate?: boolean;
  round_to_nearest_rupee?: boolean; // default true for consumer display
}

export interface CalculatedInvoiceResult {
  items: BillingLineItem[];
  subtotal: number;
  tax_total: number;
  tax_breakdown: TaxBreakdown;
  discount_total: number;
  shipping_fee: number;
  rounding_adjustment: number;
  grand_total: number;
  currency: string;
  // Exact integer paise accounting
  subtotal_paise: number;
  tax_paise: number;
  discount_paise: number;
  shipping_paise: number;
  rounding_paise: number;
  grand_total_paise: number;
}

export const SUPPORTED_GST_RATES = [0, 0.05, 0.12] as const;

export class BillingEngine {
  /**
   * Generates a unique, collision-resistant invoice number.
   * Format: VYDY-YYYYMM-XXXXXX
   */
  static generateInvoiceNumber(): string {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const bytes = new Uint8Array(3);
    crypto.getRandomValues(bytes);
    const suffix = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    return `VYDY-${yyyy}${mm}-${suffix}`;
  }

  /**
   * Deterministically calculates invoice lines, GST breakdown, discounts, shipping,
   * and rounding using exact integer paise arithmetic.
   *
   * Tax calculation semantics:
   * 1. If `unit_mrp` is provided: Evaluated as Indian MRP (TAX-INCLUSIVE).
   *    Tax is back-calculated from line total (Tax = Total * Rate / (1 + Rate)),
   *    so customers are NEVER taxed on top of MRP.
   * 2. If `unit_price_paise` is provided: Evaluated as TAX-EXCLUSIVE base price.
   *    Tax is added on top of base amount (Tax = Base * Rate).
   *
   * Strict validation:
   * Throws an Error on negative/invalid quantities, non-finite prices, discounts outside 0-100%,
   * and unsupported GST rates.
   */
  static calculateInvoice(input: InvoiceCalculationInput): CalculatedInvoiceResult {
    const {
      items: rawItems,
      shipping_fee,
      shipping_paise: explicitShippingPaise,
      overall_discount_percent = 0,
      is_interstate = false,
      round_to_nearest_rupee = true
    } = input;

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new Error('Invoice calculation requires at least one item');
    }

    // Validate overall discount
    if (typeof overall_discount_percent !== 'number' || !Number.isFinite(overall_discount_percent) || overall_discount_percent < 0 || overall_discount_percent > 100) {
      throw new Error(`Invalid overall discount percent: ${overall_discount_percent}. Must be finite number between 0 and 100.`);
    }

    // Validate shipping
    let shippingPaise = 0;
    if (typeof explicitShippingPaise === 'number') {
      if (!Number.isSafeInteger(explicitShippingPaise) || explicitShippingPaise < 0) {
        throw new Error(`Invalid shipping paise: ${explicitShippingPaise}. Must be non-negative integer.`);
      }
      shippingPaise = explicitShippingPaise;
    } else if (typeof shipping_fee === 'number') {
      if (!Number.isFinite(shipping_fee) || shipping_fee < 0) {
        throw new Error(`Invalid shipping fee: ${shipping_fee}. Must be non-negative number.`);
      }
      shippingPaise = Math.round(shipping_fee * 100);
    }

    let subtotalPaise = 0;
    let totalTaxPaise = 0;
    let totalDiscountPaise = 0;
    let rate5TaxablePaise = 0;
    let rate5GstPaise = 0;
    let rate12TaxablePaise = 0;
    let rate12GstPaise = 0;

    const calculatedLines: BillingLineItem[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const raw = rawItems[i];

      // Validate item name
      const name = (raw.name || '').trim();
      if (!name) {
        throw new Error(`Item at index ${i} has empty or missing name`);
      }

      // Strict quantity validation: integer 1..10000
      const qty = raw.quantity;
      if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
        throw new Error(`Invalid quantity for item "${name}": ${qty}. Must be integer between 1 and 10000.`);
      }

      // Strict line discount validation
      const lineDiscPct = typeof raw.discount_percent === 'number'
        ? raw.discount_percent
        : overall_discount_percent;

      if (!Number.isFinite(lineDiscPct) || lineDiscPct < 0 || lineDiscPct > 100) {
        throw new Error(`Invalid discount percent for item "${name}": ${lineDiscPct}. Must be finite number between 0 and 100.`);
      }

      // Strict GST rate validation: must be exactly 0, 0.05, or 0.12
      const gstRate = typeof raw.gst_rate === 'number' ? raw.gst_rate : 0;
      if (!SUPPORTED_GST_RATES.includes(gstRate as any)) {
        throw new Error(`Unsupported GST rate for item "${name}": ${gstRate}. Supported rates are: 0, 0.05, 0.12.`);
      }

      let grossLinePaise = 0;
      let discountPaise = 0;
      let taxablePaise = 0;
      let gstPaise = 0;
      let lineTotalPaise = 0;
      let unitMrpDisplay = 0;

      if (typeof raw.unit_mrp === 'number') {
        // TAX-INCLUSIVE MRP calculation
        if (!Number.isFinite(raw.unit_mrp) || raw.unit_mrp < 0) {
          throw new Error(`Invalid unit_mrp for item "${name}": ${raw.unit_mrp}. Must be non-negative finite number.`);
        }

        const unitMrpPaise = Math.round(raw.unit_mrp * 100);
        unitMrpDisplay = raw.unit_mrp;
        grossLinePaise = unitMrpPaise * qty;
        discountPaise = Math.round((grossLinePaise * lineDiscPct) / 100);
        lineTotalPaise = grossLinePaise - discountPaise;

        if (gstRate === 0) {
          taxablePaise = lineTotalPaise;
          gstPaise = 0;
        } else {
          // Extract tax portion: Tax = Total * Rate / (1 + Rate)
          gstPaise = Math.round((lineTotalPaise * gstRate) / (1 + gstRate));
          taxablePaise = lineTotalPaise - gstPaise;
        }
      } else if (typeof raw.unit_price_paise === 'number') {
        // TAX-EXCLUSIVE base price calculation
        if (!Number.isSafeInteger(raw.unit_price_paise) || raw.unit_price_paise < 0) {
          throw new Error(`Invalid unit_price_paise for item "${name}": ${raw.unit_price_paise}. Must be non-negative safe integer.`);
        }

        grossLinePaise = raw.unit_price_paise * qty;
        discountPaise = Math.round((grossLinePaise * lineDiscPct) / 100);
        taxablePaise = grossLinePaise - discountPaise;
        gstPaise = Math.round(taxablePaise * gstRate);
        lineTotalPaise = taxablePaise + gstPaise;
        unitMrpDisplay = raw.unit_price_paise / 100;
      } else {
        throw new Error(`Item "${name}" must provide either unit_mrp or unit_price_paise`);
      }

      subtotalPaise += taxablePaise;
      totalTaxPaise += gstPaise;
      totalDiscountPaise += discountPaise;

      if (gstRate === 0.05) {
        rate5TaxablePaise += taxablePaise;
        rate5GstPaise += gstPaise;
      } else if (gstRate === 0.12) {
        rate12TaxablePaise += taxablePaise;
        rate12GstPaise += gstPaise;
      }

      calculatedLines.push({
        sku: raw.sku || 'DEMO-ITEM',
        name,
        classical_name: raw.classical_name,
        hsn_code: raw.hsn_code || (gstRate > 0 ? (gstRate === 0.05 ? '3004 90 11' : '3004 90 12') : ''),
        gst_rate: gstRate,
        unit_mrp: unitMrpDisplay,
        quantity: qty,
        discount_percent: lineDiscPct,
        gross_amount: grossLinePaise / 100,
        discount_amount: discountPaise / 100,
        taxable_amount: taxablePaise / 100,
        tax_amount: gstPaise / 100,
        total_amount: lineTotalPaise / 100
      });
    }

    const cgstPaise = is_interstate ? 0 : Math.round(totalTaxPaise / 2);
    const sgstPaise = is_interstate ? 0 : totalTaxPaise - cgstPaise;
    const igstPaise = is_interstate ? totalTaxPaise : 0;

    const taxBreakdown: TaxBreakdown = {
      is_interstate,
      cgst: cgstPaise / 100,
      sgst: sgstPaise / 100,
      igst: igstPaise / 100,
      rate_5_taxable: rate5TaxablePaise / 100,
      rate_5_gst: rate5GstPaise / 100,
      rate_12_taxable: rate12TaxablePaise / 100,
      rate_12_gst: rate12GstPaise / 100,
      total_gst: totalTaxPaise / 100
    };

    const exactSumPaise = subtotalPaise + totalTaxPaise + shippingPaise;
    let grandTotalPaise = exactSumPaise;
    let roundingPaise = 0;

    if (round_to_nearest_rupee) {
      grandTotalPaise = Math.round(exactSumPaise / 100) * 100;
      roundingPaise = grandTotalPaise - exactSumPaise;
    }

    return {
      items: calculatedLines,
      subtotal: subtotalPaise / 100,
      tax_total: totalTaxPaise / 100,
      tax_breakdown: taxBreakdown,
      discount_total: totalDiscountPaise / 100,
      shipping_fee: shippingPaise / 100,
      rounding_adjustment: roundingPaise / 100,
      grand_total: grandTotalPaise / 100,
      currency: 'INR',
      subtotal_paise: subtotalPaise,
      tax_paise: totalTaxPaise,
      discount_paise: totalDiscountPaise,
      shipping_paise: shippingPaise,
      rounding_paise: roundingPaise,
      grand_total_paise: grandTotalPaise
    };
  }

  /**
   * Renders a clean, transparent WhatsApp order quote message.
   * Prominently displays DEMO status, itemized prices, and NO PAYMENT REQUIRED.
   */
  static formatWhatsAppInvoice(
    invoiceNumber: string,
    customerWaId: string,
    calc: CalculatedInvoiceResult,
    customerName?: string | null,
    billUrl?: string | null,
    status: 'draft' | 'placed' = 'draft',
    intro?: string,
    closing?: string
  ): string {
    const placed = status === 'placed';
    const lines: string[] = [];
    if (intro) lines.push(intro, '');
    lines.push(placed ? '🌿 *VYDY AYUSH STORE — DEMO ORDER CONFIRMED*' : '🌿 *VYDY AYUSH STORE — DEMO INVOICE DRAFT*');
    lines.push(`⚠️ _DEMO ORDER — NOT A TAX INVOICE — NO PAYMENT REQUIRED_`);
    lines.push(`────────────────────────────`);
    lines.push(`*Order #:* ${invoiceNumber}`);
    lines.push(`*Customer:* ${customerName || customerWaId}`);
    lines.push(placed ? '*Status:* Placed (Demo — No payment required)' : '*Status:* Draft (No order placed)');
    lines.push(`────────────────────────────`);
    lines.push(`*ORDER ITEMS*`);

    calc.items.forEach((item, idx) => {
      const classicalStr = item.classical_name ? ` (${item.classical_name})` : '';
      const demoTag = item.gst_rate === 0 && (!item.sku || item.sku === 'DEMO-ITEM') ? ' [Demo Estimate]' : '';
      lines.push(`${idx + 1}. *${item.name}${classicalStr}*${demoTag}`);
      lines.push(`   ${item.quantity} × ₹${item.unit_mrp.toFixed(2)} = *₹${item.total_amount.toFixed(2)}*`);
    });

    lines.push(`────────────────────────────`);
    lines.push(`Subtotal: ₹${calc.subtotal.toFixed(2)}`);
    if (calc.discount_total > 0) {
      lines.push(`Discount Savings: -₹${calc.discount_total.toFixed(2)}`);
    }

    if (calc.tax_total > 0) {
      if (calc.tax_breakdown.is_interstate) {
        lines.push(`IGST: ₹${calc.tax_breakdown.igst.toFixed(2)}`);
      } else {
        lines.push(`GST: ₹${calc.tax_total.toFixed(2)}`);
      }
    }

    if (calc.shipping_fee > 0) {
      lines.push(`Delivery / Shipping: ₹${calc.shipping_fee.toFixed(2)}`);
    }

    if (calc.rounding_adjustment !== 0) {
      const sign = calc.rounding_adjustment > 0 ? '+' : '';
      lines.push(`Rounding: ${sign}₹${calc.rounding_adjustment.toFixed(2)}`);
    }

    lines.push(`────────────────────────────`);
    lines.push(`*ORDER TOTAL: ₹${calc.grand_total.toFixed(2)}*`);
    lines.push(`────────────────────────────`);

    if (billUrl) {
      lines.push(`📄 *View Printable Bill:*`);
      lines.push(`${billUrl}`);
      lines.push(``);
    }

    if (closing && placed) lines.push(closing);
    else if (!intro && placed) lines.push('_Thank you for choosing Vydy._');

    return lines.join('\n');
  }
}
