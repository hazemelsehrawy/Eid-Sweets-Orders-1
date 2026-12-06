import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import type { Order } from '@workspace/api-client-react';
import { formatDualDate } from '@/lib/hijri';
import { formatReceiptPickupTime } from '@/lib/admin-helpers';

const money = new Intl.NumberFormat('ar-EG', {
  style: 'currency',
  currency: 'EGP',
  maximumFractionDigits: 2,
});

const unitLabels: Record<string, string> = {
  box: 'علبة',
  kilo: 'كيلو',
  half_kilo: 'نصف كيلو',
  quarter_kilo: 'ربع كيلو',
  piece: 'قطعة',
  amount: 'ج.م.',
};

const paymentMethodLabels: Record<string, string> = {
  cash: 'نقداً عند الاستلام',
  instapay: 'إنستاباي (InstaPay)',
  vodafone_cash: 'فودافون كاش',
  card: 'بطاقة بنكية',
};

const paymentStatusLabels: Record<string, string> = {
  unpaid: 'غير مدفوع',
  partially_paid: 'عربون مدفوع',
  paid: 'مدفوع بالكامل',
};

interface PrintableReceiptProps {
  order: Order;
  printedByUsername?: string | null;
}

export function PrintableReceipt({ order, printedByUsername }: PrintableReceiptProps) {
  const [mounted, setMounted] = useState(false);
  const cleanStaffUsername = (printedByUsername || '').trim().replace(/^@+/, '');

  // POS-07: Robust ISO/Date formatting in Cairo timezone
  const formattedDate = (() => {
    if (!order.createdAt) return '';
    try {
      const d = new Date(order.createdAt);
      if (isNaN(d.getTime())) return String(order.createdAt).slice(0, 10);
      return new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).format(d);
    } catch {
      return String(order.createdAt).slice(0, 10);
    }
  })();

  const [qrState, setQrState] = useState<{ orderNumber: string; url: string } | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    let active = true;
    const currentOrderNumber = order.orderNumber;
    setQrState(null);
    const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
    const trackUrl = `${window.location.origin}${base}/track?orderNumber=${encodeURIComponent(currentOrderNumber)}`;
    QRCode.toDataURL(trackUrl, {
      width: 140,
      margin: 1,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((url) => {
        if (active) setQrState({ orderNumber: currentOrderNumber, url });
      })
      .catch(() => {
        if (active) setQrState(null);
      });
    return () => {
      active = false;
    };
  }, [order.orderNumber]);

  const qrDataUrl = qrState?.orderNumber === order.orderNumber ? qrState.url : '';

  const deposit = order.depositAmount ?? 0;
  const remaining =
    order.remainingBalance !== undefined
      ? order.remainingBalance
      : Math.max(0, order.totalPrice - deposit);

  const paymentMethodText =
    paymentMethodLabels[order.paymentMethod || 'cash'] || order.paymentMethod || 'نقداً';

  const defaultStatus =
    deposit >= order.totalPrice && order.totalPrice > 0
      ? 'paid'
      : deposit > 0
      ? 'partially_paid'
      : 'unpaid';
  const paymentStatusText =
    paymentStatusLabels[order.paymentStatus || defaultStatus] || order.paymentStatus || '';

  // POS-08: Formatted sequence for POS tickets
  const isPosTicket = /^\d{3}(-\d+)?$/.test(order.orderNumber);
  const isDelivery = order.deliveryMethod === 'delivery';

  const receiptContent = (
    <article className="print-receipt" dir="rtl" data-testid="printable-receipt">
      <div className="receipt-header">
        <h1>حلويات فتوح</h1>
        <p>{isDelivery ? 'إيصال طلب توصيل للمنزل' : 'إيصال حجز واستلام طلب'}</p>
      </div>
      <div className="receipt-meta">
        <div>
          <span>رقم الطلب</span>
          <strong dir="ltr">{isPosTicket ? `تذكرة كاشير #${order.orderNumber}` : `#${order.orderNumber}`}</strong>
        </div>
        <div>
          <span>التاريخ</span>
          <strong dir="ltr">{formattedDate}</strong>
        </div>
      </div>
      <div className="receipt-customer">
        {cleanStaffUsername && (
          <div className="receipt-customer-row" data-testid="receipt-staff-username">
            <span>الكاشير / الموظف:</span>
            <strong dir="ltr">@{cleanStaffUsername}</strong>
          </div>
        )}
        <div className="receipt-customer-row">
          <span>طريقة الاستلام:</span>
          <strong>{isDelivery ? '🚚 توصيل للمنزل' : '🏪 استلام من المحل'}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>العميل:</span>
          <strong>{order.customerName}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>الموبايل:</span>
          <strong dir="ltr">{order.phoneNumber}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>{isDelivery ? 'موعد التوصيل:' : 'موعد الاستلام:'}</span>
          <strong dir="rtl" className="text-right">
            {formatDualDate(order.pickupDate, 'ar')} — {formatReceiptPickupTime(order.pickupTime)}
          </strong>
        </div>
        {isDelivery && order.deliveryAddress && (
          <div
            data-testid="receipt-delivery-address"
            style={{
              marginTop: '6px',
              padding: '6px 8px',
              border: '1.5px solid #000',
              borderRadius: '4px',
              textAlign: 'right',
            }}
          >
            <strong style={{ display: 'block', marginBottom: '2px' }}>عنوان التوصيل:</strong>
            <span>{order.deliveryAddress}</span>
          </div>
        )}
      </div>
      <table>
        <thead>
          <tr>
            <th>الصنف</th>
            <th>الكمية</th>
            <th>الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((item) => (
            <tr key={item.id}>
              <td>{item.categoryName}</td>
              <td>
                {item.quantity} {unitLabels[item.unit] || item.unit}
              </td>
              <td>{money.format(item.subtotal)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="receipt-total">
        <span>الإجمالي:</span>
        <strong>{money.format(order.totalPrice)}</strong>
      </div>
      <div className="receipt-financials">
        <div className="receipt-customer-row">
          <span>المدفوع (عربون):</span>
          <strong>{money.format(deposit)}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>{isDelivery ? 'المتبقي عند التوصيل:' : 'المتبقي للاستلام:'}</span>
          <strong>{money.format(remaining)}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>طريقة الدفع:</span>
          <strong>{paymentMethodText}</strong>
        </div>
        <div className="receipt-customer-row">
          <span>حالة السداد:</span>
          <strong>{paymentStatusText}</strong>
        </div>
      </div>
      {isDelivery && (
        <p className="receipt-note" data-testid="printable-delivery-fee-notice">
          <strong>رسوم التوصيل:</strong> الدفع عند الاستلام — يتم تأكيد مصاريف التوصيل هاتفياً أو تُدفع للمندوب عند التسليم.
        </p>
      )}
      {order.notes && (
        <p className="receipt-note">
          <strong>ملاحظات:</strong> {order.notes}
        </p>
      )}
      {qrDataUrl && (
        <div className="receipt-qr">
          <img src={qrDataUrl} alt="Order QR" className="receipt-qr-img" />
          <p className="receipt-qr-text">امسح الكود لتتبع حالة طلبك من الهاتف</p>
        </div>
      )}
      <p className="receipt-footer">شكرًا لاختياركم حلويات فتوح — كل عام وأنتم بخير</p>
    </article>
  );

  if (!mounted || typeof document === 'undefined') {
    return null;
  }

  return createPortal(receiptContent, document.body);
}

export default PrintableReceipt;
