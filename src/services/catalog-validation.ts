import type { ValidatedOrderItem, ExtractedItem } from '../contracts/order.ts';
import { ensureDatabaseAndCatalog } from './catalog-seed.ts';
import { normalizeOrderUnits } from './order-units.ts';

export interface CatalogValidationResult {
  hasAmbiguities: boolean;
  clarifications: string[];
  items: ValidatedOrderItem[];
}

export class CatalogValidationService {
  /**
   * Validate extracted items against D1 product_catalog.
   *
   * Quantity policy (demo auto-place):
    *   - Count units stay counts; measured amounts become one described portion.
   *   - If quantity is missing/undefined, DEFAULT to 1 — do NOT ask for clarification.
   *
   * Price policy:
   *   - Valid AI estimate → per-requested-unit demo price for any identified product.
   *   - Legacy caller without AI price → catalog MRP if matched, otherwise configured demo_fallback.
   *
   * Clarification policy:
   *   - productIdentityUnknown === true  → clarification (genuinely unidentifiable product name).
   *   - rawName empty / < 2 chars       → clarification (can't identify product at all).
    *   - Conflicting units/bases and unsafe counts/prices require clarification.
   *
   * Never invent statutory GST / HSN / tax on demo items. Zero GST on unknown products.
   * Retail catalog unit_mrp is TAX-INCLUSIVE Indian MRP; tax is extracted, not added on top.
   */
  static async validateItems(
    db: D1Database,
    extractedItems: ExtractedItem[],
    defaultDemoPricePaise: number = 10000
  ): Promise<CatalogValidationResult> {
    const validated: ValidatedOrderItem[] = [];
    const clarifications: string[] = [];
    let catalogReady = false;

    for (const raw of extractedItems) {
      const cleanName = (raw.rawName || '').trim();

      // Genuinely unidentifiable product — the ONLY identity-based blocker
      if (raw.productIdentityUnknown === true) {
        clarifications.push(
          `Could not identify one of the requested items ("${cleanName || 'unreadable'}"). Please clarify the product name.`
        );
        continue;
      }

      // Completely empty / too-short name — also unidentifiable
      if (!cleanName || cleanName.length < 2) {
        clarifications.push('One of the requested items could not be recognised. Please provide the exact product name.');
        continue;
      }

      const units = normalizeOrderUnits(raw);
      if (units.error) {
        clarifications.push(`Please clarify the quantity/unit for "${cleanName}": ${units.error}.`);
        continue;
      }
      const qty = units.quantity;
      const displayName = units.description ? `${cleanName} (${units.description})` : cleanName;

      // This demo explicitly lets AI price the requested unit, even for catalog products.
      // A catalog pack MRP must never replace an estimate for one individual tablet.
      const estimatedPrice = raw.estimatedUnitPricePaise;
      if (Number.isSafeInteger(estimatedPrice) && (estimatedPrice as number) >= 1 && (estimatedPrice as number) <= 100_000_000) {
        const portionPrice = (estimatedPrice as number) * units.priceMultiplier;
        const unitPrice = Math.round(portionPrice);
        if (!Number.isSafeInteger(unitPrice) || unitPrice < 1 || Math.abs(portionPrice - unitPrice) > 1e-7 || !Number.isSafeInteger(unitPrice * qty)) {
          clarifications.push(`Please clarify the price basis for "${cleanName}": the measured portion does not produce a safe whole-paise price.`);
          continue;
        }
        validated.push({
          name: displayName,
          rawInputName: cleanName,
          quantity: qty,
          unitPricePaise: unitPrice,
          taxPaise: 0,
          totalPaise: unitPrice * qty,
          priceSource: 'demo_estimate',
          gstRate: 0
        });
        continue;
      }

      if (units.priceMultiplier !== 1) {
        clarifications.push(`Please clarify the price for "${cleanName}": a measured price basis requires an explicit valid estimate.`);
        continue;
      }

      // --- Catalog lookup (SKU exact → name/classical exact → fuzzy) ---
      if (!catalogReady) {
        await ensureDatabaseAndCatalog(db);
        catalogReady = true;
      }
      let matchedProduct = await db.prepare(
        'SELECT * FROM product_catalog WHERE sku = ?1 COLLATE NOCASE AND is_active = 1'
      ).bind(cleanName).first<any>();

      if (!matchedProduct) {
        matchedProduct = await db.prepare(
          'SELECT * FROM product_catalog WHERE (name = ?1 COLLATE NOCASE OR classical_name = ?1 COLLATE NOCASE) AND is_active = 1'
        ).bind(cleanName).first<any>();
      }

      if (!matchedProduct) {
        const matches = await db.prepare(
          'SELECT * FROM product_catalog WHERE (LOWER(name) LIKE ?1 OR LOWER(classical_name) LIKE ?1) AND is_active = 1 LIMIT 3'
        ).bind(`%${cleanName.toLowerCase()}%`).all<any>();

        if (matches.results && matches.results.length === 1) {
          matchedProduct = matches.results[0];
        }
        // Multiple catalog variants do not make the customer's named product unknown.
        // Keep their requested name and AI demo estimate instead of selecting a random SKU.
      }

      if (matchedProduct) {
        // Legacy caller without an AI estimate: use configured catalog MRP (tax-inclusive).
        const unitMrp = Number(matchedProduct.unit_mrp);
        const unitPricePaise = Math.round(unitMrp * 100);
        if (!Number.isSafeInteger(unitPricePaise) || unitPricePaise < 0 || !Number.isSafeInteger(unitPricePaise * qty)) {
          clarifications.push(`Please clarify the price for "${cleanName}": catalog price is invalid.`);
          continue;
        }
        const gstRate = typeof matchedProduct.gst_rate === 'number' ? matchedProduct.gst_rate : 0.05;
        const lineTotalPaise = unitPricePaise * qty;
        const lineTaxPaise = gstRate === 0 ? 0 : Math.round((lineTotalPaise * gstRate) / (1 + gstRate));

        validated.push({
          sku: matchedProduct.sku,
          name: units.description ? `${matchedProduct.name} (${units.description})` : matchedProduct.name,
          rawInputName: cleanName,
          quantity: qty,
          unitPricePaise,
          taxPaise: lineTaxPaise,
          totalPaise: lineTotalPaise,
          priceSource: 'catalog',
          hsnCode: matchedProduct.hsn_code,
          gstRate
        });
      } else {
        // Legacy caller with neither an AI estimate nor a catalog match.
        const unitPricePaise = Math.max(100, Math.round(defaultDemoPricePaise));
        if (!Number.isSafeInteger(unitPricePaise) || !Number.isSafeInteger(unitPricePaise * qty)) {
          clarifications.push(`Please clarify the price for "${cleanName}": fallback price is invalid.`);
          continue;
        }
        const lineTotalPaise = unitPricePaise * qty;

        validated.push({
          sku: undefined,
          name: displayName,
          rawInputName: cleanName,
          quantity: qty,
          unitPricePaise,
          taxPaise: 0,          // No invented tax on unknown/demo items
          totalPaise: lineTotalPaise,
          priceSource: 'demo_fallback',
          hsnCode: undefined,
          gstRate: 0.0
        });
      }
    }

    return {
      hasAmbiguities: clarifications.length > 0,
      clarifications,
      items: validated
    };
  }
}
