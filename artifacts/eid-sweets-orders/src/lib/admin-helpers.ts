export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let str = String(value)
    .replace(/\0/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (/^[=+\-@%|'\t]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function formatReceiptPickupTime(pickupTime?: string | null): string {
  const raw = String(pickupTime ?? '').trim();
  const match24 = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match24) return raw;
  const h = Number(match24[1]);
  const m = Number(match24[2]);
  if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(m) || m < 0 || m > 59) {
    return raw;
  }
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h >= 12 ? 'م' : 'ص'}`;
}

export interface KitchenOrderItemLike {
  categoryId?: number | null;
  categoryName: string;
  unit: string;
  quantity: number;
}

export interface KitchenOrderLike {
  id: number;
  items: KitchenOrderItemLike[];
}

export interface AggregatedKitchenItem {
  key: string;
  categoryName: string;
  unit: string;
  totalQty: number;
  orderCount: number;
}

export function aggregateKitchenItems(orders: KitchenOrderLike[]): AggregatedKitchenItem[] {
  const itemMap = new Map<
    string,
    {
      key: string;
      categoryName: string;
      unit: string;
      totalQty: number;
      orderIds: Set<number>;
    }
  >();

  for (const order of orders) {
    for (const item of order.items) {
      const unit = item.unit || 'kilo';
      const key = `${item.categoryId ?? item.categoryName}::${unit}`;
      let existing = itemMap.get(key);
      if (!existing) {
        existing = {
          key,
          categoryName: item.categoryName,
          unit,
          totalQty: 0,
          orderIds: new Set<number>(),
        };
        itemMap.set(key, existing);
      }
      existing.totalQty += Number(item.quantity) || 0;
      existing.orderIds.add(order.id);
    }
  }

  return Array.from(itemMap.values())
    .map((entry) => ({
      key: entry.key,
      categoryName: entry.categoryName,
      unit: entry.unit,
      totalQty: entry.totalQty,
      orderCount: entry.orderIds.size,
    }))
    .sort((a, b) => b.totalQty - a.totalQty);
}

export function isCashierOrder(order: {
  createdBy?: string | null;
  customerName?: string | null;
  pickupTime?: string | null;
  orderNumber?: string | null;
}): boolean {
  const name = String(order.customerName ?? '').trim();
  const pickup = String(order.pickupTime ?? '').trim();
  const orderNum = String(order.orderNumber ?? '').trim();
  return (
    order.createdBy === 'admin' ||
    name === 'عميل مباشر' ||
    pickup.includes('كاشير') ||
    /^\d{3}(?:-\d+)?$/.test(orderNum)
  );
}
