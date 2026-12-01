export function sanitizeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  const formulaSafe = /^\s*[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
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
