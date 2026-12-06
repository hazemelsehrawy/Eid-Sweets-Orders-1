export type CartUnit = 'kilo' | 'half_kilo' | 'quarter_kilo' | 'box' | 'piece' | 'amount';

const CART_KEY_PATTERN = /^(\d+):(kilo|half_kilo|quarter_kilo|box|piece|amount)$/;
const VALID_CART_UNITS = new Set<CartUnit>([
  'kilo',
  'half_kilo',
  'quarter_kilo',
  'box',
  'piece',
  'amount',
]);

/**
 * Normalizes Arabic-Indic (٠-٩) and Persian (۰-۹) digits to ASCII 0-9.
 */
export function normalizeDigitsToAscii(input: string): string {
  return String(input || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Validates untrusted localStorage cart payloads so corrupted entries (e.g. "null",
 * strings, NaN, Infinity, negative or oversized values) cannot crash checkout or
 * inject invalid units.
 */
export function sanitizeCart(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const sanitized: Record<string, number> = {};
  for (const [key, rawQty] of Object.entries(raw)) {
    const match = CART_KEY_PATTERN.exec(key);
    if (!match) continue;
    const categoryId = Number(match[1]);
    const unit = match[2] as CartUnit;
    if (!Number.isInteger(categoryId) || categoryId <= 0 || !VALID_CART_UNITS.has(unit)) {
      continue;
    }

    const qty = typeof rawQty === 'number' ? rawQty : Number(rawQty);
    const maxQty = unit === 'amount' ? 50000 : 1000;
    if (!Number.isFinite(qty) || qty <= 0 || qty > maxQty) {
      continue;
    }

    if ((unit === 'box' || unit === 'piece') && !Number.isInteger(qty)) {
      continue;
    }

    sanitized[key] = Number(qty.toFixed(2));
  }

  return sanitized;
}

/**
 * Computes the half-kilo price matching backend FIN-03 2-decimal precision
 * instead of Math.round() so storefront and receipt totals never diverge.
 */
export function getHalfKiloPrice(cat: {
  pricePerUnit: number;
  halfKiloPrice?: number | null;
}): number {
  if (cat.halfKiloPrice && cat.halfKiloPrice > 0) {
    return cat.halfKiloPrice;
  }
  return Number((cat.pricePerUnit / 2).toFixed(2));
}

/**
 * Computes the quarter-kilo price matching backend FIN-03 2-decimal precision
 * so storefront, POS, and receipt totals never diverge.
 */
export function getQuarterKiloPrice(cat: {
  pricePerUnit: number;
  quarterKiloPrice?: number | null;
}): number {
  if (cat.quarterKiloPrice && cat.quarterKiloPrice > 0) {
    return cat.quarterKiloPrice;
  }
  return Number((cat.pricePerUnit / 4).toFixed(2));
}
