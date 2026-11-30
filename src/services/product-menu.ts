import type { MenuAction } from '../contracts/order.ts';
import type { AIToolDefinition, ProductCatalogItem } from '../types.ts';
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
      product_name: { type: 'string', description: 'Product name or SKU; required in requested_product mode.' }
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

export function menuActionFromReply(rawPayload: string | null | undefined, messageId: string): MenuAction | undefined {
  if (!rawPayload) return;
  try {
    const payload = JSON.parse(rawPayload);
    const message = payload.whatsappInboundMessage ?? payload.entry?.flatMap(
      (entry: any) => entry.changes ?? []
    ).flatMap((change: any) => change.value?.messages ?? []).find((msg: any) => msg.id === messageId);
    const id = message && interactiveReply(message)?.id;
    if (typeof id !== 'string') return;
    const target = navigation.find(item => item.id === id);
    if (target) return { mode: target.mode };
    const sku = id.slice(PRODUCT_PREFIX.length);
    if (id.startsWith(PRODUCT_PREFIX) && sku && sku.length <= 160) {
      return { mode: 'requested_product', product_name: sku };
    }
  } catch {
    // Older or unrelated webhook payloads still go through extraction as text.
  }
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

function price(product: ProductCatalogItem): string {
  return `₹${product.unit_mrp} / ${product.unit_measure}`;
}

const productForms: Record<string, string> = {
  churna: 'Herbal powder',
  vati_gutika: 'Tablets',
  oil_tailam: 'Herbal oil',
  arishtam: 'Fermented herbal liquid'
};

export async function buildProductMenu(db: D1Database, action: MenuAction): Promise<WhatsAppInteractive[]> {
  if (action.mode === 'custom_request') return [buttons(PRODUCT_NAME_PROMPT, [navigation[3]])];

  await ensureDatabaseAndCatalog(db);
  if (action.mode === 'requested_product') {
    const term = action.product_name!.toLowerCase();
    const product = await db.prepare(`
      SELECT * FROM product_catalog
      WHERE is_active = 1 AND stock_quantity > 0
        AND (LOWER(sku) = ?1 OR INSTR(LOWER(name), ?1) > 0 OR INSTR(LOWER(classical_name), ?1) > 0)
      ORDER BY CASE
        WHEN LOWER(sku) = ?1 THEN 0
        WHEN LOWER(name) = ?1 OR LOWER(classical_name) = ?1 THEN 1
        ELSE 2 END, name, sku
      LIMIT 1
    `).bind(term).first<ProductCatalogItem>();
    const body = product
      ? `${limit(product.name, 160)}\n${limit(price(product), 100)} (demo price)\n\nTo order, reply with the product name and quantity.`
      : `“${limit(action.product_name!, 160)}” isn’t available in our demo catalog. You can try another name or browse the menu.`;
    return [buttons(body, [navigation[3], navigation[2]])];
  }

  const { results } = await db.prepare(`
    SELECT * FROM product_catalog
    WHERE is_active = 1 AND stock_quantity > 0 AND LENGTH(sku) <= 160
      AND (sku LIKE 'SID-CLA-%' OR sku LIKE 'AYU-CLA-%')
    ORDER BY CASE WHEN sku = 'AYU-CLA-006' THEN 0 ELSE 1 END, sku
  `).all<ProductCatalogItem>();
  const groups = [
    { mode: 'siddha', title: 'Siddha Classics', prefix: 'SID-CLA-' },
    { mode: 'ayurveda', title: 'Ayurveda Classics', prefix: 'AYU-CLA-' }
  ];
  const maxRows = 10;
  const perSection = action.mode === 'full' ? maxRows / groups.length : maxRows;
  const sections = groups.filter(group => action.mode === 'full' || action.mode === group.mode).map(group => ({
    title: limit(group.title, 24),
    rows: results.filter(product => product.sku.startsWith(group.prefix)).slice(0, perSection).map(product => ({
      id: `${PRODUCT_PREFIX}${product.sku}`,
      title: limit(product.classical_name && product.name.length > 24 ? product.classical_name : product.name, 24),
      description: limit(`${price(product)} · ${productForms[product.category] ?? 'Classical formulation'}`, 72)
    }))
  })).filter(section => section.rows.length > 0);

  const shortcuts = buttons('Browse by tradition or request a product by name.', navigation.slice(0, 3));
  if (!sections.length) return [buttons(`No featured products are available in this category right now. ${REQUEST_HINT}`, [navigation[3], navigation[2]])];

  return [{
    type: 'list',
    header: { type: 'text', text: 'Vydy Product Menu' },
    body: { text: `Browse Vydy’s featured products and demo prices. Select a product for details.\n\n${REQUEST_HINT}` },
    footer: { text: 'Looking for something else? Type its name.' },
    action: { button: limit('View products', 20), sections }
  }, ...(action.mode === 'full' ? [shortcuts] : [])];
}
