export type FormatLanguage = 'ar' | 'en';

export type OrderStatusFilter =
  | 'pending'
  | 'accepted'
  | 'preparing'
  | 'ready'
  | 'delivered'
  | 'rejected';

export type OrdersTimeframeFilter = 'all' | 'today' | 'week' | 'month' | 'custom';

const VALID_ORDER_STATUSES = new Set<OrderStatusFilter>([
  'pending',
  'accepted',
  'preparing',
  'ready',
  'delivered',
  'rejected',
]);

const VALID_TIMEFRAMES = new Set<OrdersTimeframeFilter>([
  'all',
  'today',
  'week',
  'month',
  'custom',
]);

const currencyFormatters = new Map<string, Intl.NumberFormat>();

function getCurrencyFormatter(language: FormatLanguage, isWhole: boolean): Intl.NumberFormat {
  const key = `${language}-${isWhole ? 'int' : 'dec'}`;
  const cached = currencyFormatters.get(key);
  if (cached) return cached;

  const locale = language === 'ar' ? 'ar-EG-u-nu-latn' : 'en-EG';
  const formatter = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'EGP',
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: 2,
  });
  currencyFormatters.set(key, formatter);
  return formatter;
}

export function formatCurrency(amount: number, language: FormatLanguage = 'ar'): string {
  const numeric = Number(amount);
  const safe = Number.isFinite(numeric) ? Math.round(numeric * 100) / 100 : 0;
  const isWhole = Math.abs(safe - Math.trunc(safe)) < 1e-9;
  return getCurrencyFormatter(language, isWhole).format(safe);
}

export function formatCairoDisplayDate(
  language: FormatLanguage = 'ar',
  date: Date = new Date(),
): string {
  const locale = language === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US';
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'Africa/Cairo',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function parseOrdersQueryParams(search: string): {
  status?: OrderStatusFilter;
  timeframe?: OrdersTimeframeFilter;
  orderId?: number;
} {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawStatus = params.get('status') as OrderStatusFilter | null;
  const rawTimeframe = params.get('timeframe') as OrdersTimeframeFilter | null;
  const rawOrderId = params.get('orderId');

  const parsed: {
    status?: OrderStatusFilter;
    timeframe?: OrdersTimeframeFilter;
    orderId?: number;
  } = {};

  if (rawStatus && VALID_ORDER_STATUSES.has(rawStatus)) {
    parsed.status = rawStatus;
  }
  if (rawTimeframe && VALID_TIMEFRAMES.has(rawTimeframe)) {
    parsed.timeframe = rawTimeframe;
  }
  if (rawOrderId) {
    const id = Number.parseInt(rawOrderId, 10);
    if (Number.isInteger(id) && id > 0) {
      parsed.orderId = id;
    }
  }

  return parsed;
}

export function validateEgyptianMobileNumber(rawPhone: string): {
  valid: boolean;
  normalized: string;
  errorAr?: string;
  errorEn?: string;
} {
  let digits = String(rawPhone || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\D/g, '');

  if (digits.startsWith('0020') && digits.length === 14) {
    digits = `0${digits.slice(4)}`;
  } else if (digits.startsWith('20') && digits.length === 12) {
    digits = `0${digits.slice(2)}`;
  } else if (/^1[0125]\d{8}$/.test(digits)) {
    digits = `0${digits}`;
  }

  if (!/^01[0125]\d{8}$/.test(digits)) {
    return {
      valid: false,
      normalized: digits,
      errorAr: 'يرجى إدخال رقم موبايل مصري صحيح مكون من 11 رقم (010 أو 011 أو 012 أو 015)',
      errorEn: 'Please enter a valid 11-digit Egyptian mobile number (010, 011, 012, or 015)',
    };
  }

  if (/^01[0125](\d)\1{7}$/.test(digits)) {
    return {
      valid: false,
      normalized: digits,
      errorAr: 'يرجى إدخال رقم موبايل حقيقي للتواصل عند استلام الطلب',
      errorEn: 'Please enter a real mobile number so we can reach you about your order',
    };
  }

  return { valid: true, normalized: digits };
}
